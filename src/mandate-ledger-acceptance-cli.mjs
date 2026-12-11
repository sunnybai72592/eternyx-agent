// Operator CLI for the shared mandate ledger acceptance.
//
//   run      run the acceptance that measures how the ledger arbitrates
//            between two hosts contending for the same mandate
//   catalog  show the mandates, hosts and grants this ledger holds
//
// The acceptance runs two callers against one ledger and measures what
// happens when they contend. It reaches no network, consults no model and
// performs no external action, and the report says so rather than implying
// otherwise.
import { acceptMandateLedgerEndToEnd, runMandateLedgerAcceptance } from './mandate-ledger-acceptance.mjs';
import { openMandateLedger, MANDATE_LEDGER_SCHEMA, MANDATE_ACTION_KINDS } from './mandate-ledger.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/mandate-ledger-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_LEDGER_COMMAND');
    const report = await acceptMandateLedgerEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_LEDGER_COMMAND');
    // The catalog is read from a throwaway ledger: it describes what this
    // host would arbitrate, and it never touches a live one.
    const root = mkdtempSync(join(tmpdir(), 'eternyx-ledger-catalog-'));
    const path = join(root, 'catalog.db');
    let ledger = null;
    let body;
    try {
      ledger = openMandateLedger(path, { mode: 'local-rehearsal', scope: { actor: 'catalog', tenant: 'local' } });
      body = {
        schema: MANDATE_LEDGER_SCHEMA,
        actionKinds: MANDATE_ACTION_KINDS,
        hosts: ledger.hosts(),
        mandates: ledger.mandates(),
        grants: ledger.grants(),
        actions: ledger.actions(),
        chain: ledger.verify()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (ledger) ledger.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_LEDGER_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'LEDGER_COMMAND_FAILED'); process.exitCode = 1; }
