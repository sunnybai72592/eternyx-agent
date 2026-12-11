// Operator CLI for the escalation surface acceptance.
//
//   run      run the acceptance that measures how a mandate leaving its
//            mandate reaches a human, and how the queue behaves when the
//            channel fails
//   catalog  show the escalation reasons, decisions and states this surface
//            knows, and the chain of a throwaway instance
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The transport is a local outbox and the report says so
// rather than implying otherwise.
import { acceptEscalationEndToEnd, runEscalationAcceptance } from './escalation-acceptance.mjs';
import { openEscalationSurface, ESCALATION_SURFACE_SCHEMA, ESCALATION_REASONS, ESCALATION_DECISIONS, ESCALATION_STATES } from './escalation-surface.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/escalation-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_ESCALATION_COMMAND');
    const report = await acceptEscalationEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_ESCALATION_COMMAND');
    // The catalog is read from a throwaway surface: it describes what this
    // host would escalate, and it never touches a live one.
    const root = mkdtempSync(join(tmpdir(), 'eternyx-escalation-catalog-'));
    const path = join(root, 'catalog.db');
    let surface = null;
    let body;
    try {
      surface = openEscalationSurface(path, { mode: 'local-rehearsal', scope: { actor: 'catalog', tenant: 'local' } });
      body = {
        schema: ESCALATION_SURFACE_SCHEMA,
        reasons: ESCALATION_REASONS,
        decisions: ESCALATION_DECISIONS,
        states: ESCALATION_STATES,
        escalations: surface.list(),
        outbox: surface.outbox(),
        chain: surface.verify(),
        evidence: surface.evidence()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (surface) surface.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_ESCALATION_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ESCALATION_COMMAND_FAILED'); process.exitCode = 1; }
