# Policy-bound autonomy for the tool-calling agent

The agent loop executes model-proposed tool calls under one-use sentinel
grants. Historically every call needed a fresh approval, which is safe but
stops the agent from finishing a multi-step objective unattended.

`src/agent-policy.mjs` replaces the per-call human approval with **one
reviewed policy** while keeping the per-call grant. The policy is the
operator's decision; the sentinel still decides that *this* call, with *these*
arguments, runs once and only once.

## The policy

A policy is a small, exact JSON object. Any extra key is refused, so the
reviewed hash always describes exactly what will run.

```json
{
  "policyId": "ops-sum",
  "objective": "Add two lists",
  "authorizedTools": ["math.sum"],
  "maxCalls": 3,
  "maxDurationMs": 60000
}
```

| Bound | Range | What it stops |
| --- | --- | --- |
| `authorizedTools` | 1–32 registered tools | The agent reaching a tool the review did not name. |
| `maxCalls` | 1–64 | An unattended run spending an unbounded number of calls. |
| `maxDurationMs` | 1s–24h | A policy outliving the window it was approved for. |

The tool list must be a subset of the core registry (`math.sum`, `text.stats`,
`math.summary`, `text.find`, `data.columnTotals`). An unknown tool is refused
at installation, not at call time.

## Review once, approve once

The review hash is derived from the normalized policy. The policy is inert
until the exact typed confirmation is supplied:

```
npm run policy:agent -- review --policy /private/policy.json
```

prints the normalized policy, the `reviewHash` and the exact confirmation
string `APPROVE <hash>`. `check` verifies a confirmation without running
anything:

```
npm run policy:agent -- check --policy /private/policy.json --confirmation "APPROVE <hash>"
```

## Run unattended

```sh
ETERNYX_AGENT_POLICY_PATH=/private/policy.json \
ETERNYX_AGENT_POLICY_CONFIRMATION="APPROVE <hash>" \
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=<model> \
npm run agent -- --json 'Add two lists'
```

The policy is bound to the objective: the CLI refuses a policy whose
`objective` does not equal the objective being run
(`AGENT_POLICY_OBJECTIVE_MISMATCH`). Without `ETERNYX_AGENT_POLICY_PATH` the
agent keeps its historical behaviour and creates a fresh authorizer for the
run.

## What is enforced, in order

1. The call is structurally valid and its arguments satisfy the tool's own
   validator. A malformed proposal is denied before any budget is spent.
2. The tool must be named by the policy.
3. The policy must be active, unexpired and inside its call budget.
4. A one-use sentinel grant is issued for exactly this call and consumed
   immediately. The agent loop still rejects a repeated or mismatched grant.
5. Only then does the tool run and its receipt get verified.

A denied call is a normal, recorded outcome. It consumes no budget and the
model is told it was refused; it may continue with another call and may not
retry the same one into a bypass.

## Revocation and expiry

`authorizer.revoke()` closes the policy immediately and every later call is
denied with `AGENT_POLICY_REVOKED`. A clock that rolls back, or a run that
reaches `maxDurationMs`, is denied with `AGENT_POLICY_EXPIRED` rather than
silently extending the window.

## What this does not do

- It does not give the agent a filesystem, a network or credentials. The tool
  surface is still the five deterministic local tools.
- It does not price a call in money. `maxCalls` is the budget; the cost
  ledger still governs spend on the mission path.
- It does not survive the process. A durable, host-level, multi-cycle mandate
  is `src/autonomy-supervisor.mjs` and is documented in
  [continuous autonomy](continuous-autonomy.md).

Run `node --test test/agent-policy.test.mjs`.
