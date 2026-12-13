// A managed provider's own restore, exercised against the real provider.
//
// The point-in-time recovery drill proves the procedure on a PostgreSQL cluster
// it starts itself. It cannot prove that a provider's restore console puts the
// managed database back to a chosen moment, because that is a provider action:
// it needs a provider token and a project whose branches may be created. This
// drill performs that action and verifies the result, so the readiness
// condition `managed-point-in-time-restore` can be closed by evidence instead
// of being assumed.
//
// The drill is deliberately narrow. It writes a marker row to the database it
// was given, records the database's own clock as the restore target, writes a
// second row strictly after the target, then asks the provider to create a
// branch from that target. It connects to the restored branch and reads the
// probe table back:
//
//   * the marker row must be present, which proves the restore carries data
//     written before the target;
//   * the later row must be absent, which proves the provider honoured the
//     target and did not simply copy the current state;
//   * the source branch must still hold both rows, which proves the restore
//     did not mutate the thing it was taken from.
//
// Only when all three hold, and the restored branch was reached over a real
// connection, is `hostedVerified` true. Every failure is a `failed` report with
// the reason kept, never a pass. With no token, no project or no connection the
// drill is `skipped`, because a drill that did not run closes no limitation.
//
// The provider is addressed through an injected `request` function, so the
// whole flow is testable offline against a fixture and the live path is the
// same code. The SQL goes through `psql` with the credential in the
// environment and never in an argument, the same way every other hosted drill
// reaches a database.
//
// What this does not close: it proves one provider's restore of one branch on
// one project, so it says nothing about a second provider or a second region;
// it verifies the rows it wrote and not the whole database, so a partial
// restore elsewhere would not be seen; it does not measure how long the restore
// took or what it cost; and it does not prove that a restore requested during an
// incident would succeed, only that one requested now did.

import {execFileSync} from 'node:child_process';
import {findPsql, hostedConnection} from './hosted-connection.mjs';

export const MANAGED_RESTORE_SCHEMA = 'eternyx-managed-restore-v1';
export const DEFAULT_API_BASE = 'https://console.neon.tech/api/v2';
export const PROBE_TABLE = 'eternyx_restore_probe';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const failure = error => (error instanceof Error ? error.message : String(error));

// The live provider client. The token goes in the Authorization header and
// nowhere else, and a non-2xx response is a refusal with the status kept and
// the body discarded, so an error page is never echoed back as a reason.
export function providerRequest({apiKey, baseUrl = DEFAULT_API_BASE, timeoutMs = 30000}) {
  return async ({method = 'GET', path, body = null}) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        authorization: 'Bearer ' + apiKey,
        accept: 'application/json',
        ...(body === null ? {} : {'content-type': 'application/json'})
      },
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    if (!response.ok) throw Error('PROVIDER_HTTP_' + response.status);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw Error('PROVIDER_RESPONSE_NOT_JSON');
    }
  };
}

// A `psql` runner keyed by connection URL. The URL is split into PG* variables
// for the child process so the credential never reaches an argument, and TLS is
// required unless the caller says otherwise.
export function makeSqlRunner(psql = findPsql()) {
  return (url, statement) => {
    const {env} = hostedConnection(url);
    const out = execFileSync(psql, ['-X', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', statement], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, ...env, PGSSLMODE: process.env.PGSSLMODE || 'require', PGCONNECT_TIMEOUT: '20'}
    });
    return out.trim();
  };
}

function skipped(report, reason) {
  report.status = 'skipped';
  report.reasons.push(reason);
  return report;
}

// Read the probe table through a connection and return the ids it holds.
const readProbe = 'SELECT COALESCE(string_agg(id::text, \',\' ORDER BY id), \'\') FROM ' + PROBE_TABLE;

export async function runManagedRestoreDrill({
  apiKey = process.env.NEON_API_KEY || null,
  projectId = process.env.NEON_PROJECT_ID || null,
  databaseUrl = process.env.DATABASE_URL || null,
  request = null,
  sql = null,
  settleMs = 2500,
  waitMs = 90000,
  now = () => Date.now()
} = {}) {
  const report = {
    schema: MANAGED_RESTORE_SCHEMA,
    provider: 'neon',
    project: projectId || null,
    status: 'failed',
    restoreIssued: false,
    restoredBranchReached: false,
    targetAt: null,
    restoredBranch: null,
    restoredRows: null,
    checks: {
      restoreIssued: false,
      restoredBranchReached: false,
      markerPresent: false,
      laterRowExcluded: false,
      sourceUntouched: false,
      branchCleanedUp: false,
      probeTableDropped: false
    },
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: it proves one provider\'s restore of one branch on one project, so it says ' +
      'nothing about a second provider or a second region; it verifies the rows it wrote and not the whole ' +
      'database, so a partial restore elsewhere would not be seen; it does not measure how long the restore ' +
      'took or what it cost; and it does not prove that a restore requested during an incident would succeed, ' +
      'only that one requested now did.'
  };

  if (!apiKey) return skipped(report, 'NO_PROVIDER_TOKEN');
  if (!projectId) return skipped(report, 'NO_PROVIDER_PROJECT');
  if (!databaseUrl) return skipped(report, 'NO_HOSTED_CONNECTION');

  const call = request || providerRequest({apiKey});
  const query = sql || makeSqlRunner();
  const projectPath = '/projects/' + encodeURIComponent(projectId);
  let branchId = null;
  let probeReady = false;

  try {
    // The branch the probe rows live on. It is named by the provider and not
    // assumed, so the parent of the restore is the branch that was written.
    const listed = await call({path: projectPath + '/branches'});
    report.externalActions = true;
    const branches = Array.isArray(listed?.branches) ? listed.branches : [];
    const parent = branches.find(branch => branch?.default === true)
      || branches.find(branch => branch?.primary === true)
      || branches[0];
    if (!parent || typeof parent.id !== 'string') throw Error('PROVIDER_BRANCH_LIST_EMPTY');

    query(databaseUrl, 'CREATE TABLE IF NOT EXISTS ' + PROBE_TABLE + ' (id integer PRIMARY KEY, label text NOT NULL)');
    probeReady = true;
    query(databaseUrl, 'DELETE FROM ' + PROBE_TABLE);
    query(databaseUrl, 'INSERT INTO ' + PROBE_TABLE + " VALUES (1, 'before-target')");

    // The database's own clock, not this process's, so the target is the
    // moment the marker row is committed and not the moment the call returns.
    report.targetAt = query(
      databaseUrl,
      "SELECT to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') || 'Z'"
    );
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/.test(report.targetAt)) {
      throw Error('INVALID_RESTORE_TARGET');
    }

    // A row strictly after the target. It must not survive the restore.
    await sleep(settleMs);
    query(databaseUrl, 'INSERT INTO ' + PROBE_TABLE + " VALUES (2, 'after-target')");

    // Ask the provider to create a branch from the chosen moment. That is the
    // managed restore: a new database seeded from the parent's state at the
    // target, not a copy of the parent as it is now.
    report.restoredBranch = 'eternyx-restore-drill-' + Math.floor(now());
    const created = await call({
      method: 'POST',
      path: projectPath + '/branches',
      body: {
        branch: {
          name: report.restoredBranch,
          parent_id: parent.id,
          parent_timestamp: report.targetAt
        }
      }
    });
    branchId = created?.branch?.id ?? null;
    report.restoreIssued = typeof branchId === 'string' && branchId.length > 0;
    report.checks.restoreIssued = report.restoreIssued;
    if (!report.restoreIssued) throw Error('PROVIDER_DID_NOT_RETURN_A_BRANCH');

    // The connection to the restored branch. Some responses carry it, and when
    // they do not it is requested for the branch that was just created.
    let restoredUrl = created?.connection_uris?.[0]?.uri ?? null;
    if (!restoredUrl) {
      const database = hostedConnection(databaseUrl).database;
      const role = created?.roles?.[0]?.name ?? hostedConnection(databaseUrl).env.PGUSER;
      const endpoint = created?.endpoints?.[0]?.id;
      const queryString = '/connection_uri?branch_id=' + encodeURIComponent(branchId)
        + '&database_name=' + encodeURIComponent(database)
        + '&role_name=' + encodeURIComponent(role)
        + (endpoint ? '&endpoint_id=' + encodeURIComponent(endpoint) : '');
      const answer = await call({path: projectPath + queryString});
      restoredUrl = answer?.uri ?? null;
    }
    if (typeof restoredUrl !== 'string' || restoredUrl.length === 0) {
      throw Error('RESTORED_CONNECTION_URI_MISSING');
    }

    // A restored branch needs a moment to accept connections, so the read is
    // retried to a deadline rather than treated as a failed restore on the
    // first refusal.
    let rows = null;
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        rows = query(restoredUrl, readProbe);
        break;
      } catch (error) {
        if (Date.now() > deadline) {
          report.reasons.push('RESTORED_BRANCH_UNREACHABLE:' + failure(error));
          break;
        }
        await sleep(1500);
      }
    }

    if (rows !== null) {
      report.restoredBranchReached = true;
      report.checks.restoredBranchReached = true;
      report.restoredRows = rows === '' ? [] : rows.split(',');
      report.checks.markerPresent = report.restoredRows.includes('1');
      report.checks.laterRowExcluded = !report.restoredRows.includes('2');
    }

    // The source must be unchanged: a restore that mutated its parent would be
    // a copy, not a restore.
    const sourceRows = query(databaseUrl, readProbe);
    const source = sourceRows === '' ? [] : sourceRows.split(',');
    report.checks.sourceUntouched = source.includes('1') && source.includes('2');
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    if (branchId) {
      try {
        await call({method: 'DELETE', path: projectPath + '/branches/' + encodeURIComponent(branchId)});
        report.checks.branchCleanedUp = true;
      } catch (error) {
        report.reasons.push('CLEANUP_BRANCH_FAILED:' + failure(error));
      }
    }
    // The probe table is only dropped when it was created, so a run that
    // failed before touching the database leaves it alone.
    if (probeReady) {
      try {
        query(databaseUrl, 'DROP TABLE IF EXISTS ' + PROBE_TABLE);
        report.checks.probeTableDropped = true;
      } catch (error) {
        report.reasons.push('CLEANUP_TABLE_FAILED:' + failure(error));
      }
    }
  }

  const verified = report.checks.restoreIssued
    && report.checks.restoredBranchReached
    && report.checks.markerPresent
    && report.checks.laterRowExcluded
    && report.checks.sourceUntouched;
  // A drill that left a paid branch running has not finished its job, so a
  // failed cleanup is not a pass even when the restore itself was correct.
  const cleaned = report.checks.branchCleanedUp && report.checks.probeTableDropped;
  report.hostedVerified = verified && cleaned;
  report.status = report.hostedVerified ? 'passed' : 'failed';
  if (!verified) report.reasons.push('MANAGED_RESTORE_CHECKS_FAILED');
  if (verified && !cleaned) report.reasons.push('MANAGED_RESTORE_NOT_CLEANED_UP');
  return report;
}
