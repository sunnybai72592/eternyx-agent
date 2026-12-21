import {randomUUID} from 'node:crypto';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';
import {SLOS, sloById} from './observability.mjs';

export const HOSTED_OBSERVABILITY_SCHEMA = 'eternyx-observability-hosted-v1';
export const HOSTED_OBSERVABILITY_DB_SCHEMA = 'eternyx_agent_observability';

const label = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const exactScope = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 2 && label(value.actor) && label(value.tenant);
const titleText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value);
const SEVERITIES = Object.freeze(['sev1', 'sev2', 'sev3', 'sev4']);

export class HostedObservabilityRefusal extends Error {
  constructor(error) {
    super(error && error.message ? error.message : 'HOSTED_OBSERVABILITY_REFUSED');
    this.name = 'HostedObservabilityRefusal';
    this.code = error && error.code ? error.code : 'HOSTED_OBSERVABILITY_REFUSED';
    this.detail = error && error.detail ? error.detail : null;
  }
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export function createHostedObservabilityStore({client, scope, clock = Date.now, database = null, projectRef = null, endpoint = null, transport = {sslmode: 'verify-full', verified: true}} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  if (!exactScope(scope)) throw Error('INVALID_OBSERVABILITY_SCOPE');
  if (typeof clock !== 'function') throw Error('INVALID_OBSERVABILITY_CLOCK');
  let closed = false;

  const scoped = async callback => {
    if (closed) throw Error('OBSERVABILITY_CLOSED');
    try {
      return await client.transaction(async connection => {
        await connection.query("SELECT set_config('app.tenant_id',$1,true)", [scope.tenant]);
        await connection.query("SELECT set_config('app.actor_id',$1,true)", [scope.actor]);
        return callback(connection);
      });
    } catch (error) {
      throw new HostedObservabilityRefusal(error);
    }
  };

  const query = async (text, parameters = []) => {
    if (closed) throw Error('OBSERVABILITY_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      throw new HostedObservabilityRefusal(error);
    }
  };

  const now = () => {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) throw Error('INVALID_CLOCK');
    return at;
  };

  const store = {
    client,
    scope: Object.freeze({...scope}),
    database,
    projectRef,
    endpoint,
    transport,

    async record(sloId, value, {detail = null} = {}) {
      const slo = sloById(sloId);
      if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('INVALID_MEASUREMENT_VALUE');
      const ok = slo.comparator === 'at-least' ? value >= slo.target : value <= slo.target;
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.record_measurement($1,$2,$3,$4::double precision,$5::boolean,$6::jsonb) AS measurement',
        [scope.tenant, scope.actor, slo.id, value, ok, JSON.stringify(detail ?? {})]
      ));
      const measurement = parseJson(result.rows[0].measurement);
      return {seq: Number(measurement.seq), at: measurement.at, sloId: measurement.sloId, value: measurement.value, ok: measurement.ok, target: slo.target, comparator: slo.comparator};
    },

    async measurements(sloId, {windowMs, limit = 1000, includeDetail = false} = {}) {
      const slo = sloById(sloId);
      const win = windowMs ?? slo.windowMs;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw Error('INVALID_MEASUREMENT_LIMIT');
      const result = await scoped(connection => connection.query(
        'SELECT seq,at,slo_id,value,ok' + (includeDetail ? ',detail' : '') + ' FROM eternyx_agent_observability.measurements WHERE tenant_id=$1 AND actor_id=$2 AND slo_id=$3 AND at >= to_timestamp($4::double precision/1000.0) ORDER BY at DESC LIMIT $5::int',
        [scope.tenant, scope.actor, slo.id, now() - win, limit]
      ));
      return result.rows.map(row => ({...row, ok: row.ok === true || row.ok === 't'}));
    },

    objectives() {
      return SLOS;
    },

    async budget(sloId, {windowMs} = {}) {
      const slo = sloById(sloId);
      const win = windowMs ?? slo.windowMs;
      const measurements = await store.measurements(slo.id, {windowMs: win});
      const total = measurements.length;
      const failed = measurements.filter(measurement => measurement.ok === false).length;
      const allowedFailureRate = slo.comparator === 'at-least' ? 1 - slo.target : 0;
      const observedFailureRate = total === 0 ? 0 : failed / total;
      const remainingBudget = allowedFailureRate === 0
        ? (total === 0 ? 1 : 1 - observedFailureRate)
        : Math.max(0, Math.min(1, (allowedFailureRate - observedFailureRate) / allowedFailureRate));
      const burnRate = allowedFailureRate === 0 ? (failed === 0 ? 0 : Infinity) : observedFailureRate / allowedFailureRate;
      const latest = total === 0 ? null : measurements[0];
      const ageMs = latest === null ? null : now() - new Date(latest.at).getTime();
      const stale = latest !== null && ageMs > win;
      const met = total > 0 && failed === 0 && !stale && (slo.comparator === 'at-least' ? measurements.every(measurement => measurement.ok) : true);
      return {
        sloId: slo.id,
        subsystem: slo.subsystem,
        target: slo.target,
        comparator: slo.comparator,
        windowMs: win,
        samples: total,
        failed,
        observedFailureRate,
        allowedFailureRate,
        remainingBudget,
        burnRate,
        latestAt: latest === null ? null : latest.at,
        ageMs,
        stale,
        state: total === 0 ? (stale ? 'stale' : 'unmeasured') : (failed === 0 ? 'within-objective' : 'breached'),
        met
      };
    },

    async alerts({windowMs, burnRateThreshold = 1} = {}) {
      if (!Number.isFinite(burnRateThreshold) || burnRateThreshold <= 0) throw Error('INVALID_BURN_RATE_THRESHOLD');
      const found = [];
      for (const slo of SLOS) {
        const state = await store.budget(slo.id, windowMs ? {windowMs} : {});
        if (state.state === 'unmeasured') continue;
        if (state.state === 'breached' || state.burnRate >= burnRateThreshold) {
          found.push({
            sloId: slo.id,
            subsystem: slo.subsystem,
            severity: state.state === 'breached' ? 'critical' : 'warning',
            reason: state.state === 'breached' ? 'OBJECTIVE_BREACHED' : 'BUDGET_BURNING_TOO_FAST',
            samples: state.samples,
            failed: state.failed,
            burnRate: state.burnRate,
            remainingBudget: state.remainingBudget,
            target: state.target,
            comparator: state.comparator
          });
        }
      }
      return found;
    },

    async declare({title, severity, sloId, actor = scope.actor}) {
      if (!titleText(title)) throw Error('INVALID_INCIDENT_TITLE');
      if (!SEVERITIES.includes(severity)) throw Error('INVALID_INCIDENT_SEVERITY');
      if (!label(actor)) throw Error('INVALID_INCIDENT_ACTOR');
      const slo = sloById(sloId);
      const id = randomUUID();
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.declare_incident($1,$2,$3::uuid,$4,$5,$6) AS incident',
        [scope.tenant, scope.actor, id, title, severity, slo.id]
      ));
      const incident = parseJson(result.rows[0].incident);
      return {id: incident.id, title: incident.title, severity: incident.severity, sloId: incident.sloId, state: incident.state, declaredAt: incident.declaredAt};
    },

    async acknowledge(id, {actor = scope.actor} = {}) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      if (!label(actor)) throw Error('INVALID_INCIDENT_ACTOR');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.acknowledge_incident($1,$2,$3::uuid,$4) AS incident',
        [scope.tenant, scope.actor, id, actor]
      ));
      const incident = parseJson(result.rows[0].incident);
      return {id: incident.id, state: incident.state, acknowledgedAt: incident.acknowledgedAt};
    },

    async note(id, detail, {actor = scope.actor} = {}) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      if (!label(actor)) throw Error('INVALID_INCIDENT_ACTOR');
      if (typeof detail !== 'string' || detail.length === 0 || detail.length > 1024) throw Error('INVALID_INCIDENT_NOTE');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.note_incident($1,$2,$3::uuid,$4,$5) AS event',
        [scope.tenant, scope.actor, id, actor, detail]
      ));
      const event = parseJson(result.rows[0].event);
      const current = await store.incident(id);
      return {id, state: current.state, note: event};
    },

    async mitigate(id, {actor = scope.actor} = {}) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      if (!label(actor)) throw Error('INVALID_INCIDENT_ACTOR');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.mitigate_incident($1,$2,$3::uuid,$4) AS incident',
        [scope.tenant, scope.actor, id, actor]
      ));
      const incident = parseJson(result.rows[0].incident);
      return {id: incident.id, state: incident.state, mitigatedAt: incident.mitigatedAt};
    },

    async resolve(id, {actor = scope.actor, measurementSeq = null} = {}) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      if (!label(actor)) throw Error('INVALID_INCIDENT_ACTOR');
      const current = await store.incident(id);
      const slo = sloById(current.slo_id);
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.resolve_incident($1,$2,$3::uuid,$4,$5::bigint,$6::bigint) AS incident',
        [scope.tenant, scope.actor, id, actor, measurementSeq, slo.windowMs]
      ));
      const incident = parseJson(result.rows[0].incident);
      return {id: incident.id, state: incident.state, resolvedAt: incident.resolvedAt, measurementSeq: Number(incident.measurementSeq)};
    },

    async incident(id) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      const result = await scoped(connection => connection.query(
        'SELECT * FROM eternyx_agent_observability.incidents WHERE id=$1::uuid AND tenant_id=$2 AND actor_id=$3',
        [id, scope.tenant, scope.actor]
      ));
      if (result.rows.length === 0) throw Error('INCIDENT_NOT_FOUND');
      return result.rows[0];
    },

    async incidents({state = null, limit = 100} = {}) {
      if (state !== null && !['declared', 'acknowledged', 'mitigated', 'resolved'].includes(state)) throw Error('INVALID_INCIDENT_STATE');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_INCIDENT_LIMIT');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.list_incidents($1,$2,$3,$4::int) AS incidents',
        [scope.tenant, scope.actor, state, limit]
      ));
      return parseJson(result.rows[0].incidents) ?? [];
    },

    async timeline(id, {limit = 500} = {}) {
      if (!label(id)) throw Error('INVALID_INCIDENT_ID');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw Error('INVALID_INCIDENT_LIMIT');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.incident_timeline($1,$2,$3::uuid,$4::int) AS timeline',
        [scope.tenant, scope.actor, id, limit]
      ));
      const rows = parseJson(result.rows[0].timeline) ?? [];
      return rows.map(row => ({...row, detail: typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail}));
    },

    async verify() {
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_observability.verify_chain($1,$2) AS chain',
        [scope.tenant, scope.actor]
      ));
      const chain = parseJson(result.rows[0].chain);
      return {
        valid: chain.valid === true,
        brokenAt: chain.brokenAt === null || chain.brokenAt === undefined ? null : Number(chain.brokenAt),
        reason: chain.reason ?? null,
        entries: Number(chain.entries ?? 0)
      };
    },

    async report({windowMs, burnRateThreshold = 1} = {}) {
      const alerts = await store.alerts({windowMs, burnRateThreshold});
      const incidents = await store.incidents({});
      const chain = await store.verify();
      return {schema: HOSTED_OBSERVABILITY_SCHEMA, objectives: SLOS, alerts, incidents, chain};
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  };

  return Object.freeze(store);
}

export async function openHostedObservability({databaseUrl, target = 'supabase', scope, applicationName = 'eternyx-agent-observability', clock = Date.now} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({url: databaseUrl, ca: transport.sslrootcert, applicationName});
  return createHostedObservabilityStore({
    client,
    scope,
    clock,
    database,
    projectRef: identification.projectRef,
    endpoint: redactPostgresUrl(databaseUrl),
    transport: {sslmode: transport.sslmode, verified: transport.encrypted}
  });
}
