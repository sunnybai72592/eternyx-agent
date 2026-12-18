# Live preview runtime

The preview is the product running for real, in a sandbox. It is not a mock and
not a static page: it serves the same runtime code the local operator
workspace uses, with a real account store, a real local model, real reviewed
missions and real receipts.

## What it is

`src/preview-runtime.mjs` starts an HTTP server that exposes one closed route
set:

- `GET /` — the preview interface (`web/preview.html`, `web/preview.js`).
- `GET /api/session` — the rehearsal mode, the signed-in account, the model
  name, the tool list and the banner.
- `POST /api/account/register`, `/api/account/sign-in`, `/api/account/sign-out`,
  `/api/account/profile`.
- `POST /api/chat` — a real answer from the local Ollama model.
- `POST /api/plan` — a real proposal from the local model, screened by the
  guard before selected memory reaches it.
- `POST /api/review`, `/api/execute`, `/api/cancel` — the reviewed mission
  path, with the same approval phrase, the same five-minute review expiry and
  the same verified receipts as the local workspace.
- `POST /api/memory/*` — notes scoped to the signed-in account.
- `GET /api/missions` — the account's durable mission history: every mission it
  executed, newest first, with the objective, status, verified-task count and
  exact cost.

`src/preview-runtime-cli.mjs` is the entry point. `npm run dev` and
`npm run preview:live` both start it on port 4000 and bind `0.0.0.0`, so the
sandbox preview host can reach it. `npm run preview:serve` still serves the
static edge preview.

## Accounts

The preview asks an identity service for its identity and does not know which
one it got. There are two, and they speak one interface:

- `src/local-identity-service.mjs` — the rehearsal store. One SQLite file
  (`src/preview-accounts.mjs`) for the accounts, and the sessions in the
  memory of the process that opened it. It is what a sandbox needs: a store
  it can wipe without a network.
- `src/hosted-identity-service.mjs` — the hosted store. Accounts, sessions and
  password resets in a real hosted PostgreSQL, with the session token stored
  as its digest. This is the one the release gate proves. See
  [identity](identity.md).

Passwords are hashed in one place, `src/password-hashing.mjs`: `scrypt`
(N=16384, r=8, p=1) with a 16-byte salt and a 64-byte digest, verified with a
constant-time comparison, and never stored or echoed. The email address is the
account key, the display name and the theme and accent are the profile, and
the store refuses a duplicate email, a weak password and a full store.

Sessions expire after eight hours. The session token is returned to the page
and sent in the `X-Eternyx-Preview-Session` header, with an `HttpOnly` cookie
as a fallback, because a preview can be framed cross-origin and a strict
cookie would not travel with the request in that context.

The account routes are `register`, `sign-in`, `sign-out`,
`sign-out-everywhere`, `delete`, `profile`, `password-reset` and
`password-reset/confirm`. A reset request never says whether an account
exists, and the reset token goes to a delivery channel rather than back to the
caller.

## The account lifecycle

An account is not a dead end. The profile panel carries the three operations
that matter once there is an account at all:

- **Sign out everywhere** ends every session the account owns, including the
  ones on other devices.
- **Delete account** asks for the password, removes the account, clears the
  notes in that account's scope and ends every session it owned.
- **The model budget** is per account: a fixed number of model calls per
  hour, after which the request is refused with `MODEL_QUOTA_EXCEEDED` and
  said so in the response. The budget belongs to the account, so one caller
  cannot spend everybody else's share of the local model, and a refusal is
  named rather than answered with silence. The same window is reported as
  `modelQuota` on `/api/session` for a signed-in account and in every chat and
  plan response, and the preview shows the calls remaining before the budget
  runs out, so the number the UI shows and the number the server enforces are
  one count.

## Refusals

The runtime refuses rather than half-answering:

- Every write needs the `X-Eternyx-Preview: 1` header and, if the browser
  sends an `Origin`, an origin whose host matches the request's `Host` or the
  proxy's `X-Forwarded-Host`. A cross-site write is `CROSS_ORIGIN_DENIED`.
  The host, not the scheme, is what decides same-site: the preview runs
  behind a TLS-terminating proxy, so the browser's `https://` origin never
  string-equals the internal `http://` request URL, and comparing the full
  origin refused every sign-up and sign-in from the public preview.
- The workspace needs a signed-in account. An anonymous chat, plan or
  execution is `SIGN_IN_REQUIRED`.
- The route set is closed. There is no route for a shell, a file, a
  credential, an environment variable, a webhook, a payment or a network
  fetch, and an unknown route is refused before the session check.
- The tool set is the five deterministic local computations, and a proposal
  naming any other tool is refused before it can be reviewed.
- The body is size-bounded, structurally bounded and exactly shaped per
  route.
- A write without the preview header, a write from another origin, a chat or
  a plan without a signed-in account, a proposal naming a denied tool, an
  execution without the exact approval phrase, a delete with the wrong
  password and a model call beyond the account's budget are each refused with
  their own name.

## When the model cannot answer

A local model is not a reliable JSON machine, and the runtime fails closed when
it is not: nothing is executed and nothing is approved. What the caller is told
distinguishes the failure modes rather than hiding them behind one opaque code.
A model that did not answer in time is `MODEL_TIMEOUT` (504); a model server
that returned an unusable or truncated answer is `MODEL_UNAVAILABLE` (502); a
model that answered with something that was not a safe plan is
`MODEL_OUTPUT_UNUSABLE` (502), with the specific reason; and a plan already in
flight is `PREVIEW_BUSY` (409). Each carries a plain statement that nothing was
executed. The message changes what the operator is told, never what the system
does: the plan is still refused, the pending review is still empty, and an
execution still cannot proceed without a review that a refused plan never
produced. The router sits between the planner and the adapter and reports a
single `ROUTED_MODEL_FAILED` rather than the adapter's own code, so through the
router the finer distinction is `MODEL_UNAVAILABLE` and not a claim about which
part failed.

## Durable mission history

The preview used to execute a mission and then forget it: the receipts were
shown once and the next page load had nothing. That is a chat toy, not an
operating system. `src/preview-mission-history.mjs` keeps one row per executed
mission, scoped to the account that ran it, in a local SQLite file, so an
account can see what it has actually done across sessions and restarts.

A row is written only after the runtime returned receipts, so a mission that
never ran leaves no row. A mission is stored as `completed` only when every
receipt verified; otherwise it is stored as `failed` with the count that did
verify, never rounded up to success. The cost is stored in integer micro-USD,
the same unit the cost ledger uses, so a stored amount is exact and never a
float that drifted. The store refuses an entry that claims more verified tasks
than it ran, and it keeps only the most recent rows per account so a busy
account cannot grow the file without bound. Deleting an account clears its
history along with its notes.

The panel reads it through `GET /api/missions` and refreshes after an execution
and on sign-in, so the record on screen is the record on disk.

The ledger renders each mission as a collapsed disclosure: the objective, when
it ran and its status are visible at a glance, and opening it shows the exact
stored task graph — the same graph a replay would review again. Collapsed rows
stay collapsed because a closed `details` hides everything but its summary; the
stylesheet states that explicitly, since setting a display on the children would
otherwise beat the browser's own rule and leak the task list open. A row
recorded before the task graph was stored is shown with a note saying it cannot
be replayed rather than a button that would fail.

### Replaying a past mission

A stored row keeps the mission's task graph alongside the receipts, in
`tasks_json`. Schema v2 added that column; a database written by v1 is migrated
in place with `ALTER TABLE ... ADD COLUMN`, so old rows survive and simply carry
`[]`. A v1 row is still listed, but it is not replayable because its task graph
was never recorded — the store does not invent one.

`POST /api/missions/replay` takes a body of exactly `{missionId}` and looks the
row up within the caller's account scope. An unknown id is `404
MISSION_NOT_FOUND`; a row with no stored task graph is `409
MISSION_NOT_REPLAYABLE`. Otherwise the runtime rebuilds the review from the
stored objective and tasks and returns `{...review, executed: false,
replayed: true}`. A replay is a fresh plan review, not a re-run: it never
executes on its own, and the caller still has to approve it like any other
mission. The task graph is re-validated on the way back in, so a tampered row
fails closed rather than replaying something that was never planned.

### The agent in the preview

The preview also carries the Muse agent: a goal goes in, and the agent plans
it, runs the local tools it has, and asks before anything else. The routes are
`POST /api/muse/goal`, `POST /api/muse/approve`, `POST /api/muse/deny`,
`GET /api/muse/threads` and `GET /api/muse/thread?id=<threadId>`, and they
need a signed-in account like the rest of the workspace.

The agent is off unless the runtime is given somewhere to keep its threads
(`museThreadsPath`) and somewhere to keep what it remembers
(`museMemoryPath`), and it needs the local model to plan with. With no thread
store the session reports `museEnabled: false` and the routes answer
`MUSE_DISABLED`; with no model they answer `MUSE_PLANNER_DISABLED`. Neither is
silently answered from somewhere else.

The confirmation is the same typed one the library uses — `APPROVE <approvalId>`
or `DENY <approvalId>` — and it is checked against the plan digest by the
orchestrator, so the preview cannot grant an approval the loop would not
accept. See [the preview agent document](muse-preview.md).

Every agent route answers with two separate things: the lifecycle `state`
(where the loop stopped) and the `verdict` (what was really achieved —
`answered`, `verified`, `partial`, `waiting`, `blocked` or `failed`). The
verdict is decided by the [outcome check](muse-outcome.md) from the goal's own
words and the re-verified receipts, so a reply that claims a result nobody
computed cannot be presented as a success. The thread routes carry the same
verdict, the gaps and the next action, so a reopened thread says the same
thing the run said.

### Starting from zero

The first panel on the page is a short "Start here" guide: describe an outcome,
review the plan, approve and run. It sits above the forms and offers a few
example objectives that fill the planner for someone who does not yet know what
to type. The examples are fixed strings the visitor can edit — nothing is sent
until they press plan, and the guide makes no claim about what a model can do.

## The conversation surface

The preview is laid out as a conversation first, the way an assistant is
supposed to feel. A narrow rail on the left carries four sections — Chats,
Missions, Memory and Profile — and only one is on screen at a time, so a
person reads one thing at a time.

- **Chats** is the conversation. The agent's turns are on the left with its
  portrait above them, the person's turns are on the right in the warm tone, and
  the plan and the evidence of each run are inline cards inside the turn they
  belong to rather than a panel somewhere else. The conversation **opens with
  the agent in it**: its own greeting turn, with its portrait on the edge of
  the bubble, saying what it will do and what it will not do. There is no
  onboarding card, no numbered steps and no example chips, so the first thing a
  person sees is the agent and the composer, and the composer stays at the
  bottom of the window the whole time.
- **The composer** is a pill at the bottom. It carries an **Agent** mode, which
  gives the agent a goal and shows the plan, the evidence and the approval
  buttons, and an **Ask** mode, which asks the local model a question and shows
  only its words. Nothing else in the composer sends anything.
- **The thread drawer**, behind the `≡ Chats` pill, lists the agent's own
  threads read back from the server. Opening one shows it again; it does not
  run anything.
- **The attach menu** offers the two things this preview really has: a saved
  note of the account's own, and an example goal. An attached note waits on
  the composer as a document card, can be taken off again before the message
  is sent, and is drawn inside the person's turn once it travels. The note's
  text is sent to the model with the goal, so the agent is never asked about
  a document it was not given, and a message and its note that together run
  past the two thousand characters this preview reads are refused rather than
  quietly shortened.
- **Missions** holds the reviewed mission path — the manual mission, the plan
  and its exact manifest, the approval, the receipts and the durable ledger of
  every mission the account has executed.
- **Export** writes the conversation as it stands to a JSON file in the
  browser. Nothing leaves the browser.

Some controls a similar product shows are deliberately absent. There is no
**Call** and no **Invite** here: this preview has no calls and no invitations,
so a button that opened nothing would be a lie. The microphone is present but
disabled, and says so on hover, because there is no microphone in this
preview. The agent's portrait is `web/agent-avatar.png`, served as
`/agent-avatar.png`; if the image cannot be loaded the page falls back to the
product's shield mark rather than showing a broken image. The whole surface is
served from `web/preview.html`, `web/preview.css`
and `web/preview.js`; the runtime reads them once at startup, so a change to
them needs a restart of the preview server before it appears.

The page marks itself ready once its handlers are attached
(`document.documentElement.dataset.previewReady`). A browser that drives the
preview waits for that marker instead of clicking a button that would do
nothing yet, and a page that never sets it is a page that failed to load
rather than a page that is still busy.

## The window owns the layout

The page is a viewport-height column: the header, the banner and the footer
take their natural height, and the workspace takes the rest of the window.
The conversation scrolls **inside** the workspace, and the composer is a fixed
part of that column, so it sits at the bottom of the window at every size
instead of sliding below the fold on a short screen.

The same rule applies to the shared local web layer: a sticky header that
floats over the page hides whatever the browser scrolls to the top, so a
control that was scrolled into view can end up under the header and stop being
clickable. The shell owns the scrolling there too, and the content never
scrolls underneath the header. Form controls additionally reserve room above
themselves, so focusing one never has to fight the bar.

Both rules are measured, not assumed: the browser leg asserts that the
composer is within eighty pixels of the bottom of the window, and the
operations leg clicks a control that had to be scrolled to.

## The logo

The product wears its own mark. The orbital emblem from the product's logo
sits in the header next to the wordmark, the full lockup — emblem and
wordmark — is on the profile page, and the emblem on its dark plate is the
page's icon.

| Asset | Where it is used |
| --- | --- |
| `web/eternyx-mark.png` | the emblem in the header |
| `web/eternyx-logo.png` | the full lockup on the profile page |
| `web/eternyx-icon.png` | the page icon, and the emblem on a dark plate |

The emblem and the lockup are cropped from the logo file the product
supplied. The emblem is transparent, so it sits on the header's own
background in either theme rather than on a plate of its own.

## The service

The runtime is a service, not only a script. `npm run preview:live` starts it
the same way it always did, and it now answers the two questions an operator
asks of a running process.

| Route | Answers |
| --- | --- |
| `GET /api/health` | liveness — the process is serving, how long it has been up, which stores are open, whether the planner is on |
| `GET /api/ready` | readiness — the agent's thread store is open, so the service can do the job it was started for; otherwise `503` with the reason |

Every reply carries `X-Request-Id`, and every request is recorded once as one
JSON object per line: the request id, the method, the path, the status and the
duration. The record carries no body, no account and no key.

Two environment variables are the operator's entry point:
`ETERNYX_PREVIEW_HOST` says which interface to bind and `ETERNYX_PREVIEW_LOG=0`
turns the log off. `SIGINT` and `SIGTERM` close the model routers and the
stores before the process leaves.

The wider deployment gates are tracked in
[Making ETERNYX production ready](deployment-readiness.md).

## What this does not close

This is a preview rehearsal, not a production deployment. The account store is
one local SQLite file on one machine, with no email confirmation, no password
reset, no recovery channel and no hosted identity provider exercised, and a
lost file is a lost account. Sessions live in the memory of one process and
are gone when it stops. The model is a local Ollama model on IPv4 loopback, so
the hosted inference path is still unexercised and this says nothing about a
hosted model. No external channel was contacted, so no delivery, retry or
expiry path was exercised either. There is no operator console, no audit
sink, no rotation or revocation of identities, and no multi-tenant isolation
beyond the per-account scope labels in the local store. The mission history is
one local SQLite file with no independent trust anchor, so a writer with
filesystem access can rewrite it; it is per account and not a distributed or
cross-device record; and it is a record of what this preview did, not a proof
that a hosted deployment would do the same. The attachment in the composer is
a note of the account's own memory read back from the local store — there is
no upload, no file read from the disk and no document format parsed here. The
model that reads it is still the local one, and nothing here proves
production readiness; the release gate still reports `productionReady: false`.
