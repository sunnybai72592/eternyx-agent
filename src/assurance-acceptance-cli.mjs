// Operator CLI for the assurance acceptance.
//
//   run      run the acceptance that measures whether the ledger is honest:
//            a claim with no gate is refused, a gate that did not run proves
//            nothing, a failed gate breaks a capability, and the published
//            ledger cannot be edited into saying something else
//   catalog  show the checks, the claim kinds and the refusals
//
// The acceptance reaches no network, consults no model, contacts no external
// channel and runs against temporary stores in this process. The report says
// so rather than implying otherwise.
import { acceptAssuranceEndToEnd } from './assurance-acceptance.mjs';
import { ASSURANCE_SCHEMA, ASSURANCE_REFUSALS, ASSURANCE_CHECK_KINDS, CLAIM_KINDS, CLAIM_STATES, MANUAL_GATE } from './assurance-registry.mjs';
import { assuranceSuite } from './assurance-suite.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/assurance-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_ASSURANCE_COMMAND');

  if (command === 'run') {
    const report = await acceptAssuranceEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    say({
      schema: ASSURANCE_SCHEMA,
      checks: assuranceSuite().map(check => ({ id: check.id, kind: check.kind, description: check.description })),
      checkKinds: ASSURANCE_CHECK_KINDS,
      claimKinds: CLAIM_KINDS,
      claimStates: CLAIM_STATES,
      manualGate: MANUAL_GATE,
      refusals: ASSURANCE_REFUSALS
    });
    return;
  }
  deny('INVALID_ASSURANCE_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ASSURANCE_COMMAND_FAILED'); process.exitCode = 1; }
