// Operator CLI for the stale mandate acceptance.
//
//   run      run the acceptance that measures whether a quiet mandate is
//            noticed, whether a human is asked a question the record can
//            answer, and whether every negative control fails
//   catalog  show the refusals this surface can make and the evidence flags
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptStaleMandateEndToEnd, runStaleMandateAcceptance } from './stale-mandate-acceptance.mjs';
import { openStaleMandateSurface, STALE_MANDATE_SCHEMA, STALE_MANDATE_REFUSALS, RE_ENGAGEMENT_STATES, RE_ENGAGEMENT_DECISIONS, STALE_REASONS } from './stale-mandate.mjs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/stale-mandate-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_STALE_MANDATE_COMMAND');
    const report = await acceptStaleMandateEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_STALE_MANDATE_COMMAND');
    // The catalog is read from empty sources: it describes what this surface
    // would refuse and what it would record, and it never touches a live
    // mandate.
    let body;
    try {
      const empty = {
        supervisor: { list: () => [], events: () => [], verify: () => ({ valid: true, entries: 0, headHash: '0'.repeat(64) }) },
        ledger: { mandates: () => [], events: () => [], verify: () => ({ valid: true, entries: 0, headHash: '0'.repeat(64) }) },
        escalations: { list: () => [], events: () => [], verify: () => ({ valid: true, entries: 0, headHash: '0'.repeat(64) }) }
      };
      const catalogPath = join(tmpdir(), `eternyx-stale-catalog-${process.pid}-${Date.now()}.db`);
      const watcher = openStaleMandateSurface(catalogPath, {
        mode: 'local-rehearsal',
        scope: { actor: 'catalog', tenant: 'local' },
        sources: empty
      });
      body = {
        schema: STALE_MANDATE_SCHEMA,
        refusals: STALE_MANDATE_REFUSALS,
        states: RE_ENGAGEMENT_STATES,
        decisions: RE_ENGAGEMENT_DECISIONS,
        reasons: STALE_REASONS,
        evidence: watcher.evidence()
      };
      watcher.close();
      try { rmSync(catalogPath, { force: true }); } catch { /* the catalog store is temporary */ }
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    }
    say(body);
    return;
  }
  deny('INVALID_STALE_MANDATE_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'STALE_MANDATE_COMMAND_FAILED'); process.exitCode = 1; }
