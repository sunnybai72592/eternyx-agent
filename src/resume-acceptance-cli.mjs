// Operator CLI for the safe unattended resume acceptance.
//
//   run      run the acceptance that measures how a suspended mandate comes
//            back, and what it refuses to come back without
//   catalog  show the bounds a resume operates under, and the state of a
//            throwaway supervisor instance
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptResumeEndToEnd, runResumeAcceptance } from './resume-acceptance.mjs';
import { openAutonomySupervisor, MANDATE_BOUNDS, CONTINUOUS_LEVELS } from './autonomy-supervisor.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/resume-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_RESUME_COMMAND');
    const report = await acceptResumeEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_RESUME_COMMAND');
    const root = mkdtempSync(join(tmpdir(), 'eternyx-resume-catalog-'));
    const path = join(root, 'catalog.db');
    let supervisor = null;
    let body;
    try {
      supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope: { actor: 'catalog', tenant: 'local' } });
      body = {
        bounds: MANDATE_BOUNDS,
        levels: CONTINUOUS_LEVELS,
        mandates: supervisor.list(),
        chain: supervisor.verify()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (supervisor) supervisor.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_RESUME_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'RESUME_COMMAND_FAILED'); process.exitCode = 1; }
