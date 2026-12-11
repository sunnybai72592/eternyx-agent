// Operator CLI for the expectation contract acceptance.
//
//   run      run the acceptance that measures how a contract is derived from
//            an approved mandate and how a run is checked against it
//   catalog  show the clause kinds and the reasons a mandate will ask for
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptExpectationEndToEnd, runExpectationAcceptance } from './expectation-acceptance.mjs';
import { openExpectationContract, EXPECTATION_CONTRACT_SCHEMA, CLAUSE_KINDS, ASK_REASONS, CONTRACT_STATES } from './expectation-contract.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/expectation-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_EXPECTATION_COMMAND');
    const report = await acceptExpectationEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_EXPECTATION_COMMAND');
    // The catalog is read from a throwaway contract store: it describes what
    // this host would promise, and it never touches a live one.
    const root = mkdtempSync(join(tmpdir(), 'eternyx-expectation-catalog-'));
    const path = join(root, 'catalog.db');
    let contracts = null;
    let body;
    try {
      contracts = openExpectationContract(path, { mode: 'local-rehearsal', scope: { actor: 'catalog', tenant: 'local' } });
      body = {
        schema: EXPECTATION_CONTRACT_SCHEMA,
        clauseKinds: CLAUSE_KINDS,
        askReasons: ASK_REASONS,
        states: CONTRACT_STATES,
        contracts: contracts.list(),
        chain: contracts.verify(),
        evidence: contracts.evidence()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (contracts) contracts.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_EXPECTATION_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'EXPECTATION_COMMAND_FAILED'); process.exitCode = 1; }
