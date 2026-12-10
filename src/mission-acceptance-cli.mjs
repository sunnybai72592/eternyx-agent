import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMissionAcceptance, runMissionRecoveryDrill, acceptMissionEndToEnd } from './mission-acceptance.mjs';

// Operator CLI for the end-to-end mission acceptance.
//
//   accept   run the acceptance leg: intake, review, supervised execution,
//            model boundaries, governed planning, the audit chain and the
//            incident record
//   drill    run the disaster-recovery leg: kill a mission mid-flight and
//            prove what survives, what is refused and what runs exactly once
//   all      run both legs and report them together
//
// The directory comes from ETERNYX_MISSION_ACCEPTANCE_DIR. Without it a
// scratch directory is used and removed afterwards.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/mission-acceptance-cli.mjs accept | drill | all';

function directory() {
  const configured = process.env.ETERNYX_MISSION_ACCEPTANCE_DIR;
  if (typeof configured === 'string' && configured.length > 0) return { dir: configured, temporary: false };
  return { dir: mkdtempSync(join(tmpdir(), 'eternyx-mission-acceptance-')), temporary: true };
}

async function main([command, ...rest]) {
  if (!command || command === '--help') { console.log(usage); return; }
  if (rest.length) deny('INVALID_MISSION_ACCEPTANCE_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const { dir, temporary } = directory();
  try {
    if (command === 'accept') { say(await runMissionAcceptance({ dir })); return; }
    if (command === 'drill') { say(await runMissionRecoveryDrill({ dir })); return; }
    if (command === 'all') { say(await acceptMissionEndToEnd({ dir })); return; }
    deny('INVALID_MISSION_ACCEPTANCE_COMMAND');
  } finally {
    if (temporary) rmSync(dir, { recursive: true, force: true });
  }
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'MISSION_ACCEPTANCE_COMMAND_FAILED'); process.exitCode = 1; }
