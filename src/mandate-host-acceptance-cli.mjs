// Operator CLI for the mandate host acceptance.
//
//   run      run the acceptance that measures whether the supervisor, the
//            mandate ledger and the escalation surface are actually joined
//            when a mandate runs
//   catalog  show the chain state of a throwaway host: the supervisor's
//            mandates, the ledger's grants and actions, and the escalation
//            queue
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The transport is a local outbox and the report says so
// rather than implying otherwise.
import { acceptMandateHostEndToEnd, runMandateHostAcceptance } from './mandate-host-acceptance.mjs';
import { openMandateHost } from './mandate-host.mjs';
import { MANDATE_HOST_ACCEPTANCE_SCHEMA } from './mandate-host-acceptance.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/mandate-host-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_HOST_COMMAND');
    const report = await acceptMandateHostEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_HOST_COMMAND');
    // The catalog is read from a throwaway host: it describes what this
    // host would run, and it never touches a live one.
    const root = mkdtempSync(join(tmpdir(), 'eternyx-host-catalog-'));
    let host = null;
    let body;
    try {
      host = openMandateHost({
        supervisorPath: join(root, 'supervisor.db'),
        ledgerPath: join(root, 'ledger.db'),
        escalationPath: join(root, 'escalation.db'),
        scope: { actor: 'catalog', tenant: 'local' },
        hostId: 'catalog-host'
      });
      body = {
        schema: MANDATE_HOST_ACCEPTANCE_SCHEMA,
        supervisor: {
          mandates: host.supervisor.list(),
          active: host.supervisor.active(),
          chain: host.supervisor.verify()
        },
        ledger: {
          hosts: host.ledger.hosts(),
          mandates: host.ledger.mandates(),
          grants: host.ledger.grants(),
          actions: host.ledger.actions(),
          chain: host.ledger.verify()
        },
        escalation: {
          escalations: host.surface.list(),
          chain: host.surface.verify(),
          evidence: host.surface.evidence()
        }
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (host) host.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_HOST_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'HOST_COMMAND_FAILED'); process.exitCode = 1; }
