import { runHostedLeaseDrill } from './hosted-lease-runtime-drill.mjs';
import { runHostedSupervisedDrill } from './hosted-supervised-drill.mjs';
import { runHostedBackupDrill } from './hosted-backup.mjs';
import { runHostedBusinessAcceptance } from './hosted-business-acceptance.mjs';
import { runHostedTenantIsolationDrill } from './hosted-tenant-isolation-drill.mjs';
import { identifyTarget, redactEndpoint } from './hosted-connection.mjs';

// The hosted suite.
//
// Each hosted drill was written on its own: the cross-host lease, the
// supervised runtime, the backup and restore, and the business acceptance.
// Each one was proved against a hosted database, and each one was run by hand
// from its own operator entry point. That meant the release gate could only
// say `hostedVerified: false`, because nothing in the gate ever reached a
// hosted database.
//
// This module runs all four against one connection and reports them together,
// so the release gate can measure them and so the evidence is one record
// rather than four terminal scrollbacks.
//
// The rules:
//
//   * it runs only when a connection is supplied; with no connection it
//     returns a skipped report and never a passed one, because a gate that
//     did not run closes no limitation;
//   * it runs them one at a time, because each one provisions and cleans up
//     its own rows in the same schema and a parallel run would contend;
//   * it reports the target it addressed and the project reference it found,
//     so a rehearsal stand-in cannot be read as the canonical project;
//   * a single failing drill fails the suite, and the failure keeps the
//     drill's own reason.
//
// What this does not close: the managed rehearsal database is a real hosted
// PostgreSQL and it is not the canonical project, so this proves the contract
// on foreign infrastructure and not on the deployment the system is meant to
// ship on. The connection is the schema owner, so the row level security
// policies are bypassed and the refusals proved here are the refusals of the
// functions and not of a policy. There is still no authenticated end user, no
// connection pool, no point-in-time recovery and no network partition between
// the hosts and the database.
export const HOSTED_SUITE_SCHEMA = 'eternyx-hosted-suite-v1';

// The drills, in the order they run.
export const HOSTED_SUITE_DRILLS = Object.freeze([
  'lease',
  'supervised',
  'business',
  'backup',
  'rls'
]);

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function runHostedSuite({ databaseUrl, target = 'rehearsal' } = {}) {
  if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    return {
      schema: HOSTED_SUITE_SCHEMA,
      state: 'skipped',
      reason: 'NO_HOSTED_CONNECTION',
      target: null,
      endpoint: null,
      projectRef: null,
      drills: {},
      hostedVerified: false,
      whatThisDoesNotClose: 'What this does not close: no hosted connection was supplied, so no hosted drill ran. A skipped gate closes no limitation and upholds no capability.'
    };
  }

  const identification = identifyTarget(databaseUrl);
  const report = {
    schema: HOSTED_SUITE_SCHEMA,
    state: 'running',
    reason: null,
    target,
    endpoint: redactEndpoint(databaseUrl),
    projectRef: identification.projectRef,
    canonical: target === 'supabase',
    drills: {},
    hostedVerified: false,
    whatThisDoesNotClose: target === 'supabase'
      ? 'What this does not close: this is the canonical project, so the contract is proved on the deployment the system ships on; but the lease, supervised, business and backup drills connect as the schema owner, so for those the refusals are the functions\' and not a policy\'s, and the rls drill sets its tenant claim as an operator claim. Deriving the claim from a signed token is proved by the canonical authentication acceptance and not by this suite. There is no connection pool at the application layer, no point-in-time recovery and no network partition between the hosts and the database.'
      : 'What this does not close: this is a real hosted PostgreSQL, and on the rehearsal target it is not the canonical project, so the contract is proved on foreign infrastructure and not on the deployment the system ships on. The lease, supervised, business and backup drills connect as the schema owner, so for those the refusals are the functions\' and not a policy\'s; the rls drill switches to a non-bypass role and proves the tenant policy enforces, but the tenant claim it sets is an operator claim and not one derived from a signed token. There is no authenticated end user, no connection pool, no point-in-time recovery and no network partition between the hosts and the database.'
  };

  const run = async (name, fn) => {
    const started = Date.now();
    try {
      const result = await fn();
      const state = result.status === 'passed' || result.state === 'passed' ? 'passed' : 'failed';
      // Some drills report verification at the top level and some inside
      // their evidence; both are the same claim, so both are read.
      const verified = result.hostedVerified === true || result.evidence?.hostedVerified === true;
      report.drills[name] = {
        state,
        durationMs: Date.now() - started,
        hostedVerified: verified,
        reason: state === 'passed' ? null : (result.reasons?.[0] ?? 'DRILL_FAILED'),
        observed: {
          cleanup: result.cleanup ?? null,
          externalActions: result.externalActions ?? null
        }
      };
      return state === 'passed';
    } catch (error) {
      report.drills[name] = { state: 'failed', durationMs: Date.now() - started, hostedVerified: false, reason: failure(error) };
      return false;
    }
  };

  let allPassed = true;
  allPassed = await run('lease', () => runHostedLeaseDrill({ databaseUrl, target })) && allPassed;
  allPassed = await run('supervised', () => runHostedSupervisedDrill({ databaseUrl, target })) && allPassed;
  allPassed = await run('business', () => runHostedBusinessAcceptance({ databaseUrl, target })) && allPassed;
  allPassed = await run('backup', () => runHostedBackupDrill({ databaseUrl, target })) && allPassed;
  allPassed = await run('rls', () => runHostedTenantIsolationDrill({ databaseUrl, target })) && allPassed;

  // A drill that reached the database and passed is what `hostedVerified`
  // means here. A drill that failed does not make it true, and the suite
  // does not claim a verification it did not get.
  const everyDrillReachedTheDatabase = HOSTED_SUITE_DRILLS.every(name => report.drills[name]?.state === 'passed' && report.drills[name]?.hostedVerified === true);
  report.hostedVerified = allPassed && everyDrillReachedTheDatabase;
  report.state = allPassed ? 'passed' : 'failed';
  report.reason = allPassed ? null : (Object.entries(report.drills).find(([, d]) => d.state === 'failed')?.[0] ?? 'DRILL_FAILED');
  return report;
}
