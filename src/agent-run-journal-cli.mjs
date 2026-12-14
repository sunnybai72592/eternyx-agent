import { isAbsolute } from 'node:path';
import { openAgentRunJournal } from './agent-run-journal.mjs';

// Operator tooling for the durable agent run journal.
//
// The agent CLI writes checkpoints through ETERNYX_AGENT_RUN_JOURNAL while a
// run is in flight. This CLI does not run the agent: it lets an operator read
// the journal, inspect one run's resumable state, read and verify the
// hash-chained event log, and clear a run so the next start is a fresh one.
const deny = code => { throw new Error(code); };

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) deny('INVALID_ARGUMENT');
    const key = arg.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_ARGUMENT');
    options[key] = value;
    i++;
  }
  return { command, options };
}

function openJournal(options) {
  if (!options.journal || !isAbsolute(options.journal) || options.journal.includes('\0')) deny('INVALID_RUN_JOURNAL_PATH');
  return openAgentRunJournal(options.journal, {
    mode: 'local-rehearsal',
    scope: {
      actor: process.env.ETERNYX_JOURNAL_SCOPE_ACTOR || 'local-operator',
      tenant: process.env.ETERNYX_JOURNAL_SCOPE_TENANT || 'local'
    }
  });
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const { command, options } = parse(process.argv.slice(2));

  if (command === 'status') {
    const journal = openJournal(options);
    try { print(journal.status()); }
    finally { journal.close(); }
    return;
  }
  if (command === 'list') {
    const journal = openJournal(options);
    try { print({ runs: journal.list() }); }
    finally { journal.close(); }
    return;
  }
  if (command === 'inspect') {
    const journal = openJournal(options);
    try {
      const loaded = journal.load(options.id);
      if (!loaded) deny('RUN_NOT_FOUND');
      print(loaded);
    } finally { journal.close(); }
    return;
  }
  if (command === 'clear') {
    const journal = openJournal(options);
    try { print(journal.clear(options.id)); }
    finally { journal.close(); }
    return;
  }
  if (command === 'events') {
    const journal = openJournal(options);
    try { print(journal.events(options.limit ? Number(options.limit) : undefined)); }
    finally { journal.close(); }
    return;
  }
  if (command === 'verify') {
    const journal = openJournal(options);
    try { print(journal.verify()); }
    finally { journal.close(); }
    return;
  }

  deny('UNKNOWN_COMMAND');
}

main().catch(e => {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
