import {SLOS} from './observability.mjs';

export const HOSTED_TELEMETRY_SCHEMA = 'eternyx-hosted-telemetry-v1';

const UNCONFIGURED = 'the store is not configured';

export async function measureHostedSystem({client, scope, clock = Date.now} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  if (!scope || typeof scope.tenant !== 'string' || typeof scope.actor !== 'string') throw Error('INVALID_TELEMETRY_SCOPE');
  const measurements = [];

  for (const slo of SLOS) {
    if (slo.id !== 'lease.exclusivity') {
      measurements.push({sloId: slo.id, subsystem: slo.subsystem, state: 'unmeasured', value: null, reason: UNCONFIGURED});
      continue;
    }
    const chain = await client.query('SELECT eternyx_agent_lease.verify_chain() AS chain');
    const parsed = typeof chain.rows[0].chain === 'string' ? JSON.parse(chain.rows[0].chain) : chain.rows[0].chain;
    const holders = await client.query('SELECT count(*)::int AS n FROM eternyx_agent_lease.holders');
    const value = parsed.valid === true ? 1 : 0;
    measurements.push({
      sloId: slo.id,
      subsystem: slo.subsystem,
      state: 'measured',
      value,
      reason: parsed.valid === true ? null : 'LEASE_CHAIN_BROKEN',
      detail: {leases: Number(holders.rows[0].n), chainEntries: Number(parsed.entries ?? 0)}
    });
  }

  return {schema: HOSTED_TELEMETRY_SCHEMA, at: clock(), scope: {actor: scope.actor, tenant: scope.tenant}, measurements};
}
