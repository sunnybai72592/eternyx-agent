import { createSandbox } from './sandbox-tools.mjs';

// Operator CLI for the sandboxed tool surface.
//
// The CLI creates a sandbox from operator configuration and runs one
// allowlisted tool against it. It never accepts a program, a host or a path
// that the configuration did not already name, and it never runs a shell.
//
//   catalog                       the tools and their input shapes
//   read <path>                  read a file from the root
//   write <path> <content>        write a file into the root
//   mkdir <path>                 create a directory in the root
//   exec <command> [args...]     run an allowlisted program
//   get <url>                    fetch an allowlisted host
//
// The root comes from ETERNYX_SANDBOX_ROOT. The allowlists come from
// ETERNYX_SANDBOX_EGRESS_HOSTS and ETERNYX_SANDBOX_COMMANDS, both
// comma-separated and both empty by default.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/sandbox-tools-cli.mjs catalog | read <path> | write <path> <content> | mkdir <path> | exec <command> [args...] | get <url>';

function listEnv(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function open() {
  const root = process.env.ETERNYX_SANDBOX_ROOT;
  if (typeof root !== 'string' || root.length === 0) deny('SANDBOX_ROOT_REQUIRED');
  const commands = listEnv('ETERNYX_SANDBOX_COMMANDS').map(name => ({ name, args: listEnv('ETERNYX_SANDBOX_ARGS_' + name.toUpperCase().replace(/[^A-Z0-9]/g, '_')) }));
  return createSandbox({ root, egressHosts: listEnv('ETERNYX_SANDBOX_EGRESS_HOSTS'), commands });
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === '--help') { console.log(usage); return; }
  const sandbox = open();
  try {
    if (command === 'catalog') { say(sandbox.catalog()); return; }
    if (command === 'read') {
      if (args.length !== 1) deny('INVALID_SANDBOX_COMMAND');
      say((await sandbox.runVerifiedTool('fs.read', { path: args[0] })).output);
      return;
    }
    if (command === 'write') {
      if (args.length !== 2) deny('INVALID_SANDBOX_COMMAND');
      say((await sandbox.runVerifiedTool('fs.write', { path: args[0], content: args[1] })).output);
      return;
    }
    if (command === 'mkdir') {
      if (args.length !== 1) deny('INVALID_SANDBOX_COMMAND');
      say((await sandbox.runVerifiedTool('fs.mkdir', { path: args[0] })).output);
      return;
    }
    if (command === 'exec') {
      if (args.length < 1) deny('INVALID_SANDBOX_COMMAND');
      say((await sandbox.runVerifiedTool('process.exec', { command: args[0], args: args.slice(1) })).output);
      return;
    }
    if (command === 'get') {
      if (args.length !== 1) deny('INVALID_SANDBOX_COMMAND');
      say((await sandbox.runVerifiedTool('http.get', { url: args[0] })).output);
      return;
    }
    deny('INVALID_SANDBOX_COMMAND');
  } finally {
    sandbox.close();
  }
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'SANDBOX_COMMAND_FAILED'); process.exitCode = 1; }
