import {randomUUID} from 'node:crypto';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';

export const HOSTED_FAILURE_TRACE_SCHEMA = 'eternyx-failure-trace-hosted-v1';
export const HOSTED_FAILURE_TRACE_DB_SCHEMA = 'eternyx_agent_trace';

const label = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const exactScope = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 2 && label(value.actor) && label(value.tenant);

export class HostedFailureTraceRefusal extends Error {
  constructor(error) {
    super(error && error.message ? error.message : 'HOSTED_FAILURE_TRACE_REFUSED');
    this.name = 'HostedFailureTraceRefusal';
    this.code = error && error.code ? error.code : 'HOSTED_FAILURE_TRACE_REFUSED';
    this.detail = error && error.detail ? error.detail : null;
  }
}

export function createHostedFailureTraceStore({client, scope, database = null, projectRef = null, endpoint = null, transport = {sslmode: 'verify-full', verified: true}} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  if (!exactScope(scope)) throw Error('INVALID_FAILURE_TRACE_SCOPE');
  let closed = false;

  const query = async (text, parameters = []) => {
    if (closed) throw Error('FAILURE_TRACE_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      throw new HostedFailureTraceRefusal(error);
    }
  };

  const scoped = async callback => {
    if (closed) throw Error('FAILURE_TRACE_CLOSED');
    try {
      return await client.transaction(async connection => {
        await connection.query("SELECT set_config('app.tenant_id',$1,true)", [scope.tenant]);
        await connection.query("SELECT set_config('app.actor_id',$1,true)", [scope.actor]);
        return callback(connection);
      });
    } catch (error) {
      if (error instanceof HostedFailureTraceRefusal) throw error;
      throw new HostedFailureTraceRefusal(error);
    }
  };

  const store = {
    scope: Object.freeze({...scope}),
    database,
    projectRef,
    endpoint,
    transport,

    async begin({traceId, name, subsystem, parentId = null}) {
      if (!label(traceId)) throw Error('INVALID_TRACE_ID');
      if (!label(name)) throw Error('INVALID_SPAN_NAME');
      if (!label(subsystem)) throw Error('INVALID_SPAN_SUBSYSTEM');
      if (parentId !== null && !label(parentId)) throw Error('INVALID_SPAN_PARENT');
      const spanId = randomUUID();
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_trace.append_span($1,$2,$3::uuid,$4,$5::uuid,$6,$7) AS span',
        [scope.tenant, scope.actor, spanId, traceId, parentId, name, subsystem]
      ));
      const span = JSON.parse(result.rows[0].span);
      return {spanId: span.spanId, traceId: span.traceId, parentId: span.parentId, name: span.name, subsystem: span.subsystem, at: span.at};
    },

    async end(spanId, {status = 'ok', errorCode = null, detail = null} = {}) {
      if (!label(spanId)) throw Error('INVALID_SPAN_ID');
      if (status !== 'ok' && status !== 'error') throw Error('INVALID_SPAN_STATUS');
      if (status === 'error' && !label(errorCode)) throw Error('INVALID_SPAN_ERROR_CODE');
      if (status === 'ok' && errorCode !== null) throw Error('INVALID_SPAN_ERROR_CODE');
      if (detail !== null && (typeof detail !== 'string' || detail.length > 256)) throw Error('INVALID_SPAN_DETAIL');
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_trace.append_end($1,$2,$3::uuid,$4,$5,$6) AS span_end',
        [scope.tenant, scope.actor, spanId, status, errorCode, detail]
      ));
      const span = JSON.parse(result.rows[0].span_end);
      return {spanId: span.spanId, traceId: span.traceId, name: span.name, subsystem: span.subsystem, at: span.at, endedAt: span.endedAt, status: span.status, errorCode: span.errorCode, detail: span.detail};
    },

    async trace(traceId) {
      if (!label(traceId)) throw Error('INVALID_TRACE_ID');
      return scoped(async connection => {
        const spans = await connection.query(
          'SELECT seq,span_id,parent_id,name,subsystem,at FROM eternyx_agent_trace.spans WHERE tenant_id=$1 AND actor_id=$2 AND trace_id=$3 ORDER BY seq',
          [scope.tenant, scope.actor, traceId]
        );
        if (spans.rows.length === 0) throw Error('TRACE_NOT_FOUND');
        const ends = await connection.query(
          'SELECT e.seq,e.span_id,e.at,e.status,e.error_code,e.detail FROM eternyx_agent_trace.span_ends e JOIN eternyx_agent_trace.spans s ON s.tenant_id=e.tenant_id AND s.actor_id=e.actor_id AND s.span_id=e.span_id WHERE e.tenant_id=$1 AND e.actor_id=$2 AND s.trace_id=$3 ORDER BY e.seq',
          [scope.tenant, scope.actor, traceId]
        );
        const ended = new Map(ends.rows.map(row => [row.span_id, row]));
        const mapped = spans.rows.map(row => {
          const end = ended.get(row.span_id);
          return {
            seq: Number(row.seq),
            spanId: row.span_id,
            parentId: row.parent_id,
            name: row.name,
            subsystem: row.subsystem,
            at: row.at,
            endedAt: end ? end.at : null,
            status: end ? end.status : 'open',
            errorCode: end ? end.error_code : null,
            detail: end ? end.detail : null
          };
        });
        const failed = mapped.find(span => span.status === 'error');
        return {
          traceId,
          spans: mapped,
          rootCause: failed === undefined ? null : {code: failed.errorCode, subsystem: failed.subsystem, spanId: failed.spanId, name: failed.name},
          causeNamed: failed !== undefined,
          openSpans: mapped.filter(span => span.status === 'open').length
        };
      });
    },

    async traces({limit = 100} = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw Error('INVALID_TRACE_LIMIT');
      const result = await scoped(connection => connection.query(
        'SELECT trace_id,count(*)::int AS spans FROM eternyx_agent_trace.spans WHERE tenant_id=$1 AND actor_id=$2 GROUP BY trace_id ORDER BY max(seq) DESC LIMIT $3',
        [scope.tenant, scope.actor, limit]
      ));
      return result.rows.map(row => ({traceId: row.trace_id, spans: Number(row.spans)}));
    },

    async verify() {
      const result = await scoped(connection => connection.query(
        'SELECT eternyx_agent_trace.verify_scope($1,$2) AS chain',
        [scope.tenant, scope.actor]
      ));
      const chain = JSON.parse(result.rows[0].chain);
      return {
        valid: chain.valid === true,
        brokenAt: chain.brokenAt === null || chain.brokenAt === undefined ? null : Number(chain.brokenAt),
        endsBrokenAt: chain.endsBrokenAt === null || chain.endsBrokenAt === undefined ? null : Number(chain.endsBrokenAt),
        entries: Number(chain.entries ?? 0),
        ends: Number(chain.ends ?? 0),
        headHash: chain.headHash
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  };

  return Object.freeze(store);
}

export async function openHostedFailureTrace({databaseUrl, target = 'supabase', scope, applicationName = 'eternyx-agent-failure-trace'} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({url: databaseUrl, ca: transport.sslrootcert, applicationName});
  return createHostedFailureTraceStore({
    client,
    scope,
    database,
    projectRef: identification.projectRef,
    endpoint: redactPostgresUrl(databaseUrl),
    transport: {sslmode: transport.sslmode, verified: transport.encrypted}
  });
}
