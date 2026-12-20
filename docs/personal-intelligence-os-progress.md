# Personal Intelligence OS — progress checkpoint

One checkpoint for the seven-phase roadmap. It is deliberately kept separate
from the two other plans in this repository:

- **The seven phases below** — the product roadmap (Phase 1 … Phase 7), taken
  from the ETERNYX master implementation prompt.
- **Deployment gates P1–P7** (`docs/deployment-readiness.md`) — production
  readiness of the service itself. P1, P2 and P3 are closed; P4–P7 are open.
- **The AC–AH engineering plan** — the earlier slice-by-slice build record.

A phase may use a closed deployment gate as evidence. A closed phase does not
close a deployment gate, and a closed deployment gate does not advance a
phase.

---

## The seven phases

| # | Phase | State | One-line acceptance |
| --- | --- | --- | --- |
| 1 | Verify the user's requested outcome | **done** | all nine regression cases have correct persisted outcomes; no run reports a completion it cannot prove |
| 2 | One identity and recoverable missions | not started | one mission ID across sessions, hosts, approvals, costs, retries, receipts and audit; one ecosystem identity |
| 3 | Proactive work with real connectors | not started | two pilots run on the same goal, permissions, cost, evidence and outcome path |
| 4 | Personal memory, learned skills and devices | not started | an approved relevant fact changes the plan; a taught skill is versioned, previewed and activated by the user |
| 5 | Connected decisions and simulations | not started | a changed deadline invalidates obsolete approvals; a sandbox compares plans without acting |
| 6 | Personal representation and specialist collaboration | not started | a transparent, user-editable decision profile; delegation kept only where it adds measurable value |
| 7 | Portable intelligence, reviewed skills and physical interfaces | not started | a clean transfer; a revoked skill cannot run; a reverted regression; a camera session that stops on request |

---

## Phase 1 | Verify the user's requested outcome

### Acceptance criteria

1. **Failing tests first.** The nine regression cases and their variants are
   written down as tests before any behaviour changes. Each case is written so
   that an implementation which simply believes the reply fails it.
2. **One authoritative outcome check.** A single check decides the outcome,
   from the user's own words, against re-verified receipts. The planner may
   propose a plan; it cannot set the criteria, grant permission or certify
   its own success.
3. **Nine cases correct, with persisted outcomes.** 01 verified with the
   receipt; 02 the verified 37 shown and the 99 flagged, never presented as
   the answer; 03 blocked with the missing capability named and nothing
   saved; 04 partial (37 verified, draft unsaved); 05 the input mismatch
   rejected, including the coincidental `15 + 22 = 37`; 06 an approval alone
   proves no deletion, with the wrong-confirmation, denial and replay
   protections kept; 07 evidence from a stale version, another goal or another
   account rejected without leaking anything, valid retained checkpoints
   accepted only when still bound to the same requirement and inputs; 08 a
   changed recipient, target, amount or version cannot ride an old approval;
   09 an ordinary question answered as `answered` with no fabricated receipts.
4. **The UI and the API agree.** The verdict, the gaps and the next action
   are shown in the preview and returned by the routes; Ask and Agent modes
   both keep working and the layout stays usable on mobile.
5. **A false success is a failing release check.** A release leg fails if a
   run reports a completion it cannot prove.
6. **Everything else still passes.** The focused run, the full suite and the
   release gate are green apart from failures that predate this work, which
   are recorded separately.

### Evidence so far

- **Baseline reproduced.** Before the change, a run of `math.sum` over
  `10 + 20` ended `done` with the model's own "The total is 37." and a valid
  receipt for the wrong inputs; a plan that merely answered "Draft saved."
  also ended `done`; an approval followed by "Deleted." ended `done` with no
  deletion receipt. The `done` in the orchestrator meant only "the plan
  reached a `respond` step", and the contract's `done` field was written to
  the thread and never enforced.
- **Implemented.** `src/muse/outcome.mjs` (new): `deriveContract` reads the
  goal's own words into a reviewed contract; `assessOutcome` re-verifies the
  receipts, recomputes the expected value independently, checks the reply
  against the evidence and returns one structured outcome.
  `src/muse/orchestrator.mjs` binds the contract at intake, records the
  plan digest with every receipt, and reports a verdict beside the lifecycle
  status on the initial run, the approval resume and the refusal.
  `src/preview-muse.mjs`, `src/preview-runtime.mjs` and `web/preview.js`
  carry and render the verdict, the gaps and the next action.
- **Tests.** `test/muse-outcome.test.mjs` (new, 20 tests) covers all nine
  cases and their variants. `test/preview-muse.test.mjs` — the false-success
  expectation ("an approval the agent was given does not prove the effect
  happened") is now a negative control, with a separate positive control
  (an ordinary question answered, and a registered capability whose receipt
  confirms its destination).
- **Release leg.** `a-muse-run-never-reports-a-completion-it-cannot-prove` in
  `src/release-acceptance.mjs`.
- **Documentation.** `docs/muse-outcome.md`.

### Verification results

- **Focused run.** `node --test test/preview-muse.test.mjs test/muse-model-planner.test.mjs
  test/preview-runtime.test.mjs test/muse-outcome.test.mjs
  test/muse-orchestrator.test.mjs` → **94/94 pass**.
- **Full suite.** `npm test` → **2908 tests / 2884 pass / 8 fail / 16 skipped**.
  The 8 failures are the pre-existing browser-confinement set (tests
  1136–1142 and 1145) that predates this work; the baseline before the change
  was 2887 / 2863 / 8 / 16. No new failure was introduced.
- **Release gate.** `npm run accept:release-local` → **114 checks / 103 passed /
  11 skipped**, `productionReady: false` (correct — the hosted checks are not
  closed). The new leg
  `a-muse-run-never-reports-a-completion-it-cannot-prove` passed. The
  governed-browser leg is environmentally unavailable in this sandbox and was
  recorded as `skipped` with reason `ENVIRONMENTAL_BROWSER_FAILURE` using the
  established temporary patch, which was **restored** afterwards;
  `git diff src/release-acceptance.mjs` now contains only the new leg.
- **Live HTTP journey** over the real preview runtime with a scripted planner:
  `POST /api/muse/goal` produced `verified`, `partial`, `blocked`, `waiting`
  and `answered` as designed; a wrong confirmation was refused with 403
  `INVALID_CONFIRMATION`; `POST /api/muse/approve` returned `done` but
  `verdict: blocked` (an approval proves no deletion); `POST /api/muse/deny`
  returned `failed` / `APPROVAL_DENIED`; another account saw 0 threads and got
  404 on a peek; **`GET /api/muse/threads` after closing and reopening the
  store returned the identical verdict list** (`answered, blocked, blocked,
  partial, verified`), the denied thread carrying `verdict: null` (unproven,
  never success).
- **Real browser** (headless Chromium over the DevTools protocol, driven
  against the live preview at a 390×844 phone viewport): the page loaded, the
  account was created and signed in, `Add 12 and 25` produced an agent turn
  with an **Outcome** card reading *Verified*, the evidence row
  (`math.sum · verified {"sum":37}`), and the agent's own claim shown
  separately; `Delete the record` produced a **Waiting** outcome card naming
  the outstanding item (*the record is deleted — no capability named
  record.delete is registered*) with both Approve and Deny controls present;
  the thread drawer listed the two threads with their verdicts (*waiting*,
  *Verified*); **horizontal overflow was 0** at the phone width.
- **What could not run.** The governed-browser leg of the release gate
  (environmental, recorded separately above). The journey and browser scripts
  are scratch scripts under `/tmp` and are deliberately not committed.

### Open risks

- The contract is a deterministic reading of the goal's own words. A goal
  phrased in a way the rules do not recognise yields no requirement and is
  answered as a question. This is stated in the subsystem page, not hidden.
- An effect is proved only when its receipt confirms a destination. A
  connector that returns no read-back cannot be verified and stays unproved.
- The preview registers no connector, so any effect the goal names is
  `blocked` there and says so. That is the honest state, not a defect.

### Phase 1 follow-up — the four verification gaps

Phase 1 was reopened for four gaps, all of which are now closed on the branch
`feat/muse-scope-verification`.

1. **An action outside the goal could reach the handler.** An approval
   answers *may this happen?*, not *is this what the goal asked for?* A goal
   that said "Send 500 dollars to alice" could be planned as "send 500
   dollars to bob", and the mismatch was only detected after the effect. The
   scope is now read from the goal's own words before the approval is offered
   and re-checked immediately before dispatch, so a substitution fails with
   the handler never called. See `docs/muse-scope.md`.
2. **A write receipt proved only that the handler ran.** A receipt that
   named a version proved nothing. A write is now proved by a destination
   and a revision, and — when the capability declares which argument carries
   the content — by the digest of the content read back from the
   destination.
3. **The preview showed an approval that had already been used.** The
   approval is now offered only while it is open, and the approval card in
   the conversation shows the action (destination, amount, version) rather
   than a description of it.
4. **The release gate had no leg for the gate.** The leg
   `a-muse-action-outside-the-goal-never-reaches-the-handler` is in
   `src/release-acceptance.mjs` and asserts the handler-call count.

Three browser legs that were failing in CI were fixed in the same branch,
each tracked separately and none of them by weakening an assertion:

- **Keyboard focus.** `web/style.css` had a rule that removed the outline
  from every focused text input with a higher specificity than the global
  focus-visible rule, so a focused control had no visible ring. The rule is
  now split so the ring is drawn for keyboard focus and only suppressed for
  pointer focus.
- **The header covering the confirmation checkbox.** The sticky top bar
  overlaid the document scroller, so anything the browser scrolled into view
  landed under the header and the click was intercepted by the header. The
  shell now owns the scrolling at every width, so the content never passes
  under the bar.
- **The composer below the fold.** At a short viewport the page scrolled and
  the composer dock fell below the window. The preview shell is now a
  viewport-height column with the conversation scrolling inside it, so the
  composer is pinned to the bottom of the window.

The browser binary was also resolved by name in two runtimes, which worked on
one machine and refused on every other. It is now resolved from the places a
Linux host installs the same Chromium, and a host with no browser is a
refusal rather than a download. See `docs/browser-binary.md`.

#### Verification results for the follow-up

- **Focused run.** `node --test test/muse-scope.test.mjs test/muse-outcome.test.mjs
  test/preview-muse.test.mjs   test/muse-orchestrator.test.mjs
  test/browser-binary.test.mjs` → **89/89 pass**.
- **Full suite.** `npm test` (with `ETERNYX_BROWSER_TEST=1`) → **2936 tests /
  2927 pass / 0 fail / 9 skipped**. The three browser legs that were failing
  in CI now pass: `test/mission-control-browser.test.mjs`,
  `test/operations-browser.test.mjs` and `test/preview-ui.test.mjs`.
- **Release gate.** `npm run accept:release-local` → **exit 0**, `"state":
  "passed"`, including the new legs `a-muse-action-outside-the-goal-never-reaches-the-handler`
  and `a-browser-is-resolved-from-the-host-and-never-downloaded`.
- **Composer measurement** (DevTools protocol, live preview): the gap
  between the bottom of the window and the bottom of the composer dock is
  **55px at 1280×850, 55px at 800×600, 73px at 390×844 and 9px at 800×400**
  — inside the 80px the assertion allows, at every size measured.
- **What could not run.** The browser legs need a Chromium; this sandbox has
  one at `/usr/bin/chromium-headless-shell` and Chrome for Testing 158 at
  `/home/user/.cache/chrome158/`. The journey and measurement scripts are
  scratch scripts under `/tmp` and are deliberately not committed.

#### Remaining limitations of the follow-up

- The scope rules recognise a small, deliberate English shape. A goal
  phrased outside that shape yields no scope, and is checked only for the
  effects it names.
- The gate compares what the goal named with what the action carries. It
  does not judge whether the goal was a good idea, and it cannot read back a
  connector that offers no read-back.
- The layout fixes are proven at the sizes measured above, in one browser
  engine, at one device-pixel ratio. They are not a visual design review.

### Rollback

Revert the Phase 1 commit. The thread schema is unchanged (the contract rides
inside the existing `expectation` turn and the outcome inside the existing
`outcome` turn), so no migration is involved and no historical hash chain is
touched. A thread recorded before the change has no verdict, and the preview
shows it as unproven rather than as a success.

### Next executable action

Phase 1 is complete, and the follow-up that closed its four verification gaps
is open as **PR #316** (branch `feat/muse-scope-verification`, commits
`5a46efb` and `bded50a`). Merge it, then open **Phase 2** — one identity and
recoverable missions — by starting with deployment gate **P3 · Durable
state**: bind threads, goals, personal memory, approvals, evidence and the
ledger to the approved hosted PostgreSQL path, with tenant ownership,
cancellation and recovery status, and a tested rollback. The first Phase 2
acceptance criterion to write a failing test for is the single mission ID
that spans sessions, hosts, approvals, costs, retries, receipts and audit
entries.

---

## Phase 2 | One identity and recoverable missions

### Acceptance criteria

- One ecosystem identity across Agent and Universe: account creation,
  sign-in, expiry, password recovery, revocation, sign-out everywhere and
  deletion, with membership, tenant access, entitlements and consent enforced
  independently. Accounts are never silently merged.
- One mission ID across sessions, hosts, approvals, costs, retries, receipts
  and audit entries; leases, fencing, checkpoints and idempotency reused;
  tenant ownership enforced on every operation; cancellation and recovery
  status available; migration with backup, validation and a tested rollback.
- The governed inference gateway behind both planning and chat, with atomic
  reservation, single settlement and reconciliation of uncertain billing.
- Credentials server-side, trusted destinations, transport protection and
  scoped sessions, with secrets and private inputs kept out of logs, build
  artifacts and client responses.
- Operations: request and mission IDs, latency, provider failures, queue
  delays, retries, verification failures and cost tracked; liveness
  distinguished from dependency readiness; alerts exercised with controlled
  interruptions.
- Release evidence reported per condition as passed, failed, skipped or
  blocked, with managed point-in-time restore tracked independently of local
  recovery.

### Evidence so far

- The first slice of deployment gate **P3 · Durable state** is done: a mission
  is a hosted record. The thread, its hash-chained turns, the mission's
  charges and the mission's audit entries live in a real hosted PostgreSQL
  under one mission id, and the orchestrator awaits its store so the same
  agent runs against the hosted plane. The drill runs the agent, closes the
  host that ran it, reads the same mission back from a second host and replays
  the work — the approval cannot be granted twice, the charge is not charged
  twice and the audit entry is not recorded twice. The release leg is
  `a-mission-survives-its-host-and-is-read-back-by-a-second-one`. See
  `docs/mission-plane.md`. P3 itself stays **open**: the memories and the cost
  ledger are still local, and the agent's own deployment is still a preview
  started by hand.
- The second slice of P3 is done as well: the Agent's schemas are **hardened
  and proved**. A real privilege leak was found in the rehearsal database and
  fixed, and the fix exposed a quieter one — the identity and mission
  candidates revoked the API roles before their tables existed, which is a
  revoke on nothing. `src/hosted-privilege-audit.mjs` audits the *effective*
  privileges of every role over every relation, sequence and routine in every
  Agent schema, with a positive control so a clean audit of an empty database
  fails rather than passes. `db/privilege-hardening-candidate.sql` is the
  forward fix for a database migrated before the revocations existed, and it is
  generated into a hosted migration with its manual rollback beside it. The
  drill shows the audit sees a privilege granted on purpose and sees it gone
  after the migration, and proves tenant, account and credential isolation.
  The release leg is `the-agent-schemas-are-hardened-and-isolated`. See
  `docs/privilege-hardening.md`. P3 stays **open**.
- The third slice of P3 is done: a mission now **survives the death of its
  host**. The execution plane (`src/muse/hosted-execution-store.mjs`) keeps
  the state a killed host leaves behind — the account that owns the mission,
  the plan and its hash, the state, the approval's claim and its decision
  apart, the worker's claim with a **fence**, and the intent to perform an
  action written before the action happens. `src/hosted-recovery-drill.mjs`
  is the first drill here that kills a **process**: it starts a host as its
  own operating-system process, kills it with `SIGKILL` at seven boundaries,
  confirms the process is really gone, and starts a second, independent
  process that finishes the mission from the database alone. The count after
  every boundary is one authorised action, one logical charge, one completion
  receipt, one completion audit entry. Two workers racing for one mission
  produce one winner and one refusal; another tenant, another account, a
  revoked session and a cancelled mission are refused; and a terminated
  database connection under a working host leaves a mission the next host
  finishes exactly once. An action that cannot be read back by an idempotency
  key is **not** repeated: the mission enters `reconciliation_required`
  instead. The release leg is
  `a-mission-survives-the-death-of-its-host-and-is-finished-by-another`. See
  `docs/hosted-recovery.md`. P3 stays **open**: the cost ledger is still local,
  and the agent's own deployment is still a preview started by hand.
- The fourth slice of P3 is done: a person's **memory is a hosted record**. The
  local memory was one SQLite file on one machine, so the agent that was meant
  to remember a person across sessions had to be the same process that wrote
  it down. `src/muse/hosted-memory-store.mjs` keeps the same model as the
  local store — the same canonical body, hash rule and deterministic lexical
  recall, shared in `src/muse/memory-chain.mjs` — as a mutable profile (bounded
  at 64 facts) and an append-only, hash-chained list of episodes (bounded at
  512), under sequence numbers assigned under a transaction and an advisory
  lock. The account is **bound to the store** at creation rather than passed in
  with each call, so a memory belongs to a person and not to a tenant.
  `src/hosted-memory-drill.mjs` starts Host A as its own operating-system
  process and Host B as a **separate, independent** one, and Host B reads back
  exactly what Host A wrote: the same profile facts and sources, the same
  episodes, a chain that still verifies, and a recall that ranks the relevant
  episode first. A third host repeats the recall and gets the same order and
  the same scores; the same write replayed is one duplicate and not two rows;
  another tenant sees nothing, another account in the same tenant sees
  nothing, a mismatched account is refused with `ACCOUNT_MISMATCH` and a
  revoked session with `ACCESS_REVOKED`; and the profile ceiling of 64 facts is
  real. The release leg is
  `the-personal-memory-is-a-hosted-record-that-a-second-process-reads-back`.
  See `docs/hosted-memory.md`. P3 stays **open**: the cost ledger is still
  local, and the agent's own deployment is still a preview started by hand.
- The fifth slice of P3 is done: the **money is a hosted record**. The local
  ledger was one SQLite file on one machine, so only that machine could
  enforce the financial limits. `src/muse/hosted-cost-ledger.mjs` keeps the
  local rules exactly — the ceiling is established once and can never be
  raised, a reservation past it is refused in the same transaction that would
  have created it, a settlement above the reservation is refused, a charge
  can never exceed what was reserved, and closing a mission settles the cost
  and releases the remainder with both recorded — with the account **bound to
  the ledger** at creation, and the state changes under a row lock so two
  hosts cannot both pass one ceiling.
  `src/muse/hosted-cost-reconciliation.mjs` compares the ledger's settlement
  with the mission plane's charges — two records written by different code —
  and reports the difference rather than hiding it.
  `src/hosted-ledger-drill.mjs` starts Host A as its own operating-system
  process and Host B as a **separate, independent** one: Host B reads back the
  same ceiling, the same settlement and the same two-entry trail, the
  settlement reconciles against the mission's charges with a difference of
  zero, the ceiling holds and can never be raised, a settlement above the
  reservation is refused, and two hosts racing for one ceiling produce one
  reservation and one refusal. Another tenant and another account in the same
  tenant see nothing, a mismatched account is refused with `ACCOUNT_MISMATCH`
  and a revoked session with `ACCESS_REVOKED`. The release leg is
  `the-money-is-a-hosted-record-that-reconciles-with-the-mission`. See
  `docs/hosted-ledger.md`. P3 stays **open**: the ledger settles only what the
  agent claimed, and the agent's own deployment is still a preview started by
  hand.
- The sixth slice of P3 is done: a mission has **one status that every host
  agrees on**. The thread, the execution state and the ledger are three hosted
  records, and "where is this mission?" had three answers.
  `src/muse/mission-lifecycle.mjs` is the rule: the status is **derived** from
  the records and never stored — a cancelled mission is cancelled whatever else
  says, an effect that cannot be read back is `reconciliation_required`, the
  thread's own status is the mission's status, and a mission is `settled` only
  once its money is settled too. The moves are a **table**, not a sequence, and
  each status has exactly one **owner**: the thread owns `running`, `waiting`,
  `done` and `failed`, the ledger owns `settled`, the execution plane owns
  `cancelled`, so an advance writes to the owner and to nothing else.
  `src/muse/hosted-mission-lifecycle.mjs` adds the **claim** and its monotonic
  **fence** — a live claim by another worker is refused, a takeover raises the
  fence, and a displaced host that returns with its old token is locked out —
  and appends every transition to a history table after the move.
  `src/hosted-lifecycle-drill.mjs` starts Host A as its own operating-system
  process and Host B as a **separate, independent** one: Host B reads back the
  same status from the same records, no record holds a copy of it, a live claim
  is refused and the takeover gets a higher fence, the displaced host's stale
  advance is refused with `LIFECYCLE_FENCE_LOST`, the allowed moves are the ones
  the table allows and each writes the record that owns the status, and a
  settled mission cannot be running again. Another tenant and another account
  in the same tenant see nothing, a mismatched account is refused with
  `ACCOUNT_MISMATCH` and a revoked session with `ACCESS_REVOKED`. The release
  leg is `the-mission-has-one-status-that-every-host-agrees-on`. See
  `docs/hosted-lifecycle.md`. P3 stays **open**: the records still do not move
  together, and the agent's own deployment is still a preview started by hand.
- The seventh slice of P3 is done: a dead worker is **noticed**, and the work is
  not done twice. The recovery drill proved a mission could be finished by
  another process; it did not start that process, notice that one died, or
  decide whether the dead work may be attempted again.
  `src/muse/hosted-supervisor.mjs` is the supervision plane: a **work item**
  with a monotonic **fence**, an **attempt** with the phase it reached
  (`claimed`, `effect_started`, `effect_done`) and how it ended, and an
  append-only history of the supervisor's decisions. The phase is what makes a
  crash decidable, because the host writes `effect_started` *before* the effect
  happens. `src/muse/supervision-runner.mjs` is the loop: it starts an attempt,
  watches it, and when the attempt dies it takes the item over — raising the
  fence and locking the dead worker out — and **reads the effect back**. A
  keyed effect that is there means the work is done and is never attempted
  again; one that is not there means the work may be tried again after a
  backoff; an effect that cannot be read back leaves the outcome unknown, and
  the item goes to `reconciliation` and waits — an interruption whose outcome
  is unknown is never retried. Whether a failure is retryable at all is the
  shared retry policy's answer, so a supervision retry and a scheduler retry
  cannot disagree. `src/hosted-supervision-drill.mjs` **kills real processes**
  with `SIGKILL` and proves: a worker killed after its effect leaves one
  attempt and one effect and is never attempted again; a worker killed before
  its effect is rescheduled after a real backoff (a claim before it is due is
  refused with `WORK_ITEM_NOT_DUE`) and the second attempt does the work, so
  two attempts and still one effect; a displaced worker keeps its live lease
  (`WORK_ITEM_HELD`), the takeover gets a higher fence, and the displaced
  host's stale completion is refused with `SUPERVISION_FENCE_LOST`, and the
  effect still happened once; and a terminal failure ends the item at `failed`
  without a retry. Another tenant and another account in the same tenant see
  nothing, a mismatched account is refused with `ACCOUNT_MISMATCH` and a
  revoked session with `ACCESS_REVOKED`. The release leg is
  `a-dead-worker-is-noticed-and-the-work-is-not-done-twice`. See
  `docs/hosted-supervision.md`. P3 stays **open**: the fleet is still not run
  by anything, and the effect is still a file rather than a provider.
- The eighth slice of P3 is done as well: the **whole mission can be put back**,
  and the published rollback is rehearsed. Six planes hold the state of a
  mission — the thread, the execution, the memory, the money, the lifecycle
  and the supervision of the work — and a backup of one of them is a backup of
  a part of the Agent. `src/muse/hosted-plane-recovery.mjs` states the two
  rules: a **restore** is proved by *parity* (every table of the source plane
  present in the restored plane, with the same rows and the same digest over
  the rows, and the references between the tables restored with them), and a
  **rollback** is proved by the *published files themselves* (the published
  migration creates the plane, the published rollback removes it with its
  rows, and the published migration applied again brings it back empty).
  `src/hosted-plane-recovery-drill.mjs` puts one mission into all six planes
  of the rehearsal database — seventeen rows — restores every plane into a
  second schema, and compares the two sides table by table: **17 of 17 tables
  identical**, with every foreign key restored. It then rehearses the
  **published** rollback on a probe schema the drill owns, and the migration
  rehearsal now asserts that **every** Agent schema is gone after the
  rollbacks, not only the first four. The drill deletes only its own rows,
  drops only its own schemas, verifies the counts are zero, and computes its
  verdict *after* the cleanup. The release leg is
  `a-whole-mission-can-be-restored-and-the-rollback-is-rehearsed`. See
  `docs/hosted-plane-recovery.md`. All seven of P3's sub-requirements are now
  independently proved.
- **Deployment gate P3 · Durable state is closed** (`6445bcd`, PRs #317, #319,
  #320, #321, #322, #323, #324). It closes on its own criterion: "a drill that
  runs the agent, restarts the process, and reads the same thread back from a
  second host against the same database". The mission drill runs a goal, closes
  the host that ran it and never reopens it, and a **second host** reads the
  same mission back — the same thread, the same turns, the same verified hash
  chain, the same charges, the same audit entries — and replays the work
  without charging or recording it twice. Six further slices took the state
  further than the criterion asks: the schemas hardened against the privileges
  a managed database hands out by default, the recovery of a mission whose
  host died, a person's memory hosted, the money hosted and reconciled, one
  status for the mission that every host derives the same way, the supervision
  that notices a dead worker and does not do its work twice, and the restore of
  all six planes together with the published rollback rehearsed on a schema the
  drill owns. Evidence: the release gate's own legs
  (`a-mission-survives-its-host-and-is-read-back-by-a-second-one`,
  `a-dead-worker-is-noticed-and-the-work-is-not-done-twice`,
  `a-whole-mission-can-be-restored-and-the-rollback-is-rehearsed`), the full
  suite (**3091 tests, 3075 passed, 0 failed, 16 skipped**), the local
  release gate (**124 checks: 120 passed, 0 failed, 4 skipped**), the GitHub
  CI on the branch (**5 checks, 5 passed**) and the live rehearsal database
  (restore **17 of 17 tables identical**, rollback rehearsed on the published
  files). It closes on the **state**, not on the product: the agent is still
  not deployed, the ledger still settles only what the agent claimed, a
  restored plane cannot yet be operated on by the runtime that names its own
  schema, and no backup is scheduled or kept. Those are carried forward
  explicitly, not closed with the gate.
- **Deployment gate P4 · A real model is open, and its slice is done.** The
  agent's plan can now be authored by a provider on another network: the same
  planner, the same closed schema in `src/muse/plan.mjs`, the same digest, and
  a record that names the provider, the model it claims to be and
  `locality: 'remote'`. The drill's offline controls always run (an answer the
  schema rejects never becomes a plan; a step naming a tool this agent does
  not have is dropped; an accepted plan carries the digest of the plan that
  was validated), and the live call happens only when an operator asks for it.
  The release leg is
  `a-goal-is-planned-by-a-hosted-model-and-the-plan-is-validated`, skipped
  with the reason `No operator asked for a live hosted model call` and never
  passed when nobody did. **The gate stays open** because the criterion asks
  for a provider *with a credential the operator holds*, and the live call
  here runs on the provider's anonymous free tier; the drill reports which
  credential it used rather than rounding the two into one claim. See
  `docs/hosted-model-provider.md`.
- **The hosted provider's refusal is diagnosed, and one real defect was fixed.**
  The `HTTP 400` from the fresh hosted request is the provider's own, not this
  code's: its Classic API resolves its only anonymous alias (`openai-fast`) to
  an internal id it then rejects, and every other model id it lists answers
  `404`. The request shape was proved correct by the one answer the provider
  *did* serve — from its shared cache, a week old. That exposed the real
  defect on this side: **a cached answer was indistinguishable from a fresh
  generation.** The transport now reads the cache evidence from the response
  headers, refuses a hit with `HOSTED_PROVIDER_CACHED_RESPONSE`, marks the
  drill's call `cached: true`, and keeps `hostedCallVerified` and
  `hostedModelCallVerified` unset for anything a cache answered. The
  provider's own refusal is now kept as a short sanitised label
  (`lastErrorDetail`) instead of disappearing into a status code. Regression
  tests cover the cached answer, the provider error, the timeout and the
  missing credential.
- **The provider's compatibility was investigated, and the blocker is the
  provider's.** The provider supports model discovery; its Classic API
  publishes exactly one id (`openai-fast`, with four aliases) and rejects every
  one of them with its own `Invalid model or alias:
  "openai/gpt-6-luna:classic"`, while every other identifier the provider
  names — including the one in that error, the registry entry marked *"Classic
  API only"*, and the aliases of its other published models — answers `404`.
  The configured alias is therefore correct as documented, and no
  configuration change can make the call succeed. Every keyless candidate was
  checked (GitHub Models, AI Horde, and fifteen other OpenAI-shaped APIs):
  each is either a placeholder, an incompatible protocol with a quarter-hour
  queue, or `401`/`402`. No key was requested, no account was created, nothing
  was spent, and no implementation change was made to the model alias.
- **The operator's side of P4 was completed, so only the credential is
  missing.** The transport, the drill, the preview runtime and the release gate
  now read the same `ETERNYX_HOSTED_BASE_URL` / `ETERNYX_HOSTED_MODEL` /
  `ETERNYX_HOSTED_ALLOWED_HOSTS` / `ETERNYX_HOSTED_API_KEY` configuration — the
  release gate's live leg no longer pins the default provider — and
  publisher-qualified model ids (`openai/gpt-6-luna`) are now accepted, which
  they were not before. The allow-list, the screen, the cache refusal and the
  credential handling are unchanged: an unlisted host is still refused, and a
  cached answer is still not a call.
- **Deployment gate P4 is recorded as a BLOCKED milestone.** The freshness
  safeguards are implemented and tested, but no fresh hosted inference response
  has been obtained: the anonymous provider refuses its own published model
  identifier (`HTTP 400`, `Invalid model or alias:
  "openai/gpt-6-luna:classic"`) and no eligible operator credential was
  available. The classified verification snapshot — 3,113 tests / 3,097
  passed / 0 failed / 16 skipped; `accept:release-local` exit 0 with 126
  checks, 0 failed, 11 skipped; `productionReady:false`,
  `hostedCallVerified:false`, `hostedModelCallVerified:false`; live drill
  failed, `HTTP 400`, `cached:false` — the no-spend/no-production statement
  and the reopening criteria are recorded in `docs/hosted-model-provider.md`
  under *P4 blocked milestone record*. P4 stays open and no
  production-readiness claim is permitted.
- Deployment gate **P2 · Identity** is closed (`00a6496`): one scrypt
  implementation, a reviewed hosted schema, hosted and local identity
  services with the same interface, a hosted drill that survives a reconnect,
  and a release leg that runs against a real database. See
  `docs/identity.md` and `docs/deployment-readiness.md`.
- Deployment gate **P1 · The service** is closed (`80bed20`): health and
  readiness routes, a request ID per request, one JSON log line per request, a
  configurable bind host and a graceful drain.

### Open risks

- The hosted identity proof ran against the rehearsal database, not against a
  managed provider. P2's own page says so.
- P4–P7 are open, so the hosted path is not yet the product path. The hosted
  model plane now plans through a provider on another network and proves the
  plan with the closed schema, but the live call runs on the provider's
  anonymous tier: the criterion's *credential the operator holds* is the part
  that is still missing. The hosted model page says so.
- The hosted mission proof ran against the rehearsal database, not against a
  managed provider. The mission plane's own page says so.
- The supervision proof notices a dead worker and starts the next attempt only
  in the drill: nothing in it runs the fleet, and there is no scheduler
  behind it yet.
- The hosted memory proof ran against the rehearsal database, not against a
  managed provider, and the memory rows are not encrypted at rest and have no
  retention or purge policy. The memory plane's own page says so.
- The hosted ledger proof ran against the rehearsal database, and it settles
  what the agent claimed to have spent: nothing compares it with a provider's
  bill. The ledger plane's own page says so.
- The hosted lifecycle proof ran against the rehearsal database, and it does
  not make a mission's records move together: an advance touches the record
  that owns the status and the others are read. The lifecycle plane's own page
  says so.
- The hosted supervision proof ran against the rehearsal database, and the
  effect it supervises is a file rather than a provider: for the result to
  hold in production, the external system has to accept an idempotency key
  and answer what it did with it. Nothing here runs the fleet, and a worker
  that is slow rather than dead keeps its item until the lease runs out. The
  supervision plane's own page says so.
- The plane recovery proof ran against the rehearsal database: the restored
  copy is proved byte for byte, but the runtime still names its own schema in
  its own code, so it cannot be pointed at the restored copy without a change.
  No backup is scheduled and none is kept, so a restore is a procedure rather
  than a recovery time. The plane recovery page says so.

### Next executable action

P3 is closed, so the next gate is **P4 · A real model**: planning and chat
run against a chosen provider with a credential the operator holds, not against
a laptop's model server. The gate is proved by "a drill that plans a goal
through the hosted provider and shows the plan was validated by the same closed
schema before anything ran". **The slice for that gate is now built, and the gate is still open.** The
planner can be pointed at a hosted provider (`src/muse/hosted-model-planner.mjs`),
the drill plans a goal through it and shows the plan was validated by
`src/muse/plan.mjs` before anything ran (`src/hosted-model-drill.mjs`), the
preview can plan on the hosted provider (`ETERNYX_PREVIEW_HOSTED_PLANNING=1`,
and the session reports `planningLocality: 'remote'`), and the release gate's
leg `a-goal-is-planned-by-a-hosted-model-and-the-plan-is-validated` is
skipped, never passed, when no operator asked for a live call.

What keeps the gate open is the credential. The criterion asks for a provider
**with a credential the operator holds**; the live call in this environment
runs on the provider's anonymous free tier, and the drill reports which
credential it used rather than rounding the two into one claim. A credential
cannot be committed, so the next executable action is an operator action:
hold a key for the chosen provider, put it in the environment
(`ETERNYX_HOSTED_API_KEY`), and re-run `npm run hosted:model:drill:live` and
the release gate with `ETERNYX_HOSTED_LIVE=1`. Until then, P4 stays open and
`productionReady` stays false.

---

## Phases 3–7

Not started. Their acceptance criteria are the ones stated in the master
implementation prompt and are summarised in the table above; the exit
evidence for each is recorded in that prompt. Nothing in Phase 1 claims any
part of them.
