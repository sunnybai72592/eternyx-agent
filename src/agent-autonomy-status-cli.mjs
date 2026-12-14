import { measureAgentAutonomy } from './agent-autonomy-status.mjs';

// The operator's one-command view of unattended autonomy.
//
// Reads the stores named by ETERNYX_AGENT_POLICY_STORE,
// ETERNYX_AGENT_RUN_JOURNAL, ETERNYX_AGENT_COST_LEDGER and
// ETERNYX_AUTONOMY_SUPERVISOR_PATH and prints one snapshot: whether a budget is
// still open, what runs are resumable, which mandates are active or resumable,
// and what has been spent. Read-only. It never creates or writes a store.
async function main() {
  const command = process.argv[2] ?? 'status';
  if (command !== 'status') {
    console.error(JSON.stringify({ ok: false, error: 'UNKNOWN_COMMAND' }));
    process.exitCode = 2;
    return;
  }
  const scope = {
    actor: process.env.ETERNYX_POLICY_SCOPE_ACTOR || 'local-operator',
    tenant: process.env.ETERNYX_POLICY_SCOPE_TENANT || 'local'
  };
  console.log(JSON.stringify(measureAgentAutonomy({ scope }), null, 2));
}

main().catch(e => {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
