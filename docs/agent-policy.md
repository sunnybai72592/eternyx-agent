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

A policy may also carry a **money** budget. The two cost keys are optional
but must appear together:

```json
{
  "policyId": "ops-sum",
  "objective": "Add two lists",
  "authorizedTools": ["math.sum"],
  "maxCalls": 10,
  "maxDurationMs": 60000,
  "costPerCallMicro": 400,
  "maxCostMicro": 1000
}
```

`costPerCallMicro` is what one authorized call is declared to cost and
`maxCostMicro` is the total the policy may spend, both in integer micro-USD
(1 USD = 1,000,000). A priced policy must carry a ceiling at least as large as
one call, so it can never be approved with a ceiling it would exhaust before
its first call. When the next call would overspend, it is denied with
`AGENT_POLICY_COST_BUDGET_EXHAUSTED` and the policy completes. The cost bound
is part of the reviewed hash.

| Bound | Range | What it stops |
| --- | --- | --- |
| `authorizedTools` | 1–32 registered tools | The agent reaching a tool the review did not name. |
| `maxCalls` | 1–64 | An unattended run spending an unbounded number of calls. |
| `maxDurationMs` | 1s–24h | A policy outliving the window it was approved for. |
| `costPerCallMicro` | 0–1e9 micro-USD | The operator declaring a call's price (0 = free). |
| `maxCostMicro` | 0–1e9 micro-USD | An unattended run spending unbounded money. |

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

## The durable budget

An in-process policy is bounded for one run. Restart the process and the call
counter starts at zero, so the same approval could be spent again. That is a
suggestion, not a budget. `src/agent-policy-store.mjs` writes the budget down:

- the installed policy and its derived review hash,
- the approval, the expiry window (fixed at approval) and the call and grant
  counters,
- a hash-chained, append-only event log that `verify()` recomputes.

Every authorized call increments the counter inside one transaction *after*
its one-use grant is consumed, so a crash anywhere after the grant spends the
budget. A denial spends nothing. Reopening the store continues from the exact
count and window that were written.

```sh
# Install (inert) and print the id + review hash.
npm run policy:agent -- install --store /private/policy.sqlite --policy /private/policy.json

# Approve once with the exact typed confirmation.
npm run policy:agent -- approve --store /private/policy.sqlite \
  --id <id> --review-hash <hash> --confirmation "APPROVE <hash>"

# Inspect, revoke, read the chain and verify it.
npm run policy:agent -- status --store /private/policy.sqlite
npm run policy:agent -- revoke --store /private/policy.sqlite --id <id>
npm run policy:agent -- events --store /private/policy.sqlite
npm run policy:agent -- verify --store /private/policy.sqlite
```

Point a run at the active durable policy instead of the per-call authorizer:

```sh
ETERNYX_AGENT_POLICY_STORE=/private/policy.sqlite \
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=<model> \
npm run agent -- --json 'Add two lists'
```

Only one policy may be active at a time, for the same reason the supervisor
allows one mandate: two budgets running at once each look bounded while the
host carries both. The store is scope-bound: a file written for one
actor/tenant refuses to open for another. `ETERNYX_AGENT_POLICY_PATH` and
`ETERNYX_AGENT_POLICY_STORE` are mutually exclusive.

## Measured in the authoritative ledger

The durable store keeps its own `cost_micro` counter, but a count is not a
ledger. When a priced policy is bound to the real cost ledger, the money
ceiling is opened and **reserved** there at approval, every authorized call is
**charged** there, and the mission is **closed** at completion, expiry or
revocation — settling the spend and releasing the unused reservation. The
store's counter and the ledger therefore agree, and the audited ledger is the
record.

```sh
npm run policy:agent -- install  --store /private/policy.sqlite --cost-ledger /private/cost.sqlite --policy /private/policy.json
npm run policy:agent -- approve  --store /private/policy.sqlite --cost-ledger /private/cost.sqlite --id <id> --review-hash <hash> --confirmation "APPROVE <hash>"
npm run policy:agent -- status   --store /private/policy.sqlite --cost-ledger /private/cost.sqlite
```

or for a run:

```sh
ETERNYX_AGENT_POLICY_STORE=/private/policy.sqlite \
ETERNYX_AGENT_COST_LEDGER=/private/cost.sqlite \
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=<model> \
npm run agent -- --json 'Add two lists'
```

The binding is optional and opt-in through a path, like every other store. An
unpriced policy ignores it. If the ledger refuses at approval, the approval is
reverted and recorded, so a policy is never active with an unbound budget.


## Resuming an unattended run

A bounded run is not yet a resumable one. Kill the process after three of five
tool calls and the budget is spent but the work is lost. `src/agent-run-journal.mjs`
writes the agent loop's conversation down after every completed turn — the
messages the model has seen, the receipts it produced and the call identifiers
already spent — and a restart with the same run id continues from the last
finished turn instead of starting over.

```sh
ETERNYX_AGENT_RUN_JOURNAL=/private/runs.sqlite \
ETERNYX_AGENT_RUN_ID=invoice-2026-06 \
ETERNYX_AGENT_POLICY_STORE=/private/policy.sqlite \
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=<model> \
npm run agent -- --json 'Add two lists'
```

The run id is the operator's to keep across restarts: the same id finds the
same checkpoint, a different id starts a fresh run. A checkpoint bound to a
different objective, or one that already reached a terminal state, is not a
resume. The checkpoint is hash-verified on load, so a torn or tampered row is
refused rather than resumed from, and the journal keeps a hash-chained,
append-only event log that `verify()` recomputes.

Operators inspect a journal without running the agent:

```sh
npm run journal:agent -- status   --journal /private/runs.sqlite
npm run journal:agent -- list     --journal /private/runs.sqlite
npm run journal:agent -- inspect  --journal /private/runs.sqlite --id invoice-2026-06
npm run journal:agent -- verify   --journal /private/runs.sqlite
npm run journal:agent -- clear    --journal /private/runs.sqlite --id invoice-2026-06
```

`clear` drops the resumable checkpoint so the next start with that id is
fresh; the event log keeps the fact that it was cleared.

## One view for an unattended operator

Before walking away, an operator wants one answer: is a budget still open,
what runs can resume, which mandates are active or resumable, and what has been
spent. `src/agent-autonomy-status.mjs` composes the four stores into one
read-only snapshot:

```sh
ETERNYX_AGENT_POLICY_STORE=/private/policy.sqlite \
ETERNYX_AGENT_RUN_JOURNAL=/private/runs.sqlite \
ETERNYX_AGENT_COST_LEDGER=/private/cost.sqlite \
ETERNYX_AUTONOMY_SUPERVISOR_PATH=/private/supervisor.sqlite \
npm run autonomy:agent
```

It reads each store in the operator's own review mode, closes it again, and
never creates or writes one. A source that is not configured, or is on disk
but cannot be read, is reported as `available: false` with the reason attached
rather than as a comfortable zero. The snapshot lifts the facts that matter
most to the top: `budgetOpen` (an active policy still has calls or money left),
`resumableRuns` (journal checkpoints in the `running` state) and
`resumableMandates` (supervisor mandates in the `suspended` state, each carrying
the review hash a resume needs). The `supervisor` section also reports the
active mandate, its per-state counts, and — for a priced mandate — the money
left. A mandate is still resumed only by a typed `RESUME <hash>` with a stated
reason; the snapshot names candidates, it does not resume anything.

The journal is **not** the budget. The call counter lives in the durable policy
store and is spent before a call runs; the journal only records what happened
so a resume does not repeat it. A crash mid-turn re-runs that one turn, which
is safe because the five local tools are deterministic and read-only, and the
durable call ceiling still bounds the total.

## What this does not do

- It does not give the agent a filesystem, a network or credentials. The tool
  surface is still the five deterministic local tools.
- A priced policy bounds money by an operator-declared per-call price. When
  bound to the cost ledger, that spend is reserved, charged and settled in the
  audited ledger; the price itself is still the operator's commitment rather
  than a live provider bill read back per call.
- The durable store survives a process restart on one host. Cross-host
  arbitration, leases and multi-cycle scheduling remain
  `src/autonomy-supervisor.mjs` and `src/mandate-ledger.mjs`, documented in
  [continuous autonomy](continuous-autonomy.md).

Run `node --test test/agent-policy.test.mjs test/agent-policy-store.test.mjs test/agent-run-journal.test.mjs test/agent-autonomy-status.test.mjs`.
