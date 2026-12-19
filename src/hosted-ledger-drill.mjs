// The hosted ledger drill: the money is a hosted record.
//
// The local ledger (`src/cost-ledger.mjs`) is one SQLite file on one machine.
// It enforces the financial limits — a mission's ceiling, a reservation, a
// settlement — outside model control, so a prompt cannot raise a limit or
// silence a spend. But a ledger in a file on one machine is a ledger that
// only that machine can enforce, while the mission's own charges live in a
// hosted database, and the two are reconciled by a comparison rather than by
// one table.
//
// This drill proves the hosted version, against a real hosted PostgreSQL:
//
//   * it starts Host A as its own operating-system process, and Host A opens
//     a mission's money, reserves against it and settles part of it;
//   * it starts Host B as a **separate, independent process**, and Host B
//     reads the money back: the same ceiling, the same settlement, the same
//     trail;
//   * the settlement reconciles against the mission plane's own charges,
//     which are a record written by different code — and the difference is
//     zero;
//   * the ceiling holds: a reservation past it is refused, and a ceiling can
//     never be raised;
//   * a settlement above the reservation is refused;
//   * two hosts reserving against the same ceiling at the same time cannot
//     both pass it: one is refused, and the money trail accounts for one
//     reservation;
//   * another tenant sees nothing, and another *account* in the same tenant
//     sees nothing — the money belongs to a person;
//   * a host holding the owner's session but naming the other account is
//     refused, and a revoked session reads nothing;
//   * and the drill cleans up only its own rows, verifies that it did, and
//     computes its verdict *after* the cleanup.
//
// The credential and the session token never reach a command line. They go
// into the child's environment, which is not in the process list, and the
// report carries neither.
//
// What this does not close: this drill proves that the money is recorded,
// shared, bounded and reconcilable across processes and hosts. It does not
// prove that the money was spent: the settled amount is what the agent
// *claimed*, and nothing here compares it with a provider's bill. It does not
// encrypt the rows at rest and it has no retention policy. It does not
// decide what a mission may cost — the ceiling comes from the caller, and the
// ledger only refuses to go past it. It uses the rehearsal database, not the
// canonical project, unless the operator names the canonical one, and the
// release gate still reports `productionReady: false`.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedCostLedger, LEDGER_SCHEMA } from './muse/hosted-cost-ledger.mjs';
import { reconcileHostedCost } from './muse/hosted-cost-reconciliation.mjs';
import { createHostedThreadStore, MISSION_SCHEMA } from './muse/hosted-thread-store.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';

const HOST_PATH = join(root, 'src/muse/ledger-host.mjs');
const LEDGER_CANDIDATE = 'db/ledger-candidate.sql';
const MISSION_CANDIDATE = 'db/mission-candidate.sql';
const IDENTITY_CANDIDATE = 'db/identity-candidate.sql';
const HOST_TIMEOUT_MS = 60000;

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

// The schema has to be there before the drill can mean anything. When it is
// not there the drill applies the reviewed candidate, and it says so.
async function ensureSchema(client, schema, candidate) {
  const found = await client.query(
    "select nspname from pg_namespace where nspname='" + schema + "'"
  );
  if (found.rows.length) return { applied: false, schema };
  const sql = readFileSync(join(root, candidate), 'utf8');
  await client.execute(sql);
  return { applied: true, schema };
}

// A host, running as its own process.
function spawnHost({
  databaseUrl,
  ca,
  mode,
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  operations = [],
  missionId = null,
  workDirectory,
  name
}) {
  const operationsFile = join(workDirectory, name + '-operations.json');
  writeFileSync(operationsFile, JSON.stringify(operations));

  const args = [
    HOST_PATH,
    '--mode', mode,
    '--actor', actor,
    '--tenant', tenant,
    '--operations-file', operationsFile
  ];
  if (accountId) args.push('--account-id', accountId);
  if (missionId) args.push('--mission', missionId);

  const env = { ...process.env };
  env.ETERNYX_LEDGER_DATABASE_URL = databaseUrl;
  env.ETERNYX_LEDGER_CA = ca || '';
  env.ETERNYX_LEDGER_SESSION_TOKEN = sessionToken || '';

  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const events = [];
  let report = null;
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        try {
          const parsed = JSON.parse(line);
          events.push(parsed);
          if (parsed.event === 'report') report = parsed.report;
        } catch {
          // A line that is not JSON is not an event; it is ignored.
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const timeout = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* it is gone already */ } }, HOST_TIMEOUT_MS);
  const done = new Promise(resolve => {
    child.on('exit', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
  });
  return { child, events, done, stderr: () => stderr, report: () => report };
}

export async function runHostedLedgerDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-ledger-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const scope = { actor: 'ledger-drill-' + suffix, tenant: 'ledger-' + suffix };
  const otherTenant = 'ledger-other-' + suffix;
  const email = 'ledger-drill-' + suffix + '@eternyx.invalid';
  const password = 'drill password ' + suffix;
  const workDirectory = mkdtempSync(join(tmpdir(), 'eternyx-ledger-' + suffix + '-'));

  const missions = {
    main: 'mission-main-' + suffix,
    ceiling: 'mission-ceiling-' + suffix,
    settle: 'mission-settle-' + suffix,
    race: 'mission-race-' + suffix,
    closed: 'mission-closed-' + suffix
  };

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { ledger: false, mission: false, identity: false },
    wrote: null,
    readBack: null,
    reconciliation: null,
    ceiling: {},
    settlement: {},
    race: {},
    isolation: {},
    release: {},
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that the money is a hosted record — recorded, shared, ' +
      'bounded and reconcilable across processes and hosts — and nothing more. It does not prove the money ' +
      'was spent: the settled amount is what the agent claimed, and nothing here compares it with a ' +
      'provider\'s bill. It does not encrypt the rows at rest and it has no retention policy. It does not ' +
      'decide what a mission may cost — the ceiling comes from the caller, and the ledger only refuses to go ' +
      'past it. It uses the rehearsal database and not the canonical project unless the operator names the ' +
      'canonical one, and the release gate still reports `productionReady: false`.'
  };

  let client = null;
  let identities = null;
  let account = null;
  let otherAccount = null;
  let sessionToken = null;
  const createdSchemas = [];
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };

  const runHost = options => spawnHost({
    databaseUrl,
    ca: transport.sslrootcert,
    workDirectory,
    ...options
  });

  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName });
    const ledgerSchema = await ensureSchema(client, LEDGER_SCHEMA, LEDGER_CANDIDATE);
    const missionSchema = await ensureSchema(client, MISSION_SCHEMA, MISSION_CANDIDATE);
    const identitySchema = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    report.schema = {
      ledger: ledgerSchema.applied,
      mission: missionSchema.applied,
      identity: identitySchema.applied
    };
    if (ledgerSchema.applied) createdSchemas.push(LEDGER_SCHEMA);
    if (missionSchema.applied) createdSchemas.push(MISSION_SCHEMA);
    if (identitySchema.applied) createdSchemas.push(IDENTITY_SCHEMA);

    identities = createHostedIdentityStore({ client });
    account = await identities.register({ email, password });
    const session = await identities.openSession(account);
    sessionToken = session.token;
    otherAccount = await identities.register({
      email: 'ledger-other-' + suffix + '@eternyx.invalid',
      password
    });

    // 1 — Host A writes the money, as its own process.
    const hostA = runHost({
      mode: 'write',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      operations: [
        { op: 'openMission', missionId: missions.main, ceilingMicro: 1000000 },
        { op: 'reserve', missionId: missions.main, amountMicro: 400000 },
        { op: 'charge', missionId: missions.main, amountMicro: 400000 }
      ],
      name: 'host-a'
    });
    const exitA = await hostA.done;
    const reportA = hostA.report();
    report.wrote = { operations: reportA?.operations ?? [], error: reportA?.error ?? null };
    report.hostA = { exitCode: exitA.code, error: reportA?.error ?? null };
    if (reportA?.error) throw Error('THE_FIRST_HOST_FAILED_' + reportA.error);
    const failures0 = reportA.operations.filter(entry => entry.error);
    if (failures0.length) throw Error('THE_FIRST_HOST_WAS_REFUSED_' + failures0[0].error);

    // 2 — Host B is a separate process and reads the money back.
    const hostB = runHost({
      mode: 'read',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      missionId: missions.main,
      name: 'host-b'
    });
    const exitB = await hostB.done;
    const reportB = hostB.report();
    report.hostB = { exitCode: exitB.code, error: reportB?.error ?? null };
    if (reportB?.error) throw Error('THE_SECOND_HOST_FAILED_' + reportB.error);
    report.readBack = {
      state: reportB?.state ?? null,
      charges: reportB?.charges ?? [],
      totals: reportB?.totals ?? null
    };
    if (!report.readBack.state) throw Error('THE_MONEY_DID_NOT_COME_BACK');
    if (report.readBack.state.ceilingMicro !== 1000000) throw Error('THE_CEILING_CHANGED');
    if (report.readBack.state.settledMicro !== 400000) throw Error('THE_SETTLEMENT_DID_NOT_COME_BACK');
    if (report.readBack.state.reservedMicro !== 0) throw Error('THE_RESERVATION_DID_NOT_COME_BACK');
    if (report.readBack.charges.length !== 2) throw Error('THE_TRAIL_DID_NOT_COME_BACK');
    if (report.readBack.charges[0].kind !== 'reserved') throw Error('THE_TRAIL_STARTED_WRONG');
    if (report.readBack.charges[1].kind !== 'settled') throw Error('THE_TRAIL_ENDED_WRONG');

    // 3 — the settlement reconciles against the mission plane's own charges.
    {
      const threads = createHostedThreadStore({ client });
      await threads.openThread(scope, {
        threadId: missions.main,
        missionId: missions.main,
        title: 'ledger drill mission',
        objective: 'reconcile the ledger against the mission'
      });
      await threads.charge(scope, missions.main, { key: 'tool-1', micro: 400000, tool: 'text.stats' });
      const ledger = createHostedCostLedger({ client, accountId: account.id });
      const reconciliation = await reconcileHostedCost({
        ledger,
        missionStore: threads,
        scope,
        missionId: missions.main
      });
      report.reconciliation = {
        ledgerSettledMicro: reconciliation.ledgerSettledMicro,
        missionChargedMicro: reconciliation.missionChargedMicro,
        differenceMicro: reconciliation.differenceMicro,
        reconciled: reconciliation.reconciled
      };
      if (!reconciliation.reconciled) throw Error('THE_MONEY_DID_NOT_RECONCILE');
      if (reconciliation.differenceMicro !== 0) throw Error('THE_RECONCILIATION_DIFFERED');
      if (reconciliation.missionChargedMicro !== 400000) throw Error('THE_MISSION_WAS_NOT_CHARGED');
    }

    // 4 — the ceiling holds, and it can never be raised.
    {
      const probe = runHost({
        mode: 'write',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        operations: [
          { op: 'openMission', missionId: missions.ceiling, ceilingMicro: 100000 },
          { op: 'reserve', missionId: missions.ceiling, amountMicro: 100000 },
          { op: 'reserve', missionId: missions.ceiling, amountMicro: 1 },
          { op: 'openMission', missionId: missions.main, ceilingMicro: 5000000 }
        ],
        name: 'host-ceiling'
      });
      await probe.done;
      const probeReport = probe.report();
      if (probeReport?.error) throw Error('THE_CEILING_PROBE_FAILED_' + probeReport.error);
      const ops = probeReport?.operations ?? [];
      report.ceiling = {
        refused: ops[2]?.error ?? null,
        ceilingAfterAttempt: ops[3]?.result?.ceilingMicro ?? null
      };
      if (report.ceiling.refused !== 'COST_LIMIT_EXCEEDED') {
        throw Error('THE_CEILING_WAS_NOT_ENFORCED_GOT_' + (report.ceiling.refused ?? 'none'));
      }
      if (report.ceiling.ceilingAfterAttempt !== 1000000) {
        throw Error('THE_CEILING_WAS_RAISED');
      }
    }

    // 5 — a settlement above the reservation is refused.
    {
      const probe = runHost({
        mode: 'write',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        operations: [
          { op: 'openMission', missionId: missions.settle, ceilingMicro: 100000 },
          { op: 'reserve', missionId: missions.settle, amountMicro: 1000 },
          { op: 'settle', missionId: missions.settle, amountMicro: 2000 }
        ],
        name: 'host-settle'
      });
      await probe.done;
      const probeReport = probe.report();
      if (probeReport?.error) throw Error('THE_SETTLEMENT_PROBE_FAILED_' + probeReport.error);
      const ops = probeReport?.operations ?? [];
      report.settlement = { refused: ops[2]?.error ?? null };
      if (report.settlement.refused !== 'SETTLEMENT_EXCEEDS_RESERVATION') {
        throw Error('THE_SETTLEMENT_WAS_NOT_REFUSED_GOT_' + (report.settlement.refused ?? 'none'));
      }
    }

    // 6 — two hosts, one ceiling: the money is reserved once.
    {
      const operations = [
        { op: 'openMission', missionId: missions.race, ceilingMicro: 1000000 },
        { op: 'reserve', missionId: missions.race, amountMicro: 600000 }
      ];
      const first = runHost({
        mode: 'write', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, operations, name: 'host-race-a'
      });
      const second = runHost({
        mode: 'write', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, operations, name: 'host-race-b'
      });
      await Promise.all([first.done, second.done]);
      const reports = [first.report(), second.report()];
      const reserved = reports.flatMap(entry => entry?.operations ?? []).filter(op => op.op === 'reserve');
      const refused = reserved.filter(op => op.error === 'COST_LIMIT_EXCEEDED');
      const ledger = createHostedCostLedger({ client, accountId: account.id });
      const state = await ledger.state(scope, missions.race);
      report.race = {
        hosts: 2,
        reserved: reserved.filter(op => !op.error).length,
        refused: refused.length,
        reservedMicro: state?.reservedMicro ?? 0,
        ceilingMicro: state?.ceilingMicro ?? 0
      };
      if (report.race.reserved !== 1) throw Error('BOTH_HOSTS_RESERVED');
      if (report.race.refused !== 1) throw Error('THE_SECOND_RESERVATION_WAS_NOT_REFUSED');
      if (report.race.reservedMicro !== 600000) throw Error('THE_RESERVED_AMOUNT_IS_WRONG');
    }

    // 7 — closing a mission settles the cost and releases the remainder, and
    // the trail accounts for the whole reservation.
    {
      const probe = runHost({
        mode: 'write',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        operations: [
          { op: 'openMission', missionId: missions.closed, ceilingMicro: 100000 },
          { op: 'reserve', missionId: missions.closed, amountMicro: 1000 },
          { op: 'closeMission', missionId: missions.closed, amountMicro: 400 }
        ],
        name: 'host-close'
      });
      await probe.done;
      const probeReport = probe.report();
      if (probeReport?.error) throw Error('THE_CLOSE_PROBE_FAILED_' + probeReport.error);
      const ledger = createHostedCostLedger({ client, accountId: account.id });
      const state = await ledger.state(scope, missions.closed);
      const charges = await ledger.charges(scope, missions.closed);
      report.release = {
        state: state?.state ?? null,
        settledMicro: state?.settledMicro ?? 0,
        reservedMicro: state?.reservedMicro ?? 0,
        charges: charges.map(charge => ({ kind: charge.kind, amountMicro: charge.amountMicro }))
      };
      if (report.release.state !== 'settled') throw Error('THE_MISSION_WAS_NOT_SETTLED');
      if (report.release.settledMicro !== 400) throw Error('THE_SETTLED_AMOUNT_IS_WRONG');
      if (report.release.reservedMicro !== 0) throw Error('THE_RESERVATION_WAS_NOT_RELEASED');
      if (report.release.charges.length !== 3) throw Error('THE_TRAIL_IS_INCOMPLETE');
      const released = report.release.charges.find(charge => charge.kind === 'released');
      if (!released || released.amountMicro !== 600) throw Error('THE_REMAINDER_WAS_NOT_RELEASED');
    }

    // 8 — another tenant sees nothing.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: otherTenant,
        accountId: account.id,
        sessionToken,
        missionId: missions.main,
        name: 'host-other-tenant'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.tenant = {
        error: otherReport?.error ?? null,
        state: otherReport?.state ?? null,
        totals: otherReport?.totals ?? null
      };
      if (otherReport?.error) throw Error('THE_OTHER_TENANT_FAILED_' + otherReport.error);
      if (report.isolation.tenant.state !== null) throw Error('THE_OTHER_TENANT_SAW_THE_MONEY');
      if ((report.isolation.tenant.totals?.missions ?? 0) !== 0) throw Error('THE_OTHER_TENANT_SAW_A_MISSION');
    }

    // 9 — another account in the same tenant sees nothing. The money belongs
    // to a person, not to a tenant.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: otherAccount.id,
        missionId: missions.main,
        name: 'host-other-account'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.account = {
        error: otherReport?.error ?? null,
        state: otherReport?.state ?? null,
        totals: otherReport?.totals ?? null
      };
      if (otherReport?.error) throw Error('THE_OTHER_ACCOUNT_FAILED_' + otherReport.error);
      if (report.isolation.account.state !== null) throw Error('THE_OTHER_ACCOUNT_SAW_THE_MONEY');
      if ((report.isolation.account.totals?.missions ?? 0) !== 0) throw Error('THE_OTHER_ACCOUNT_SAW_A_MISSION');
    }

    // 10 — a host that names an account it does not hold the session for is
    // refused.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: otherAccount.id,
        sessionToken,
        missionId: missions.main,
        name: 'host-mismatched-account'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.accountMismatch = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCOUNT_MISMATCH') {
        throw Error('THE_MISMATCHED_ACCOUNT_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    // 11 — a revoked session reads nothing.
    {
      const second = await identities.openSession(account);
      await identities.revokeSession(second.token);
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken: second.token,
        missionId: missions.main,
        name: 'host-revoked'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.revoked = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCESS_REVOKED') {
        throw Error('THE_REVOKED_SESSION_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'ledger-charges',
          sql: 'delete from ' + LEDGER_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'ledger-missions',
          sql: 'delete from ' + LEDGER_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-charges',
          sql: 'delete from ' + MISSION_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-threads',
          sql: 'delete from ' + MISSION_SCHEMA + '.turns where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-missions',
          sql: 'delete from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'accounts',
          sql: 'delete from ' + IDENTITY_SCHEMA + '.accounts where id=$1 or id=$2',
          parameters: [account?.id ?? '', otherAccount?.id ?? '']
        }
      ],
      verifications: [
        {
          label: 'ledger-charges',
          sql: 'select count(*)::int as count from ' + LEDGER_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'ledger-missions',
          sql: 'select count(*)::int as count from ' + LEDGER_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-charges',
          sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-missions',
          sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'accounts',
          sql: 'select count(*)::int as count from ' + IDENTITY_SCHEMA + '.accounts where id=$1 or id=$2',
          parameters: [account?.id ?? '', otherAccount?.id ?? '']
        }
      ],
      drops: createdSchemas
    });
    report.cleanupDetail = cleanup.detail;
    try { if (client) await client.close(); } catch { /* the drill is over */ }
    try { rmSync(workDirectory, { recursive: true, force: true }); } catch { /* the directory is a scratch space */ }
  }

  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass.
  finalizeDrillReport(report, cleanup);
  return report;
}
