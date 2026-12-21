import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';

export const FAILURE_WATCH_STATE_SCHEMA = 'eternyx-failure-watch-state-v1';
export const HOSTED_WATCH_STATE_DB_SCHEMA = 'eternyx_agent_watch';

const label = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const exactScope = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 2 && label(value.actor) && label(value.tenant);
const keyOf = (sloId, cause) => sloId + '|' + cause;

export class WatchStateRefusal extends Error {
  constructor(error) {
    super(error && error.message ? error.message : 'WATCH_STATE_REFUSED');
    this.name = 'WatchStateRefusal';
    this.code = error && error.code ? error.code : 'WATCH_STATE_REFUSED';
    this.detail = error && error.detail ? error.detail : null;
  }
}

function normalize(record) {
  return {
    sloId: record.sloId,
    cause: record.cause,
    state: record.state,
    occurrences: record.occurrences,
    pagesSent: record.pagesSent,
    attempts: record.attempts,
    firstSeenAt: record.firstSeenAt,
    lastPagedAt: record.lastPagedAt ?? null,
    lastAttemptAt: record.lastAttemptAt ?? null,
    nextAttemptAt: record.nextAttemptAt ?? null,
    incidentId: record.incidentId ?? null
  };
}

export function createInMemoryWatchState() {
  const records = new Map();
  return Object.freeze({
    kind: 'in-memory',
    async get({sloId, cause}) {
      const record = records.get(keyOf(sloId, cause));
      return record === undefined ? null : {...record};
    },
    async put(record) {
      const stored = normalize(record);
      records.set(keyOf(stored.sloId, stored.cause), stored);
      return {...stored};
    },
    async remove({sloId, cause}) {
      return records.delete(keyOf(sloId, cause));
    },
    async list() {
      return [...records.values()].map(record => ({...record}));
    },
    async close() {}
  });
}

function fromRow(row) {
  return {
    sloId: row.slo_id,
    cause: row.cause_code,
    state: row.state,
    occurrences: Number(row.occurrences),
    pagesSent: Number(row.pages_sent),
    attempts: Number(row.attempts),
    firstSeenAt: row.first_seen_at === null || row.first_seen_at === undefined ? null : new Date(row.first_seen_at).getTime(),
    lastPagedAt: row.last_paged_at ? new Date(row.last_paged_at).getTime() : null,
    lastAttemptAt: row.last_attempt_at ? new Date(row.last_attempt_at).getTime() : null,
    nextAttemptAt: row.next_attempt_at ? new Date(row.next_attempt_at).getTime() : null,
    incidentId: row.incident_id ?? null
  };
}

export function createHostedWatchState({client, scope, database = null, projectRef = null, endpoint = null, transport = {sslmode: 'verify-full', verified: true}} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  if (!exactScope(scope)) throw Error('INVALID_WATCH_STATE_SCOPE');
  let closed = false;

  const scoped = async callback => {
    if (closed) throw Error('WATCH_STATE_CLOSED');
    try {
      return await client.transaction(async connection => {
        await connection.query("SELECT set_config('app.tenant_id',$1,true)", [scope.tenant]);
        await connection.query("SELECT set_config('app.actor_id',$1,true)", [scope.actor]);
        return callback(connection);
      });
    } catch (error) {
      throw new WatchStateRefusal(error);
    }
  };

  return Object.freeze({
    kind: 'hosted',
    scope: Object.freeze({...scope}),
    database,
    projectRef,
    endpoint,
    transport,
    async get({sloId, cause}) {
      if (!label(sloId) || !label(cause)) throw Error('INVALID_WATCH_STATE_KEY');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_watch.load_state($1,$2,$3,$4) AS state',
        [scope.tenant, scope.actor, sloId, cause]
      ));
      const raw = result.rows[0].state;
      if (raw === null || raw === undefined) return null;
      return fromRow(typeof raw === 'string' ? JSON.parse(raw) : raw);
    },
    async put(record) {
      const stored = normalize(record);
      if (!label(stored.sloId) || !label(stored.cause)) throw Error('INVALID_WATCH_STATE_KEY');
      if (stored.state !== 'firing' && stored.state !== 'paged') throw Error('INVALID_WATCH_STATE_VALUE');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_watch.save_state($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS state',
        [
          scope.tenant,
          scope.actor,
          stored.sloId,
          stored.cause,
          stored.state,
          stored.occurrences,
          stored.pagesSent,
          stored.attempts,
          stored.firstSeenAt,
          stored.lastPagedAt,
          stored.lastAttemptAt,
          stored.nextAttemptAt,
          stored.incidentId
        ]
      ));
      const raw = result.rows[0].state;
      return fromRow(typeof raw === 'string' ? JSON.parse(raw) : raw);
    },
    async remove({sloId, cause}) {
      if (!label(sloId) || !label(cause)) throw Error('INVALID_WATCH_STATE_KEY');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_watch.clear_state($1,$2,$3,$4) AS removed',
        [scope.tenant, scope.actor, sloId, cause]
      ));
      return result.rows[0].removed === true || result.rows[0].removed === 't';
    },
    async list() {
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_watch.list_state($1,$2) AS states',
        [scope.tenant, scope.actor]
      ));
      const raw = result.rows[0].states;
      const rows = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return (rows ?? []).map(fromRow);
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  });
}

export async function openHostedWatchState({databaseUrl, target = 'supabase', scope, applicationName = 'eternyx-agent-failure-watch-state'} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({url: databaseUrl, ca: transport.sslrootcert, applicationName});
  return createHostedWatchState({
    client,
    scope,
    database,
    projectRef: identification.projectRef,
    endpoint: redactPostgresUrl(databaseUrl),
    transport: {sslmode: transport.sslmode, verified: transport.encrypted}
  });
}
