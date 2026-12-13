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
// The conditions that are not met in this repository are not placeholders: they
// are the work that remains, and each names what would close it. Two are
// infrastructure this sandbox cannot exercise (point-in-time recovery and a
// partition between the hosts and the database). One is a real code gap: the
// four core hosted drills connect as the schema owner, so their refusals are
// the functions' and not a policy's, and closing it means running them under a
// non-owner role with a signed-token claim.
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
    evidence: 'the hosted database was restored to a point in time',
    closes: 'a managed point-in-time restore is exercised and verified'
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
