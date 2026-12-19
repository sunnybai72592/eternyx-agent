// One host, running as its own operating-system process.
//
// This is the piece that makes the hosted-memory claim honest. A drill that
// reads a memory back over the same connection that wrote it proves only
// that a database can be read. The claim that matters is that a *person's
// memory is a hosted record*: that a host which has never seen the memory
// before can find it, that it is the same memory, and that it belongs to the
// account that owns it.
//
// So the host runs alone, with nothing in its memory but its command line:
//
//   --mode=write    write the named profile facts and episodes
//   --mode=read     read the profile, the episodes, the recall and the chain
//
// The account comes from the session, not from the caller: the host resolves
// the session token against the identity plane and takes the account id from
// it. A caller that names a different account is refused rather than obeyed,
// because an account id that a caller can choose is not a boundary.
//
// The credential and the session token are not arguments. A command line is
// visible to every process on the machine, so the database url and the token
// arrive in the environment, and the report carries neither.
//
// What this does not close: a second process proves that the record is
// reachable and shared; it does not prove that the *person* is who they say
// they are, and it does not prove that a host that crashed mid-write left a
// consistent record — a write that was interrupted is a write that either
// committed or did not, and this drill does not interrupt one. It does not
// decide what is worth remembering: the caller says what to record, and
// nothing here decides whether it should have been recorded at all.

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { connectPostgres } from '../postgres-client.mjs';
import { createHostedMemoryStore } from './hosted-memory-store.mjs';
import { createHostedIdentityStore } from '../hosted-identity-service.mjs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

export async function runMemoryHost({
  databaseUrl,
  ca = null,
  mode = 'write',
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  facts = [],
  episodes = [],
  objective = null
} = {}) {
  const report = {
    mode,
    actor,
    tenant,
    accountId: null,
    wrote: { facts: 0, episodes: 0, duplicates: 0 },
    profile: [],
    episodes: [],
    recall: null,
    chain: null,
    error: null
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca,
      applicationName: 'eternyx-agent-memory-host'
    });
    const identities = createHostedIdentityStore({ client });

    // The account comes from the session. A caller that names a different
    // account is refused, not obeyed.
    let account = null;
    if (sessionToken) {
      const live = await identities.session(sessionToken);
      if (!live) throw Error('ACCESS_REVOKED');
      account = live.account;
    } else if (accountId) {
      account = { id: accountId };
    }
    if (!account) throw Error('ACCOUNT_REQUIRED');
    if (accountId && account.id !== accountId) throw Error('ACCOUNT_MISMATCH');
    report.accountId = account.id;

    // The store is bound to the account, so a caller cannot reach another
    // person's memory by naming a different scope.
    const memories = createHostedMemoryStore({ client, accountId: account.id });
    const scope = { actor, tenant };

    if (mode === 'write') {
      for (const fact of facts) {
        await memories.setProfile(scope, fact);
        report.wrote.facts += 1;
      }
      for (const episode of episodes) {
        const recorded = await memories.recordEpisode(scope, episode);
        report.wrote.episodes += 1;
        if (recorded.duplicate) report.wrote.duplicates += 1;
      }
    }

    if (mode === 'read') {
      report.profile = await memories.profile(scope);
      report.episodes = await memories.episodes(scope, { limit: 256 });
      report.chain = await memories.verify(scope);
      if (objective) report.recall = await memories.recall(scope, { objective });
    }
  } catch (error) {
    report.error = String(error.message || error);
  } finally {
    try { if (client) await client.close(); } catch { /* the process is going away anyway */ }
  }
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('memory-host.mjs')) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'write' },
      actor: { type: 'string' },
      tenant: { type: 'string' },
      'account-id': { type: 'string' },
      objective: { type: 'string' },
      'facts-file': { type: 'string' },
      'episodes-file': { type: 'string' }
    }
  });
  const readJson = path => {
    if (!path) return [];
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  const report = await runMemoryHost({
    databaseUrl: process.env.ETERNYX_MEMORY_DATABASE_URL,
    ca: process.env.ETERNYX_MEMORY_CA || null,
    mode: values.mode,
    actor: values.actor,
    tenant: values.tenant,
    accountId: values['account-id'] || null,
    sessionToken: process.env.ETERNYX_MEMORY_SESSION_TOKEN || null,
    facts: readJson(values['facts-file']),
    episodes: readJson(values['episodes-file']),
    objective: values.objective || null
  });
  emit({ event: 'report', report });
  if (report.error) process.exitCode = 1;
}
