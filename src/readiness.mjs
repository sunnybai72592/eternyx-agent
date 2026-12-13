// The production-readiness verdict, derived from evidence.
//
// The release gate used to return `productionReady: false` as a literal. A
// literal is honest only by accident: it is right when something is missing and
// wrong the moment everything is in place, and it never says what is missing.
// The verdict is now computed from a fixed list of conditions, each bound to a
// flag the gate sets from a real run. `productionReady` is true only when every
// condition is met. When it is false the report names every blocker, so the
// answer to "why not yet" is a list and not a sentence.
//
// A condition is met only when its flag is exactly `true`. A flag that is
// absent, false, or set by a run that did not reach the thing it claims leaves
// the condition unmet, because a skipped gate closes no limitation.
//
// The conditions are not placeholders: each names what would close it, and the
// verdict is a computation over evidence rather than a literal, so it moves as
// the evidence moves. Point-in-time recovery is split in two on purpose. The
// procedure itself — a base backup and archived WAL replayed to a chosen moment
// — is real engine behaviour and is exercised by a drill that starts its own
// PostgreSQL cluster, so that condition is met. What a managed provider's
// restore console does on top of that is a separate claim that needs
// provider-issued credentials this sandbox does not hold, so it stays a named
// blocker rather than being folded into the one that is met.
//
// Whether the hosted conditions are met depends on whether the run reached a
// hosted database. A bare checkout has no connection, so those conditions are
// unmet there; with the connection strings the environment provides they are
// met, and the verdict is computed from the flags either way. Nothing here is
// asserted, so a checkout without credentials cannot claim readiness and a run
// with them cannot hide a condition it did not exercise.
//
// What this does not close: a met condition is a claim that a specific drill
// passed against a real system, not a proof that the whole platform is correct;
// the list is only as complete as the conditions someone thought to add, and a
// missing condition is a silent gap; and the verdict says nothing about
// capacity, latency or cost, which are measured elsewhere and not gated here.

export const READINESS_SCHEMA = 'eternyx-production-readiness-v1';

// Each condition names the flag the gate sets and what would close it. The
// order is the order the report prints.
export const READINESS_CONDITIONS = Object.freeze([
  {
    id: 'hosted-database',
    flag: 'hostedDatabaseVerified',
    evidence: 'the four-drill hosted suite passed against a real hosted PostgreSQL',
    closes: 'a hosted connection was supplied and every drill reached the database'
  },
  {
    id: 'tenant-isolation',
    flag: 'tenantIsolationVerified',
    evidence: 'the tenant policy enforced under a non-bypass role',
    closes: 'the rls drill passed and reported reaching the database'
  },
  {
    id: 'canonical-deployment',
    flag: 'canonicalDeploymentVerified',
    evidence: 'the hosted suite passed against the canonical project',
    closes: 'the canonical suite passed and named the canonical project reference'
  },
  {
    id: 'canonical-authentication',
    flag: 'canonicalAuthenticationVerified',
    evidence: 'a signed token bound tenant isolation on the canonical project',
    closes: 'the canonical authentication acceptance passed with a real sign-in'
  },
  {
    id: 'connection-pool',
    flag: 'connectionPoolVerified',
    evidence: 'the connection pool reused, bounded, evicted and drained against a real database',
    closes: 'the pool drill passed and reported reaching the database'
  },
  {
    id: 'api-role-isolation',
    flag: 'apiRoleIsolationVerified',
    evidence: 'no API role can reach the Agent schemas, and the refusal is proven at runtime',
    closes: 'the api isolation drill passed: anon, authenticated and service_role have no schema usage, ' +
      'table grant or function grant on any Agent schema, and a session switched to authenticated is ' +
      'refused with SQLSTATE 42501'
  },
  {
    id: 'point-in-time-recovery',
    flag: 'pointInTimeRecoveryVerified',
    evidence: 'a base backup and archived WAL were replayed to a chosen moment on a real PostgreSQL',
    closes: 'the point-in-time recovery drill passed: a base backup plus archived WAL was restored to two ' +
      'distinct moments, the earlier target excluded the later row, and both servers promoted out of recovery'
  },
  {
    id: 'managed-point-in-time-restore',
    flag: 'managedPointInTimeRestoreVerified',
    evidence: 'a managed provider restored the hosted database to a point in time',
    closes: 'a provider-issued restore was exercised against the hosted database and its result verified; ' +
      'this needs provider credentials the sandbox does not hold, so the procedure is proved on a real engine ' +
      'and the provider restore stays a named boundary'
  },
  {
    id: 'host-database-partition',
    flag: 'hostDatabasePartitionVerified',
    evidence: 'a partition between the hosts and the database was survived',
    closes: 'the link between a host and the database is cut and the system recovers'
  }
]);

export function deriveReadiness(flags = {}) {
  const conditions = READINESS_CONDITIONS.map(condition => {
    const met = flags[condition.flag] === true;
    return {
      id: condition.id,
      met,
      evidence: condition.evidence,
      reason: met ? null : 'not met: ' + condition.closes
    };
  });
  const blockers = conditions.filter(condition => !condition.met).map(condition => condition.id);
  return {
    schema: READINESS_SCHEMA,
    productionReady: blockers.length === 0,
    met: conditions.filter(condition => condition.met).map(condition => condition.id),
    blockers,
    conditions,
    whatThisDoesNotClose:
      'What this does not close: a met condition is a claim that a specific drill passed against a real ' +
      'system, not a proof that the whole platform is correct; the list is only as complete as the ' +
      'conditions someone thought to add; and the verdict says nothing about capacity, latency or cost.'
  };
}
