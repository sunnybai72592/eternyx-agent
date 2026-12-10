// The cross-host lease, hosted.
//
// Phase Z proved the takeover contract against one SQLite file on one
// filesystem: two operating system processes, one shared file, a lease that
// is exclusive, a fence that is monotonic, and a host that was replaced
// cannot renew or release the work it once owned. That proof was real, and it
// was also local: a file lock cannot arbitrate between two machines, because
// each machine has its own filesystem.
//
// This module is the same contract on foreign infrastructure. It holds one
// real connection to a hosted PostgreSQL and calls the reviewed functions in
// the `eternyx_agent_lease` schema:
//
//   acquire, renew, release, expire_due, verify_chain
//
// The rules are not implemented here. They are implemented in the schema, so
// two hosts that both believe they own the queue are told by the database
// that the lease is held, and a host whose lease was taken over is fenced
// out by the database rather than warned by the application.
//
// Tenant isolation is derived, not stored. The lease schema has no tenant
// column, so the tenant's identity is carried in the lease name, which the
// schema itself bounds and validates. A tenant can therefore only ever name
// its own leases, and one tenant's lease is invisible to another because the
// other tenant computes a different name. This is weaker than a tenant
// column with a row level security policy, and it is documented as such.
//
// What this does not close: the lease schema carries no tenant column and no
// row level security policy, so the tenant binding is by name and not by
// policy; the connection role on the hosted project bypasses row level
// security, so the refusals proved here are the refusals of the functions
// and not of a policy; the two hosts in the drill are two connections on one
// machine, so a network partition between them is not exercised; and the
// event log is append-only, so the drill's history is a permanent record of
// the run rather than something it can tidy away.

import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';

export const HOSTED_LEASE_SCHEMA = 'eternyx_agent_lease';

// The failure of a hosted call is the database's own failure, with the
// database's own reason code.
export class HostedLeaseRefusal extends Error {
  constructor(error) {
    super(error && error.message ? error.message : 'HOSTED_REFUSAL');
    this.name = 'HostedLeaseRefusal';
    this.code = error && error.code ? error.code : 'HOSTED_REFUSAL';
    this.detail = error && error.detail ? error.detail : null;
  }
}

const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const HOLDER_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export function validLeaseName(name) {
  return typeof name === 'string' && NAME_PATTERN.test(name);
}

export function validLeaseHolder(holder) {
  return typeof holder === 'string' && HOLDER_PATTERN.test(holder);
}

// The tenant's identity is carried in the lease name.
//
// The name is the only thing the database stores, so the derivation is the
// isolation. The tenant and the work label are both validated against the
// schema's own pattern, so a name that the schema would refuse is refused
// here before it reaches the database.
export function tenantLeaseName({tenant, work}) {
  if (!validLeaseName(tenant) || String(tenant).length > 64) throw Error('INVALID_LEASE_TENANT');
  if (!validLeaseName(work) || String(work).length > 60) throw Error('INVALID_LEASE_WORK');
  const name = String(tenant) + ':' + String(work);
  if (!validLeaseName(name)) throw Error('INVALID_LEASE_NAME');
  return name;
}

// The store, over a connection that is already open. The connection is a
// parameter so that the mapping between the runtime's intent and the
// database's statements can be checked without a database.
export function createHostedLeaseStore({
  client,
  tenant = null,
  database = null,
  projectRef = null,
  endpoint = null,
  transport = {sslmode: 'verify-full', verified: true}
} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  const statements = {count: 0};

  const query = async (text, parameters = []) => {
    statements.count += 1;
    try {
      return await client.query(text, parameters);
    } catch (error) {
      throw new HostedLeaseRefusal(error);
    }
  };

  const store = {
    tenant,
    database,
    projectRef,
    endpoint,
    transport,
    statements,

    // A lease is always named by its tenant. A caller cannot ask for a lease
    // outside its own tenant, because the name is derived, not supplied.
    nameFor(work) {
      if (tenant === null) return work;
      return tenantLeaseName({tenant, work});
    },

    // Acquire the lease. The database decides whether it is free, and the
    // fence it hands back is the fence every later write must present.
    async acquire({work, holder, ttlSeconds = 60}) {
      const name = store.nameFor(work);
      if (!validLeaseHolder(holder)) throw Error('INVALID_LEASE_HOLDER');
      if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 300) throw Error('INVALID_LEASE_TTL');
      const acquired = await query(
        'select eternyx_agent_lease.acquire($1::text,$2::text,$3::int) as lease',
        [name, holder, ttlSeconds]
      );
      const lease = JSON.parse(acquired.rows[0].lease);
      return {
        name: lease.name,
        holder: lease.holder,
        fence: Number(lease.fence),
        state: lease.state,
        expiresAt: lease.expiresAt
      };
    },

    // Renew the lease. Only the current fence holder may renew, and a lease
    // that already ran out cannot be renewed back to life.
    async renew({work, holder, fence, ttlSeconds = 60}) {
      const name = store.nameFor(work);
      if (!validLeaseHolder(holder)) throw Error('INVALID_LEASE_HOLDER');
      if (!Number.isSafeInteger(fence) || fence < 1) throw Error('INVALID_LEASE_FENCE');
      if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 300) throw Error('INVALID_LEASE_TTL');
      const renewed = await query(
        'select eternyx_agent_lease.renew($1::text,$2::text,$3::bigint,$4::int) as expires_at',
        [name, holder, fence, ttlSeconds]
      );
      return renewed.rows[0].expires_at;
    },

    // Release the lease. Only the current fence holder may release, so a host
    // that was already fenced out cannot release the lease of the host that
    // replaced it.
    async release({work, holder, fence}) {
      const name = store.nameFor(work);
      if (!validLeaseHolder(holder)) throw Error('INVALID_LEASE_HOLDER');
      if (!Number.isSafeInteger(fence) || fence < 1) throw Error('INVALID_LEASE_FENCE');
      const released = await query(
        'select eternyx_agent_lease.release($1::text,$2::text,$3::bigint) as lease',
        [name, holder, fence]
      );
      const lease = JSON.parse(released.rows[0].lease);
      return {name: lease.name, holder: lease.holder, fence: Number(lease.fence), state: lease.state};
    },

    // Reap the leases that ran out. Expiry is recorded, never silent.
    async expireDue() {
      const expired = await query('select eternyx_agent_lease.expire_due() as expired');
      return Number(expired.rows[0].expired);
    },

    // Recompute the whole event chain. Verification fails closed at the
    // first broken payload digest, broken link or broken head.
    async verify() {
      const verified = await query('select eternyx_agent_lease.verify_chain() as chain');
      const chain = JSON.parse(verified.rows[0].chain);
      return {
        valid: chain.valid === true,
        brokenAt: chain.brokenAt === null || chain.brokenAt === undefined ? null : Number(chain.brokenAt),
        reason: chain.reason ?? null,
        entries: Number(chain.entries ?? 0)
      };
    },

    // The event log, most recent last.
    async events(limit = 200) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_LEASE_LIMIT');
      const rows = await query(
        'select seq,at,name,kind,holder,fence,detail,entry_hash,prev_hash from eternyx_agent_lease.lease_events order by seq desc limit $1::int',
        [limit]
      );
      return rows.rows.map(row => ({
        seq: Number(row.seq),
        at: row.at,
        name: row.name,
        kind: row.kind,
        holder: row.holder,
        fence: Number(row.fence),
        detail: JSON.parse(row.detail),
        entryHash: row.entry_hash,
        prevHash: row.prev_hash
      })).reverse();
    },

    // The current holder of every lease.
    async holders() {
      const rows = await query('select name,holder,fence,state,acquired_at,expires_at from eternyx_agent_lease.holders order by name');
      return rows.rows.map(row => ({
        name: row.name,
        holder: row.holder,
        fence: Number(row.fence),
        state: row.state,
        acquiredAt: row.acquired_at,
        expiresAt: row.expires_at
      }));
    },

    async close() {
      await client.close();
    }
  };
  return store;
}

export async function openHostedLease({
  databaseUrl,
  target = 'supabase',
  tenant = null,
  applicationName = 'eternyx-agent-lease'
} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({url: databaseUrl, ca: transport.sslrootcert, applicationName});
  return createHostedLeaseStore({
    client,
    tenant,
    database,
    projectRef: identification.projectRef,
    endpoint: redactPostgresUrl(databaseUrl),
    transport: {sslmode: transport.sslmode, verified: transport.encrypted}
  });
}
