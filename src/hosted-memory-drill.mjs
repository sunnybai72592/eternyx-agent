// The hosted memory drill: a person's memory is a hosted record.
//
// The local memory (`src/muse/memory.mjs`) is one SQLite file on one machine.
// It works, and it is honest about what it is — but it stops at the edge of
// the machine. A second host finds nothing there, and the agent that is meant
// to remember a person across sessions has to be the same process that wrote
// the memory down.
//
// This drill proves the hosted version, against a real hosted PostgreSQL:
//
//   * it starts Host A as its own operating-system process, and Host A
//     writes a profile and a chain of episodes;
//   * it starts Host B as a **separate, independent process**, with nothing
//     in its memory but the command line, and Host B reads the memory back;
//   * the memory Host B reads is the memory Host A wrote: the same profile
//     facts, the same episodes, and a chain that still verifies;
//   * the recall is deterministic: the same query, twice, from two hosts,
//     gives the same order;
//   * a second tenant sees nothing, and a second *account* in the same
//     tenant sees nothing — a memory belongs to a person, not to a tenant;
//   * a revoked session reads nothing;
//   * the profile ceiling is real: the next fact is refused;
//   * and the drill cleans up only its own rows, verifies that it did, and
//     computes its verdict *after* the cleanup.
//
// The credential and the session token never reach a command line. They go
// into the child's environment, which is not in the process list, and the
// report carries neither.
//
// What this does not close: this drill proves that a person's memory is
// reachable, shared, isolated and checkable across processes and hosts. It
// does not prove that the memory is *correct* — the drill writes what it
// asked to write, and nothing here decides whether the agent should have
// remembered it at all. It does not encrypt the rows at rest, it has no
// retention or purge policy for a person who asked to be forgotten, and it
// does not replicate. The recall it proves is lexical and deterministic, so a
// paraphrase of a past objective may not be found by it; a semantic
// projection is a later slice. It uses the rehearsal database, not the
// canonical project, unless the operator names the canonical one, and the
// release gate still reports `productionReady: false`.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedMemoryStore, MEMORY_SCHEMA } from './muse/hosted-memory-store.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';

const HOST_PATH = join(root, 'src/muse/memory-host.mjs');
const MEMORY_CANDIDATE = 'db/memory-candidate.sql';
const IDENTITY_CANDIDATE = 'db/identity-candidate.sql';
const HOST_TIMEOUT_MS = 60000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
  facts = [],
  episodes = [],
  objective = null,
  workDirectory,
  name
}) {
  const factsFile = join(workDirectory, name + '-facts.json');
  const episodesFile = join(workDirectory, name + '-episodes.json');
  writeFileSync(factsFile, JSON.stringify(facts));
  writeFileSync(episodesFile, JSON.stringify(episodes));

  const args = [
    HOST_PATH,
    '--mode', mode,
    '--actor', actor,
    '--tenant', tenant,
    '--facts-file', factsFile,
    '--episodes-file', episodesFile
  ];
  if (accountId) args.push('--account-id', accountId);
  if (objective) args.push('--objective', objective);

  const env = { ...process.env };
  env.ETERNYX_MEMORY_DATABASE_URL = databaseUrl;
  env.ETERNYX_MEMORY_CA = ca || '';
  env.ETERNYX_MEMORY_SESSION_TOKEN = sessionToken || '';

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

export async function runHostedMemoryDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-memory-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const scope = { actor: 'memory-drill-' + suffix, tenant: 'memory-' + suffix };
  const otherTenant = 'memory-other-' + suffix;
  const email = 'memory-drill-' + suffix + '@eternyx.invalid';
  const password = 'drill password ' + suffix;
  const workDirectory = mkdtempSync(join(tmpdir(), 'eternyx-memory-' + suffix + '-'));

  const facts = [
    { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' },
    { key: 'preferred_language', value: 'English', source: 'user' }
  ];
  const episodes = [
    {
      episodeId: 'episode-' + suffix + '-1',
      threadId: 'thread-' + suffix + '-1',
      objective: 'summarise the quarterly budget',
      outcome: 'the quarterly budget was summarised',
      status: 'done',
      tools: ['text.stats'],
      digest: 'a'.repeat(64)
    },
    {
      episodeId: 'episode-' + suffix + '-2',
      threadId: 'thread-' + suffix + '-2',
      objective: 'rename a holiday photo',
      outcome: 'the photo was renamed',
      status: 'done',
      tools: [],
      digest: 'b'.repeat(64)
    }
  ];

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { memory: false, identity: false },
    wrote: { facts: 0, episodes: 0 },
    readBack: null,
    determinism: {},
    isolation: {},
    limits: {},
    replay: {},
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that a person\'s memory is a hosted record — reachable ' +
      'from a second process, isolated by tenant and by account, chain-checked and deterministically ' +
      'recalled — and nothing more. It does not prove the memory is correct: the drill writes what it was ' +
      'asked to write, and nothing here decides whether the agent should have remembered it at all. It ' +
      'does not encrypt the rows at rest, it has no retention or purge policy for a person who asked to be ' +
      'forgotten, and it does not replicate. The recall it proves is lexical and deterministic, so a ' +
      'paraphrase of a past objective may not be found by it; a semantic projection is a later slice. It ' +
      'uses the rehearsal database and not the canonical project unless the operator names the canonical ' +
      'one, and the release gate still reports `productionReady: false`.'
  };

  let client = null;
  let memories = null;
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
    const memorySchema = await ensureSchema(client, MEMORY_SCHEMA, MEMORY_CANDIDATE);
    const identitySchema = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    report.schema = { memory: memorySchema.applied, identity: identitySchema.applied };
    if (memorySchema.applied) createdSchemas.push(MEMORY_SCHEMA);
    if (identitySchema.applied) createdSchemas.push(IDENTITY_SCHEMA);

    identities = createHostedIdentityStore({ client });

    account = await identities.register({ email, password });
    const session = await identities.openSession(account);
    sessionToken = session.token;
    // A second account in the same tenant. A memory belongs to a person, so
    // this account must not see the first account's memory.
    otherAccount = await identities.register({
      email: 'memory-other-' + suffix + '@eternyx.invalid',
      password
    });

    // The store is bound to the account: the drill's own writes are the
    // account's writes, and the drill cannot reach another account's memory.
    memories = createHostedMemoryStore({ client, accountId: account.id });

    // 1 — Host A writes the memory, as its own process.
    const hostA = runHost({
      mode: 'write',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      facts,
      episodes,
      name: 'host-a'
    });
    const exitA = await hostA.done;
    const reportA = hostA.report();
    report.wrote = reportA?.wrote ?? { facts: 0, episodes: 0 };
    report.hostA = { exitCode: exitA.code, error: reportA?.error ?? null };
    if (reportA?.error) throw Error('THE_FIRST_HOST_FAILED_' + reportA.error);
    if (reportA?.wrote?.facts !== facts.length) throw Error('THE_PROFILE_WAS_NOT_WRITTEN');
    if (reportA?.wrote?.episodes !== episodes.length) throw Error('THE_EPISODES_WERE_NOT_WRITTEN');

    // 2 — Host B is a separate process and reads the memory back.
    const hostB = runHost({
      mode: 'read',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      objective: 'summarise the quarterly budget',
      name: 'host-b'
    });
    const exitB = await hostB.done;
    const reportB = hostB.report();
    report.hostB = { exitCode: exitB.code, error: reportB?.error ?? null };
    if (reportB?.error) throw Error('THE_SECOND_HOST_FAILED_' + reportB.error);
    report.readBack = {
      profile: reportB?.profile ?? [],
      episodes: reportB?.episodes?.length ?? 0,
      chain: reportB?.chain ?? null,
      recallTop: reportB?.recall?.episodes?.[0]?.objective ?? null
    };

    // The profile Host B reads is the profile Host A wrote.
    if (report.readBack.profile.length !== facts.length) throw Error('THE_PROFILE_DID_NOT_COME_BACK');
    const timezone = report.readBack.profile.find(fact => fact.key === 'timezone');
    if (!timezone || timezone.value !== 'Asia/Kolkata') throw Error('THE_PROFILE_FACT_DID_NOT_COME_BACK');
    if (timezone.source !== 'operator') throw Error('THE_PROFILE_SOURCE_DID_NOT_COME_BACK');

    // The episodes Host B reads are the episodes Host A wrote.
    if (report.readBack.episodes !== episodes.length) throw Error('THE_EPISODES_DID_NOT_COME_BACK');
    if (!report.readBack.chain || report.readBack.chain.ok !== true) {
      throw Error('THE_CHAIN_DID_NOT_VERIFY_' + (report.readBack.chain?.reason ?? 'unknown'));
    }
    if (report.readBack.chain.episodes !== episodes.length) throw Error('THE_CHAIN_COUNTED_THE_WRONG_NUMBER');

    // The recall ranks the relevant episode first, from the second host.
    if (report.readBack.recallTop !== episodes[0].objective) throw Error('THE_RECALL_RANKED_THE_WRONG_EPISODE');

    // 3 — the recall is deterministic: the same query from two hosts, twice.
    {
      const again = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        objective: 'summarise the quarterly budget',
        name: 'host-b2'
      });
      await again.done;
      const second = again.report();
      const first = reportB?.recall?.episodes ?? [];
      const other = second?.recall?.episodes ?? [];
      report.determinism = {
        hosts: 2,
        sameOrder: JSON.stringify(first.map(entry => entry.episodeId)) === JSON.stringify(other.map(entry => entry.episodeId)),
        sameScores: JSON.stringify(first.map(entry => entry.score)) === JSON.stringify(other.map(entry => entry.score)),
        top: other[0]?.objective ?? null
      };
      if (!report.determinism.sameOrder) throw Error('THE_RECALL_WAS_NOT_DETERMINISTIC');
      if (!report.determinism.sameScores) throw Error('THE_RECALL_SCORES_WERE_NOT_DETERMINISTIC');
    }

    // 4 — the same write, replayed, is one episode and not two.
    {
      const replay = runHost({
        mode: 'write',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        facts: [],
        episodes: [episodes[0]],
        name: 'host-replay'
      });
      await replay.done;
      const replayReport = replay.report();
      report.replay = {
        error: replayReport?.error ?? null,
        duplicates: replayReport?.wrote?.duplicates ?? 0
      };
      if (replayReport?.error) throw Error('THE_REPLAY_FAILED_' + replayReport.error);
      if (replayReport?.wrote?.duplicates !== 1) throw Error('THE_REPLAY_WAS_NOT_A_DUPLICATE');
      const counted = await client.query(
        'select count(*)::int as count from ' + MEMORY_SCHEMA + '.episodes' +
        ' where actor=$1 and tenant=$2 and account_id=$3',
        [scope.actor, scope.tenant, account.id]
      );
      report.replay.episodes = Number(counted.rows[0].count);
      if (report.replay.episodes !== episodes.length) throw Error('THE_REPLAY_APPENDED_A_SECOND_EPISODE');
    }

    // 5 — another tenant sees nothing.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: otherTenant,
        accountId: account.id,
        sessionToken,
        name: 'host-other-tenant'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.tenant = {
        error: otherReport?.error ?? null,
        profile: otherReport?.profile?.length ?? 0,
        episodes: otherReport?.episodes?.length ?? 0
      };
      if (otherReport?.error) throw Error('THE_OTHER_TENANT_FAILED_' + otherReport.error);
      if (report.isolation.tenant.profile !== 0) throw Error('THE_OTHER_TENANT_SAW_THE_PROFILE');
      if (report.isolation.tenant.episodes !== 0) throw Error('THE_OTHER_TENANT_SAW_THE_EPISODES');
    }

    // 6 — another account in the same tenant sees nothing. The memory belongs
    // to a person, not to a tenant.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: otherAccount.id,
        name: 'host-other-account'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.account = {
        error: otherReport?.error ?? null,
        profile: otherReport?.profile?.length ?? 0,
        episodes: otherReport?.episodes?.length ?? 0
      };
      if (otherReport?.error) throw Error('THE_OTHER_ACCOUNT_FAILED_' + otherReport.error);
      if (report.isolation.account.profile !== 0) throw Error('THE_OTHER_ACCOUNT_SAW_THE_PROFILE');
      if (report.isolation.account.episodes !== 0) throw Error('THE_OTHER_ACCOUNT_SAW_THE_EPISODES');
    }

    // 7 — a host that names an account it does not hold the session for is
    // refused.
    {
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: otherAccount.id,
        sessionToken,
        name: 'host-mismatched-account'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.accountMismatch = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCOUNT_MISMATCH') {
        throw Error('THE_MISMATCHED_ACCOUNT_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    // 8 — a revoked session reads nothing.
    {
      const second = await identities.openSession(account);
      await identities.revokeSession(second.token);
      const other = runHost({
        mode: 'read',
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken: second.token,
        name: 'host-revoked'
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.revoked = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCESS_REVOKED') {
        throw Error('THE_REVOKED_SESSION_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    // 9 — the profile ceiling is real: the profile is filled to its limit and
    // the next fact is refused.
    {
      const bounded = { actor: scope.actor, tenant: scope.tenant };
      let filled = 2;
      let refusal = null;
      for (let i = 0; i < 80 && refusal === null; i++) {
        const key = 'fact' + i;
        const outcome = await memories.setProfile(bounded, { key, value: 'x', source: 'operator' })
          .then(() => null, error => String(error.message || error));
        if (outcome === null) filled += 1;
        else refusal = outcome;
      }
      report.limits = { profileFacts: filled, profile: refusal };
      if (refusal !== 'PROFILE_LIMIT_REACHED') {
        throw Error('THE_PROFILE_LIMIT_WAS_NOT_ENFORCED_GOT_' + (refusal ?? 'none'));
      }
      if (filled !== 64) throw Error('THE_PROFILE_LIMIT_WAS_NOT_SIXTY_FOUR_BUT_' + filled);
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'profiles',
          sql: 'delete from ' + MEMORY_SCHEMA + '.profiles where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'episodes',
          sql: 'delete from ' + MEMORY_SCHEMA + '.episodes where actor=$1 and tenant=$2',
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
          label: 'profiles',
          sql: 'select count(*)::int as count from ' + MEMORY_SCHEMA + '.profiles where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'episodes',
          sql: 'select count(*)::int as count from ' + MEMORY_SCHEMA + '.episodes where actor=$1 and tenant=$2',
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
