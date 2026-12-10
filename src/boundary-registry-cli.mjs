// Operator CLI for the boundary registry.
//
// The registry answers one question: does every module in this tree that
// calls a model declare the boundary it owns, and does the declaration match
// the code?
//
//   audit       read the source and report the model-facing modules
//   boundaries  list the declared boundaries
//
// A module that calls a model and declares no boundary is unregistered, and
// the audit fails. The audit reads source text rather than running the
// program, so it proves the declaration is present and honest, not that the
// screening inside it is complete.
import { auditRepositoryBoundaries } from './boundary-registry.mjs';
import { MODEL_BOUNDARIES } from './model-boundary.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/boundary-registry-cli.mjs audit | boundaries';

function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_BOUNDARY_REGISTRY_COMMAND');
  if (!['audit', 'boundaries'].includes(command)) deny('INVALID_BOUNDARY_REGISTRY_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'boundaries') {
    say({
      schema: 'eternyx-boundary-registry-boundaries-v1',
      boundaries: MODEL_BOUNDARIES.map(boundary => ({ id: boundary.id, kind: boundary.kind }))
    });
    return;
  }

  const report = auditRepositoryBoundaries({ probedBoundaries: MODEL_BOUNDARIES.map(boundary => boundary.id) });
  say(report);
  if (!report.passed) process.exitCode = 2;
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'BOUNDARY_REGISTRY_COMMAND_FAILED'); process.exitCode = 1; }
