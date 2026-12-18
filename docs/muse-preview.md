# Muse in the live preview

Status: **the agent is reachable from the product.** The Muse loop is not only
a library and a CLI any more: the live preview at `http://127.0.0.1:4000/`
has an agent surface, and the same loop that runs in `npm run muse` runs behind
the preview's HTTP routes.

## What it does

`src/preview-muse.mjs` exports `openPreviewMuse`. It opens the durable Muse
stores for the preview (one SQLite file for threads, one for memory), turns the
preview's *local* model into a plan author through
`src/muse/model-planner.mjs`, and exposes four operations:

| Operation | What it does |
| --- | --- |
| `goal(scope, objective)` | Opens a thread, plans the goal, runs the steps it can, and stops on the first decision it needs. |
| `approve(scope, threadId, input)` | Grants one pending approval with the exact confirmation, and continues the run. |
| `refuse(scope, threadId, input)` | Refuses one pending approval with the exact confirmation, and ends the run. |
| `list(scope)` / `thread(scope, threadId)` | Reads the threads this account owns. |

The preview exposes them over HTTP:

```
POST /api/muse/goal      { objective }
POST /api/muse/approve   { threadId, approvalId, confirmation }
POST /api/muse/deny      { threadId, approvalId, confirmation }
GET  /api/muse/threads
GET  /api/muse/thread?id=<threadId>
```

Every one of them needs a signed-in account, the same preview header, the same
origin rule and the same body limit as the rest of the workspace.

## The rules

1. **The agent is off until it is asked for.** `openPreviewMuse` only opens a
   thread store when `threadsPath` is named, so an operator who did not pass one
   gets `museEnabled: false` in the session and `MUSE_DISABLED` on every route.
2. **The plan author is the preview's local model.** With no model the agent
   reports `MUSE_PLANNER_DISABLED` instead of answering from anything else.
3. **The confirmation is exact.** `APPROVE <approvalId>` and `DENY
   <approvalId>`, checked against the plan digest by the orchestrator. A
   wrong confirmation is `INVALID_CONFIRMATION` and the thread stays waiting.
4. **A run is only done when the receipts verify.** The evidence the panel
   shows is the receipt list the executor produced, not a claim the model made.
5. **Reaching the end of the plan is not success.** The verdict beside the
   run is decided by the [outcome check](muse-outcome.md): the goal's own
   words, the re-verified receipts and the reply checked against them. The
   turn shows what was achieved, what remains and the next available action.
6. **The model budget still applies.** A goal spends one call from the
   account's hourly budget, and the refusal is the same `MODEL_QUOTA_EXCEEDED`
   the chat surface returns.
7. **The action is shown with the question.** The approval carries the
   destination, the amount and the version taken from the plan's own trusted
   arguments, so the decision is made about the action and not about a
   description of it. The action is also checked against the goal's own words
   before the question is asked and again immediately before dispatch — see
   [the scope of a goal](muse-scope.md).
8. **The controls are offered only while the approval is open.** A thread
   waiting for a decision shows its **Approve**/**Refuse** pair; a thread whose
   approval was granted or refused shows none, because that decision can no
   longer be made. The verdict of the thread — `waiting`, `failed`, `partial`,
   `verified` — is read from the thread itself, so it survives being reopened,
   listed, restarted and exported.

## The plan the model writes

`src/muse/model-planner.mjs` asks the model for the closed plan shape and
normalises the answer:

- a code fence around the JSON is stripped;
- a step that names a tool this agent does not have is **dropped**, not
  repaired into something the model did not ask for;
- a reply is only valid as the last step, so the model's *last* reply is kept
  and moved to the end; a plan that ends in no reply at all gets one that
  points at the verified outputs;
- repeated step ids are renumbered.

The normalised plan is validated against the closed schema *before* it leaves
the planner, and the gateway validates it again. Normalisation is not
authority: it cannot add a capability, widen a tool's input or turn an
approval into something else.

The evidence the panel shows is the *output* of each verified receipt, not
only its hash: the person asked a question and the number that answers it is
the point. The hash is shown beside it so the output can be re-checked.

## Run it

```sh
npm test -- test/muse-model-planner.test.mjs test/preview-muse.test.mjs test/preview-runtime.test.mjs
npm run preview:live
```

## Where it lives in the preview

The agent runs inside the conversation column of the Chats section, not on a
panel of its own. A goal typed in the composer is shown as the person's turn,
and the agent's answer comes back as its own turn with the plan, the evidence
and — when a step needs a decision — an **Approve**/**Refuse** pair inside the
turn that asked. The confirmation is still the typed `APPROVE <approvalId>` or
`DENY <approvalId>` phrase, sent to `/api/muse/approve` and `/api/muse/deny`;
the buttons in the page only send that phrase for the approval shown in them.

## The look it is modelled on

The conversation column is drawn after the assistant it is modelled on:

- it **opens with the agent in it** — the agent's own greeting turn, with its
  portrait on the edge of the bubble, saying what it will do and what it will
  not do. There is no onboarding card, no numbered steps and no example chips;
  the first thing a person sees is the agent and the composer;
- the **agent wears a portrait** (`web/agent-avatar.png`) that overlaps the top
  edge of its bubble, with its name in a pill on that edge;
- the **person's turn is a warm peach bubble** on the right, and the agent's
  reply is a soft grey bubble on the left whose plan and evidence cards are
  white inside it;
- the composer is a white pill with `+` on the left, the placeholder in the
  middle and a **disabled** microphone on the right — it is disabled because
  this preview has no microphone, and a button that cannot do anything is a
  lie;
- the reference's **Call** and **Invite** pills are **not** offered, because
  this preview cannot place a call or invite anyone.

The portrait is a crop of the reference screenshot's own avatar; the served
route is `/agent-avatar.png`. If it fails to load, the page falls back to the
product's shield mark rather than showing a broken image.

Earlier threads live in the drawer behind the `≡ Chats` pill, and **Export**
writes the conversation as it stands to a JSON file in the browser.

## What this does not close

- **The preview agent runs the five local tools only.** No connector is
  registered for the preview, so an integration step ends in `waiting` and says
  so. There is no mail, no calendar and no external write here.
- **The plan author is the local model.** It is the operator's Ollama model on
  loopback, and the preview says so in the session. Nothing about the agent
  works without one.
- **The reply can be the agent's, not the model's.** A small local model often
  writes no reply step at all; the planner then adds one that points at the
  verified outputs, so the answer is the receipt rather than the model's
  wording. A model that writes a reply keeps its own words — as its claim. The
  verdict beside it is decided by the [outcome check](muse-outcome.md), not by
  the reply.
- **The goal is read by fixed rules.** The contract that the outcome check
  judges against is derived from the goal's own words by a closed set of
  rules, so a goal phrased in a way those rules do not recognise is answered
  as a question rather than misjudged as a result.
- **Memory is not a live context yet.** The agent records what it did and
  recalls it, but the recalled episodes are not yet folded into the prompt the
  planner writes.
- **One thread store, no recovery.** The threads and the memories are two local
  SQLite files with no backup and no replication, and deleting an account does
  not delete what the agent remembered about it.
- **The preview is a rehearsal.** The agent surface is the same loop as the
  library, but the preview itself is a sandboxed runtime, not a deployment.
- **No proactive re-engagement in the preview.** The trigger engine exists in
  the library, but nothing schedules it here, so the agent only runs when
  someone asks it to.
