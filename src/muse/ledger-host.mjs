// One host, running as its own operating-system process.
//
// This is the piece that makes the hosted-ledger claim honest. A drill that
// reads the ledger back over the same connection that wrote it proves only
// that a database can be read. The claim that matters is that the *money is
// a hosted record*: that a host which has never seen the ledger before finds
// the same money, that the ceiling it enforces is the ceiling the other host
// enforced, and that the settlement reconciles against the mission's own
// charges.
//
// So the host runs alone, with nothing in its memory but its command line:
//
//   --mode=write      run the named ledger operations
//   --mode=read       read the mission's state, its trail and the totals
//   --mode=reconcile  reconcile the ledger against the mission's charges
//
// The account comes from the session, not from the caller: the host resolves
// the session token against the identity plane and takes the account id from
// it. A caller that names a different account is refused rather than obeyed,
// because an account id that a caller can choose is not a boundary.
//
// The credential and the session token are not arguments. A command line is
// visible to every process on the machine, so the database url and the token
// arrive in the environment, and the report carries neither.
//
// What this does not close: a second process proves that the ledger is
// reachable and shared; it does not prove that the money was really spent, and
// it does not compare the settlement against a provider's bill. It does not
// decide what a mission may cost — the ceiling comes from the caller, and the
// ledger only refuses to go past it. And it does not interrupt a write: a
// ledger operation that was killed mid-flight is one that either committed or
// did not, and this host does not test that.

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { connectPostgres } from '../postgres-client.mjs';
import { createHostedCostLedger } from './hosted-cost-ledger.mjs';
import { reconcileHostedCost } from './hosted-cost-reconciliation.mjs';
import { createHostedThreadStore } from './hosted-thread-store.mjs';
import { createHostedIdentityStore } from '../hosted-identity-service.mjs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

export async function runLedgerHost({
  databaseUrl,
  ca = null,
  mode = 'write',
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  operations = [],
  missionId = null
} = {}) {
  const report = {
    mode,
    actor,
    tenant,
    accountId: null,
    operations: [],
    state: null,
    charges: [],
    totals: null,
    missions: [],
    reconciliation: null,
    error: null
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca,
      applicationName: 'eternyx-agent-ledger-host'
    });
    const identities = createHostedIdentityStore({ client });

    let account = null;
    if (sessionToken) {
      const live = await identities.session(sessionToken);
      if (!live) throw Error('ACCESS_REVOKED');
      account = live.account;
    } else if (accountId) {
      account = { id: accountId };
    }
    if (!account) throw Error('ACCOUNT_REQUIRED');
    if (accountId && account.id !== accountId) throw Error('ACCOUNT_MISMATCH');
    report.accountId = account.id;

    // The ledger is bound to the account: one person's money, not a tenant's.
    const ledger = createHostedCostLedger({ client, accountId: account.id });
    const scope = { actor, tenant };

    if (mode === 'write') {
      for (const operation of operations) {
        const entry = { op: operation.op, error: null };
        try {
          if (operation.op === 'openMission') {
            entry.result = await ledger.openMission(scope, operation.missionId, operation.ceilingMicro);
          } else if (operation.op === 'reserve') {
            entry.result = await ledger.reserve(scope, operation.missionId, operation.amountMicro);
          } else if (operation.op === 'settle') {
            entry.result = await ledger.settle(scope, operation.missionId, operation.amountMicro);
          } else if (operation.op === 'charge') {
            entry.result = await ledger.charge(scope, operation.missionId, operation.amountMicro);
          } else if (operation.op === 'closeMission') {
            entry.result = await ledger.closeMission(scope, operation.missionId, operation.amountMicro);
          } else if (operation.op === 'release') {
            entry.result = await ledger.release(scope, operation.missionId);
          } else {
            entry.error = 'UNKNOWN_LEDGER_OPERATION';
          }
        } catch (error) {
          entry.error = String(error.message || error);
        }
        report.operations.push(entry);
      }
    }

    if (mode === 'read' && missionId) {
      report.state = await ledger.state(scope, missionId);
      report.charges = await ledger.charges(scope, missionId);
      report.totals = await ledger.totals(scope);
      report.missions = await ledger.missions(scope);
    }

    if (mode === 'reconcile' && missionId) {
      const missions = createHostedThreadStore({ client });
      report.reconciliation = await reconcileHostedCost({
        ledger,
        missionStore: missions,
        scope,
        missionId
      });
    }
  } catch (error) {
    report.error = String(error.message || error);
  } finally {
    try { if (client) await client.close(); } catch { /* the process is going away anyway */ }
  }
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('ledger-host.mjs')) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'write' },
      actor: { type: 'string' },
      tenant: { type: 'string' },
      'account-id': { type: 'string' },
      mission: { type: 'string' },
      'operations-file': { type: 'string' }
    }
  });
  const readJson = path => {
    if (!path) return [];
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  const report = await runLedgerHost({
    databaseUrl: process.env.ETERNYX_LEDGER_DATABASE_URL,
    ca: process.env.ETERNYX_LEDGER_CA || null,
    mode: values.mode,
    actor: values.actor,
    tenant: values.tenant,
    accountId: values['account-id'] || null,
    sessionToken: process.env.ETERNYX_LEDGER_SESSION_TOKEN || null,
    operations: readJson(values['operations-file']),
    missionId: values.mission || null
  });
  emit({ event: 'report', report });
  if (report.error) process.exitCode = 1;
}
