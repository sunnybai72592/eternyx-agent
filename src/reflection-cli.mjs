import { createReflectionLoop } from './reflection-loop.mjs';
import { openPolicyArtifacts } from './policy-artifacts.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Operator CLI for the reflection loop.
//
// A reflection is a critique of a finished run. This surface produces one
// from a recorded run file, verifies a reflection that has already been
// produced, and may hand a paired evaluation to the policy registry as a
// candidate. It never activates anything: activation needs a typed operator
// review in the registry itself.
//
//   reflect --run <run.json>
//   verify  --report <report.json>
//   propose --run <run.json> --summary <summary.json> --payload <payload.json>
//
// The policy registry path comes from ETERNYX_POLICY_ARTIFACTS_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/reflection-cli.mjs reflect --run <run.json> | verify --report <report.json> | propose --run <run.json> --summary <summary.json> --payload <payload.json>';

function readJson(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_REFLECTION_FILE');
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { deny('INVALID_REFLECTION_FILE'); }
  return parsed;
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) deny('INVALID_REFLECTION_COMMAND');
    const key = a.slice(2);
    if (!['run', 'report', 'summary', 'payload'].includes(key)) deny('INVALID_REFLECTION_COMMAND');
    if (out[key] !== undefined) deny('INVALID_REFLECTION_COMMAND');
    out[key] = argv[++i];
    if (out[key] === undefined) deny('INVALID_REFLECTION_COMMAND');
  }
  return out;
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'verify') {
    const f = flags(argv.slice(1));
    if (!f.report || f.run || f.summary || f.payload) deny('INVALID_REFLECTION_COMMAND');
    const loop = createReflectionLoop({ mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
    say(loop.verifyReflection(readJson(f.report)));
    return;
  }
  if (command === 'reflect') {
    const f = flags(argv.slice(1));
    if (!f.run || f.report || f.summary || f.payload) deny('INVALID_REFLECTION_COMMAND');
    const loop = createReflectionLoop({ mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
    say(loop.reflect({ run: readJson(f.run) }));
    return;
  }
  if (command === 'propose') {
    const f = flags(argv.slice(1));
    if (!f.run || !f.summary || !f.payload || f.report) deny('INVALID_REFLECTION_COMMAND');
    const policyPath = process.env.ETERNYX_POLICY_ARTIFACTS_PATH;
    if (typeof policyPath !== 'string' || policyPath.length === 0) deny('POLICY_PATH_REQUIRED');
    const artifacts = openPolicyArtifacts(policyPath, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
    try {
      const loop = createReflectionLoop({ mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' }, policyArtifacts: artifacts });
      say(loop.proposePolicy({ run: readJson(f.run), summary: readJson(f.summary), payload: readJson(f.payload) }));
    } finally { artifacts.close(); }
    return;
  }
  deny('INVALID_REFLECTION_COMMAND');
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'REFLECTION_COMMAND_FAILED'); process.exitCode = 1; }
