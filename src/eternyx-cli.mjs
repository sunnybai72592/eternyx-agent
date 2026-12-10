import { openControlPlane, SUBSYSTEMS } from './control-plane.mjs';

// The single operator entry point for the agent.
//
// Every governed subsystem in the repository has its own review CLI, which is
// right for depth and wrong for operation: an operator asking "is the system
// healthy" should not have to know that the answer is spread across eleven
// commands and eleven environment variables.
//
//   status       one view of every subsystem that keeps durable state
//   doctor       the findings, and nothing else
//   verify       recompute every hash chain the system keeps
//   subsystems   the subsystem registry this surface reads
//
// The paths come from the same environment variables the subsystem CLIs use,
// so a store configured for one surface is visible to all of them.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/eternyx-cli.mjs status | doctor | verify | subsystems';

function key() {
  const raw = process.env.ETERNYX_AUDIT_CHAIN_KEY;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!/^[0-9a-f]{64,}$/i.test(raw)) deny('INVALID_AUDIT_KEY');
  return Buffer.from(raw, 'hex');
}

function scope() {
  const actor = process.env.ETERNYX_CONTROL_PLANE_ACTOR ?? 'local-operator';
  const tenant = process.env.ETERNYX_CONTROL_PLANE_TENANT ?? 'local';
  return { actor, tenant };
}

function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_ETERNYX_COMMAND');
  if (!['status', 'doctor', 'verify', 'subsystems'].includes(command)) deny('INVALID_ETERNYX_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'subsystems') {
    say({ schema: 'eternyx-control-plane-subsystems-v1', subsystems: SUBSYSTEMS.map(item => ({ id: item.id, env: item.env, chain: typeof item.chain === 'function' })) });
    return;
  }
  const plane = openControlPlane({ key: key(), scope: scope() });
  try {
    if (command === 'status') say(plane.status());
    else if (command === 'doctor') say(plane.doctor());
    else say(plane.verify());
  } finally {
    plane.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ETERNYX_COMMAND_FAILED'); process.exitCode = 1; }
