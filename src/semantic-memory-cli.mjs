import { openSemanticMemory, project } from './semantic-memory.mjs';

// Operator CLI for semantic memory and trajectory recall.
//
// This surface reads the semantic store and can record a trajectory. It never
// edits a stored record: a record whose body was changed out from under its
// index is reported by `verify`, not silently repaired.
//
//   remember --kind <kind> --title <title> --body <body>
//   recall <query>
//   list
//   verify
//   project <text>
//   trajectory --objective <objective> --outcome <outcome> [--step tool:outcome ...]
//   trajectories <objective>
//
// The path comes from ETERNYX_SEMANTIC_MEMORY_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/semantic-memory-cli.mjs remember --kind <kind> --title <title> --body <body> | recall <query> | list | verify | project <text> | trajectory --objective <objective> --outcome <outcome> [--step tool:outcome ...] | trajectories <objective>';

function open() {
  const path = process.env.ETERNYX_SEMANTIC_MEMORY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('SEMANTIC_PATH_REQUIRED');
  return openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) deny('INVALID_SEMANTIC_COMMAND');
    const key = a.slice(2);
    if (!['kind', 'title', 'body', 'objective', 'outcome', 'step'].includes(key)) deny('INVALID_SEMANTIC_COMMAND');
    if (key === 'step') { out.step = out.step || []; out.step.push(argv[++i]); continue; }
    if (out[key] !== undefined) deny('INVALID_SEMANTIC_COMMAND');
    out[key] = argv[++i];
    if (out[key] === undefined) deny('INVALID_SEMANTIC_COMMAND');
  }
  return out;
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'project') {
    if (argv.length < 2) deny('INVALID_SEMANTIC_COMMAND');
    say(project(argv.slice(1).join(' ')));
    return;
  }
  if (command === 'recall' || command === 'trajectories') {
    if (argv.length < 2) deny('INVALID_SEMANTIC_COMMAND');
    const query = argv.slice(1).join(' ');
    const store = open();
    try {
      say(command === 'recall'
        ? store.recall({ query, limit: 10, minSimilarity: 0 })
        : store.recallTrajectories({ objective: query, limit: 10, minSimilarity: 0 }));
    } finally { store.close(); }
    return;
  }

  const rest = argv.slice(1);
  if (command === 'remember') {
    const f = flags(rest);
    if (!f.kind || !f.title || !f.body || f.step || f.objective || f.outcome) deny('INVALID_SEMANTIC_COMMAND');
    const store = open();
    try { say(store.remember({ kind: f.kind, title: f.title, body: f.body })); } finally { store.close(); }
    return;
  }
  if (command === 'trajectory') {
    const f = flags(rest);
    if (!f.objective || !f.outcome) deny('INVALID_SEMANTIC_COMMAND');
    const steps = (f.step || []).map(s => {
      const i = s.indexOf(':');
      if (i <= 0) deny('INVALID_SEMANTIC_COMMAND');
      return { tool: s.slice(0, i), outcome: s.slice(i + 1) };
    });
    const store = open();
    try { say(store.recordTrajectory({ objective: f.objective, steps, outcome: f.outcome })); } finally { store.close(); }
    return;
  }
  if (command === 'list') {
    if (rest.length) deny('INVALID_SEMANTIC_COMMAND');
    const store = open();
    try { say(store.list()); } finally { store.close(); }
    return;
  }
  if (command === 'verify') {
    if (rest.length) deny('INVALID_SEMANTIC_COMMAND');
    const store = open();
    try { say(store.verify()); } finally { store.close(); }
    return;
  }
  deny('INVALID_SEMANTIC_COMMAND');
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'SEMANTIC_COMMAND_FAILED'); process.exitCode = 1; }
