# Personal Intelligence OS — progress checkpoint

One checkpoint for the seven-phase roadmap. It is deliberately kept separate
from the two other plans in this repository:

- **The seven phases below** — the product roadmap (Phase 1 … Phase 7), taken
  from the ETERNYX master implementation prompt.
- **Deployment gates P1–P7** (`docs/deployment-readiness.md`) — production
  readiness of the service itself. P1 and P2 are closed; P3–P7 are open.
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

### Rollback

Revert the Phase 1 commit. The thread schema is unchanged (the contract rides
inside the existing `expectation` turn and the outcome inside the existing
`outcome` turn), so no migration is involved and no historical hash chain is
touched. A thread recorded before the change has no verdict, and the preview
shows it as unproven rather than as a success.

### Next executable action

Phase 1 is complete. Commit it, then open **Phase 2** — one identity and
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
- P3–P7 are open, so the hosted path is not yet the product path.

### Next executable action

Open P3 · Durable state: bind threads, goals, personal memory, approvals,
evidence and the ledger to the approved hosted PostgreSQL path with tenant
ownership, cancellation and recovery status, and a tested rollback.

---

## Phases 3–7

Not started. Their acceptance criteria are the ones stated in the master
implementation prompt and are summarised in the table above; the exit
evidence for each is recorded in that prompt. Nothing in Phase 1 claims any
part of them.
