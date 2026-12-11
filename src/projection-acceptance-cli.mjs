// Operator CLI for the mission projection acceptance.
//
//   run      run the acceptance that measures how a mission is projected from
//            its records rather than summarised by a model
//   catalog  show the outcomes this surface can show and the refusals it can
//            make
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptProjectionEndToEnd, runProjectionAcceptance } from './projection-acceptance.mjs';
import { openMissionProjection, MISSION_PROJECTION_SCHEMA, PROJECTION_OUTCOMES, PROJECTION_REFUSALS } from './mission-projection.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/projection-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_PROJECTION_COMMAND');
    const report = await acceptProjectionEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_PROJECTION_COMMAND');
    // The catalog is read from empty sources: it describes what this surface
    // would show, and it never touches a live mission.
    let body;
    try {
      const sources = {
        runtime: { state: () => null, stateHash: () => null, runs: () => [] },
        ledger: { state: () => null, charges: () => [] },
        contracts: { list: () => [], get: () => null },
        chain: { verify: () => ({ valid: true, entries: 0, headHash: '0'.repeat(64) }), missionEntries: () => [] }
      };
      const projection = openMissionProjection(sources, { mode: 'local-rehearsal', scope: { actor: 'catalog', tenant: 'local' } });
      body = {
        schema: MISSION_PROJECTION_SCHEMA,
        outcomes: PROJECTION_OUTCOMES,
        refusals: PROJECTION_REFUSALS,
        evidence: projection.evidence()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    }
    say(body);
    return;
  }
  deny('INVALID_PROJECTION_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'PROJECTION_COMMAND_FAILED'); process.exitCode = 1; }
