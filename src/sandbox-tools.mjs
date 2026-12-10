import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, realpathSync, statSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';

// The sandboxed tool surface.
//
// The tool registry in `core.mjs` is five deterministic functions: they
// take a value and return a value, they touch nothing outside the process
// and they are verified by recomputing their output from their input. That
// is the right foundation and it is deliberately small. It is also the whole
// capability surface, which means the agent cannot read a file, cannot call
// a service and cannot run a program.
//
// This module is the other half: the tools that reach outside the process,
// built so that reaching outside is the *normal* case and escaping is the
// one that is refused.
//
// Three rules hold everywhere below.
//
//   1. Every path is confined to a root the operator chose. A path is
//      resolved, and then resolved again through the real filesystem, and
//      the result must still be inside the root. That is what defeats
//      `..`, and it is also what defeats a symlink that points out of the
//      root: the second resolution is the one that counts.
//   2. Every external target is on an allowlist the operator chose. Hosts,
//      commands and their permitted arguments are named in advance. A tool
//      cannot widen its own allowlist, and a request cannot introduce a
//      host that was not named.
//   3. Every result is verified. A file read is verified against the bytes
//      that were read. A process result is verified against its exit code
//      and its output digest. A fetch is verified against the bytes that
//      arrived. If the verification does not hold, the call is a denial and
//      not a partial result.
//
// The tools are exposed in the same shape as the core registry, so a caller
// that can use `math.sum` can use `fs.read` without learning a new calling
// convention. The agent loop still sees a description and never a program.
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

const MAX_READ_BYTES = 1048576;
const MAX_WRITE_BYTES = 1048576;
const MAX_FETCH_BYTES = 1048576;
const MAX_OUTPUT_BYTES = 262144;

// Confine a path to the root.
//
// The two resolutions are the point. `resolve` handles `..` lexically. The
// realpath handles the case where a component of the path is a symlink to
// somewhere else entirely. A path is accepted only if it is still inside
// the root after both.
function confine(root, candidate, { mustExist = true, createParents = false } = {}) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 1024 || candidate.includes('\0')) deny('INVALID_TOOL_INPUT');
  if (!isAbsolute(candidate)) deny('PATH_NOT_ABSOLUTE');
  const lexically = resolve(root, candidate);
  if (!inside(root, lexically)) deny('PATH_ESCAPES_ROOT');
  if (!existsSync(lexically)) {
    if (mustExist) deny('PATH_NOT_FOUND');
    // A path that does not exist yet still has to land *inside* the root.
    // The nearest existing ancestor is resolved through the real filesystem
    // and confined, which is what stops a missing component from hiding a
    // symlink that points out of the root.
    let ancestor = dirname(lexically);
    while (!existsSync(ancestor)) {
      const next = dirname(ancestor);
      if (next === ancestor) deny('PATH_NOT_FOUND');
      ancestor = next;
    }
    const realAncestor = realpathSync(ancestor);
    if (!inside(root, realAncestor)) deny('PATH_ESCAPES_ROOT');
    if (createParents) {
      // Every component between the ancestor and the target is created
      // inside the root, so the resolved path stays inside it.
      const rel = relative(realAncestor, lexically);
      const parts = rel.split(sep).filter(Boolean);
      let current = realAncestor;
      for (const part of parts) {
        current = join(current, part);
        if (!inside(root, current)) deny('PATH_ESCAPES_ROOT');
        mkdirSync(current, { recursive: true });
      }
    }
    return lexically;
  }
  const real = realpathSync(lexically);
  if (!inside(root, real)) deny('PATH_ESCAPES_ROOT');
  return real;
}
function inside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !isAbsolute(rel));
}

// The tool descriptions. These are what a model is shown, so they describe
// the shape of the input and nothing about the host.
const DESCRIPTIONS = Object.freeze({
  'fs.read': {
    description: 'Read a UTF-8 text file from the sandbox root.',
    schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path of the file, inside the sandbox root.' } }, required: ['path'], additionalProperties: false }
  },
  'fs.write': {
    description: 'Write a UTF-8 text file inside the sandbox root.',
    schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path of the file, inside the sandbox root.' }, content: { type: 'string', description: 'The exact text to write.' } }, required: ['path', 'content'], additionalProperties: false }
  },
  'fs.mkdir': {
    description: 'Create a directory inside the sandbox root.',
    schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path of the directory, inside the sandbox root.' } }, required: ['path'], additionalProperties: false }
  },
  'process.exec': {
    description: 'Run an allowlisted program with allowlisted arguments inside the sandbox root.',
    schema: { type: 'object', properties: { command: { type: 'string', description: 'The allowlisted program name.' }, args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the program. Every argument must be allowlisted.' } }, required: ['command', 'args'], additionalProperties: false }
  },
  'http.get': {
    description: 'Fetch a URL whose host is on the egress allowlist.',
    schema: { type: 'object', properties: { url: { type: 'string', description: 'The absolute http or https URL. The host must be allowlisted.' } }, required: ['url'], additionalProperties: false }
  }
});

// Create a sandbox.
//
// The configuration is trusted operator configuration and is never taken
// from a request. Everything the sandbox will permit is named here: the
// root, the egress hosts, the commands and the arguments.
export function createSandbox({ root, egressHosts = [], commands = [], timeoutMs = 10000, clock = Date.now } = {}) {
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) deny('INVALID_SANDBOX_CONFIG');
  const realRoot = existsSync(root) ? realpathSync(root) : deny('SANDBOX_ROOT_NOT_FOUND');
  if (!Array.isArray(egressHosts) || egressHosts.length > 32 || !egressHosts.every(h => typeof h === 'string' && h.length > 0 && h.length <= 253 && !/[\s/@]/.test(h))) deny('INVALID_SANDBOX_CONFIG');
  if (!Array.isArray(commands) || commands.length > 32) deny('INVALID_SANDBOX_CONFIG');
  const allowedHosts = new Set(egressHosts);
  const commandMap = new Map();
  for (const c of commands) {
    if (!exact(c, ['name', 'args'])) deny('INVALID_SANDBOX_CONFIG');
    if (!label(c.name)) deny('INVALID_SANDBOX_CONFIG');
    if (!Array.isArray(c.args) || c.args.length > 32 || !c.args.every(a => typeof a === 'string' && a.length <= 256)) deny('INVALID_SANDBOX_CONFIG');
    if (commandMap.has(c.name)) deny('INVALID_SANDBOX_CONFIG');
    commandMap.set(c.name, new Set(c.args));
  }
  if (!integer(timeoutMs, 100, 300000)) deny('INVALID_SANDBOX_CONFIG');
  if (typeof clock !== 'function') deny('INVALID_SANDBOX_CONFIG');

  const tools = {
    'fs.read': {
      validate: v => exact(v, ['path']) && typeof v.path === 'string',
      run: ({ path }) => {
        const target = confine(realRoot, path);
        const stat = statSync(target);
        if (!stat.isFile()) deny('PATH_NOT_A_FILE');
        if (stat.size > MAX_READ_BYTES) deny('FILE_TOO_LARGE');
        const bytes = readFileSync(target);
        if (bytes.length > MAX_READ_BYTES) deny('FILE_TOO_LARGE');
        const content = bytes.toString('utf8');
        return { path: target, content, bytes: bytes.length, contentHash: sha(bytes) };
      },
      verify: (input, output) => {
        if (!exact(output, ['path', 'content', 'bytes', 'contentHash'])) return false;
        if (!Number.isSafeInteger(output.bytes) || output.bytes < 0) return false;
        if (output.contentHash !== sha(Buffer.from(output.content, 'utf8'))) return false;
        if (Buffer.byteLength(output.content, 'utf8') !== output.bytes) return false;
        return inside(realRoot, output.path);
      }
    },
    'fs.write': {
      validate: v => exact(v, ['path', 'content']) && typeof v.path === 'string' && typeof v.content === 'string',
      run: ({ path, content }) => {
        if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) deny('CONTENT_TOO_LARGE');
        const target = confine(realRoot, path, { mustExist: false });
        writeFileSync(target, content, { encoding: 'utf8', flag: 'w' });
        const bytes = readFileSync(target);
        return { path: target, bytes: bytes.length, contentHash: sha(bytes) };
      },
      verify: (input, output) => {
        if (!exact(output, ['path', 'bytes', 'contentHash'])) return false;
        if (!Number.isSafeInteger(output.bytes) || output.bytes < 0) return false;
        if (output.contentHash !== sha(Buffer.from(input.content, 'utf8'))) return false;
        if (!inside(realRoot, output.path)) return false;
        // The bytes on disk must be the bytes that were written.
        if (!existsSync(output.path)) return false;
        return sha(readFileSync(output.path)) === output.contentHash;
      }
    },
    'fs.mkdir': {
      validate: v => exact(v, ['path']) && typeof v.path === 'string',
      run: ({ path }) => {
        const target = confine(realRoot, path, { mustExist: false, createParents: true });
        mkdirSync(target, { recursive: true });
        return { path: target, created: true };
      },
      verify: (input, output) => exact(output, ['path', 'created']) && output.created === true && inside(realRoot, output.path) && existsSync(output.path)
    },
    'process.exec': {
      validate: v => exact(v, ['command', 'args']) && typeof v.command === 'string' && Array.isArray(v.args) && v.args.length <= 32 && v.args.every(a => typeof a === 'string'),
      run: ({ command, args }) => {
        if (!commandMap.has(command)) deny('COMMAND_NOT_ALLOWED');
        const allowedArgs = commandMap.get(command);
        for (const a of args) if (!allowedArgs.has(a)) deny('ARGUMENT_NOT_ALLOWED');
        return new Promise((resolvePromise, rejectPromise) => {
          execFile(command, args, { cwd: realRoot, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, shell: false, windowsHide: true }, (error, stdout, stderr) => {
            if (error && error.killed) { rejectPromise(Error('PROCESS_TIMEOUT')); return; }
            if (error && typeof error.code === 'number') { rejectPromise(Error('PROCESS_FAILED')); return; }
            if (error && error.code === 'ENOENT') { rejectPromise(Error('COMMAND_NOT_FOUND')); return; }
            const out = Buffer.from(stdout, 'utf8');
            const err = Buffer.from(stderr, 'utf8');
            if (out.length > MAX_OUTPUT_BYTES || err.length > MAX_OUTPUT_BYTES) { rejectPromise(Error('PROCESS_OUTPUT_TOO_LARGE')); return; }
            resolvePromise({ command, args, stdout: stdout.slice(0, MAX_OUTPUT_BYTES), stderr: stderr.slice(0, MAX_OUTPUT_BYTES), stdoutHash: sha(out), stderrHash: sha(err) });
          });
        });
      },
      verify: (input, output) => {
        if (!exact(output, ['command', 'args', 'stdout', 'stderr', 'stdoutHash', 'stderrHash'])) return false;
        if (output.command !== input.command) return false;
        if (!Array.isArray(output.args) || output.args.length !== input.args.length) return false;
        if (!output.args.every((a, i) => a === input.args[i])) return false;
        if (output.stdoutHash !== sha(Buffer.from(output.stdout, 'utf8'))) return false;
        if (output.stderrHash !== sha(Buffer.from(output.stderr, 'utf8'))) return false;
        return true;
      }
    },
    'http.get': {
      validate: v => exact(v, ['url']) && typeof v.url === 'string' && v.url.length <= 2048,
      run: ({ url }) => new Promise((resolvePromise, rejectPromise) => {
        let parsed;
        try { parsed = new URL(url); } catch { rejectPromise(Error('INVALID_URL')); return; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { rejectPromise(Error('PROTOCOL_NOT_ALLOWED')); return; }
        if (!allowedHosts.has(parsed.hostname)) { rejectPromise(Error('HOST_NOT_ALLOWED')); return; }
        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.request(parsed, { method: 'GET', agent: false, headers: { 'Accept': 'text/plain' } }, res => {
          if (res.statusCode !== 200) { res.destroy(); rejectPromise(Error('HTTP_STATUS_NOT_OK')); return; }
          let bytes = 0;
          const parts = [];
          res.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > MAX_FETCH_BYTES) { req.destroy(); rejectPromise(Error('RESPONSE_TOO_LARGE')); return; }
            parts.push(chunk);
          });
          res.on('error', () => rejectPromise(Error('HTTP_CONNECTION_ERROR')));
          res.on('end', () => {
            const body = Buffer.concat(parts);
            resolvePromise({ url, status: res.statusCode, body: body.toString('utf8'), bytes: body.length, bodyHash: sha(body) });
          });
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); rejectPromise(Error('HTTP_TIMEOUT')); });
        req.on('error', () => rejectPromise(Error('HTTP_CONNECTION_ERROR')));
        req.end();
      }),
      verify: (input, output) => {
        if (!exact(output, ['url', 'status', 'body', 'bytes', 'bodyHash'])) return false;
        if (output.url !== input.url) return false;
        if (output.status !== 200) return false;
        if (output.bodyHash !== sha(Buffer.from(output.body, 'utf8'))) return false;
        if (Buffer.byteLength(output.body, 'utf8') !== output.bytes) return false;
        return true;
      }
    }
  };

  // The names this sandbox exposes. The order is fixed so the catalogue is
  // comparable between runs.
  const names = Object.freeze(Object.keys(tools));

  function catalog() {
    // The catalogue carries the validator with it, so a caller that offers
    // these tools to a model can check an input without running anything.
    return names.map(name => Object.freeze({
      name,
      description: DESCRIPTIONS[name].description,
      inputSchema: Object.freeze({ ...DESCRIPTIONS[name].schema }),
      validate: input => tools[name].validate(input) === true
    }));
  }

  // Validate a proposed input without running anything.
  function inputValid(name, input) {
    const t = tools[name];
    if (!t) return false;
    try { return t.validate(input) === true; } catch { return false; }
  }

  // Run one sandbox tool and return a verified receipt.
  async function runVerifiedTool(name, input, taskId = 't1') {
    const t = tools[name];
    if (!t) deny('TOOL_DENIED');
    if (!label(taskId)) deny('INVALID_TASK');
    if (!t.validate(input)) deny('INVALID_INPUT');
    const output = await t.run(input);
    if (!t.verify(input, output)) deny('VERIFICATION_FAILED');
    return Object.freeze({ taskId, tool: name, inputHash: digest(input), outputHash: digest(output), output, status: 'verified' });
  }

  function close() { }
  return Object.freeze({ names, catalog, inputValid, runVerifiedTool, root: realRoot, allowedHosts: Object.freeze([...allowedHosts]), commands: Object.freeze([...commandMap.keys()]), close });
}
