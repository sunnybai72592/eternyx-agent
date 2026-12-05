# Eternyx Agent private staging rehearsal

This is a standalone, restricted Mission Control sample for Cloudflare Workers. It is not the Node development server, a production replacement, or a general hosted runtime. Its original rehearsal uses two fixed calculations. The gated totals pilot below adds bounded user-entered numbers without changing the deployment boundary. Its Worker is a single module, and serves its own small UI; do not bind Static Assets, a custom domain, or the loopback app. Keep `eternyx-agent` (public preview), `eternyx-staging` (existing workload), and all Universe resources unchanged.

## Admission prerequisites

- Verify the nominated Cloudflare account is on **Workers Free** and **Zero Trust Free**, that the existing workload is within quota, and that two approved test sign-ins are available. Do not start a paid subscription or change account-wide Access policy. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 Free limits](https://developers.cloudflare.com/d1/reference/faq/).
- Allocate a **new** Worker named `eternyx-agent-private-staging` and a **new** D1 database named `eternyx-agent-private-staging-jobs`. Bind that database only as `STAGE_DB`; apply `staging/001-sample-jobs.sql` only to the new database. Do not repurpose existing staging or production databases and do not import local data.
- Upload `staging/worker.mjs` as the only ES module, with a current compatibility date. Do not enable version Preview URLs, external routes, or automatic deploy. Protect only the **new** Worker with [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), one allow policy for the approved test addresses, no bypass or service tokens, and a short session. If initially uploaded before Access exists, leave Worker routes disabled and all variables unset; the code is also locked without Access.
- Set `STAGING_HOST` to the exact new `eternyx-agent-private-staging.<account-subdomain>.workers.dev` hostname. Bind `ACCESS_AUD` to the exact audience of the new Access application, and store `STAGING_ALLOW_EMAILS` as a private value containing only those one or two approved test addresses, comma-separated. Do not commit identity values, provider IDs or credentials. Use `STAGING_PHASE=admission` initially; leave `STAGING_EXPIRES_AT` unset and install no Cron Trigger yet. The app requires the platform-provided Access context, exact audience, stable user UUID and approved email. Headers impersonating a user do not grant access.

## Promotion and hosted acceptance

1. With admission-only staging, verify that an unsigned browser gets an Access challenge/denial, the approved user can load the page, and a third user cannot. Authenticated read-only status must report execution disabled. Verify that the public preview remains unchanged. Do not promote if `ctx.access` is missing or incorrectly scoped.
2. For a time-bounded synthetic rehearsal, set `STAGING_PHASE=active` and `STAGING_EXPIRES_AT` to an approved Unix timestamp in **milliseconds**, no more than 24 hours ahead. Install **only** the new Worker's one-minute `* * * * *` [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/). The app and scheduler fail closed on missing or expired activation. Use synthetic inputs only; no connectors, models, OS commands or arbitrary code are enabled.
3. Independently verify with two approved test sign-ins: user B cannot list, inspect, approve or cancel user A's job; user A cannot approve with the wrong digest or reuse it. User A prepares and approves the sample, closes the tab while the job is still queued, then reopens it after the scheduled tick and sees the same ID and both verified sums of 45. Confirm expiry and cancel fail closed on staging. A late cron may miss the five-minute approval window, in which case the job expires and is not automatically replayed.
4. On stop or a failed check, return the new Worker to admission mode and remove only its trigger. Do not change account-wide settings, other apps or other jobs. Preserve synthetic receipts unless cleanup is authorized.

Scheduler invocations atomically claim no more than one eligible job each, compute in dependency order, and persist only after verifying the approved manifest. Stale running claims become interrupted, not retried. The trial allows eight stored sample jobs per user and forty total; this is a rehearsal, not a retention service. No authorization or job data is passed to the public preview. Keep raw identifiers, receipts and auth data out of provider logs. Hosted identity and shutdown/revocation tests must pass before calling this deployment ready. Local tests use a real SQLite database with a D1-shaped adapter and a simulated native Access context; they do not prove Cloudflare account or runtime availability.

## Optional read-only evidence review

Admission remains the default and exposes no saved jobs. After a successful rehearsal, a separately reviewed deployment may select `STAGING_PHASE=evidence` with **no** `STAGING_EXPIRES_AT` and **no** cron trigger. This only lists and re-verifies the signed-in owner's completed calculation receipts; other accounts and unfinished jobs are hidden. Preparation, approval, cancellation, and scheduled execution remain disabled. Keep the same exact Access policy and separate D1 binding. Return to admission if the account-isolation or receipt-integrity checks fail. This mode is not required for shutting down a rehearsal and does not replace the admission rollback.

## User-entered totals pilot

The next active staging rehearsal may expose **Reconcile your own numbers**: up to 24 signed whole numbers, each within ±1,000,000, and an expected total within ±24,000,000. Use synthetic data only. The review binds each value and the expected total to the owner, mission and expiry. After approval, the worker computes an integer sum, compares it to the expected value and records whether it matched and by how much. A verified mismatch is a correct result, not a failed run. There are no models, external calls, expression parsing, file uploads, or arbitrary tool selection.

Before enabling an active rehearsal with the new Worker, apply `staging/002-reconcile-totals.sql` **once** to the existing dedicated staging D1 while it is locked. Confirm one nullable `totals_input` column and preserve preexisting rows. The migration leaves legacy fixed-sample inputs and digests unchanged. No migration or feature activation is implied by merging the code.

For the hosted test, enter `120,-35,40` and expect `130`; the owner should see verified sum `125`, difference `-5`, and a mismatch after closing and reopening the tab. The second sign-in must not see the job. Given the correct expected total `125`, the comparison should report a verified match. Disable the scheduler after the test. Roll back to admission if needed; do not return to an older active or evidence version after accepting user-entered jobs, because it does not recognize their manifests. The new evidence mode supports both legacy and new receipts without allowing writes.

## Bounded text-analysis pilot

A second approved mission type analyzes 1–240 printable ASCII characters (tabs and line breaks permitted), counts whitespace-separated words and lines, and compares the word count against an explicitly supplied integer from 0–240. The UI and API accept synthetic text only as an operational policy; the server cannot infer whether entered text is sensitive. Do not submit private or production material. The text and expected count are bound to the same exact one-time approval and existing expiry, owner and quota controls. Results are recomputed before inspection; no model, shell, network or external tool is involved.

After migration 002, apply `staging/003-text-analysis.sql` exactly once to the dedicated locked staging D1, only with separate approval. Existing rows and manifests retain their previous schemas. Test `alpha beta\ngamma` with expected 4: the result must be 16 characters, 3 words, 2 lines, difference -1 and verified mismatch. Confirm cross-account denial, receipt retrieval after closing/reopening the tab, and evidence-only mode. Do not downgrade to an older active/evidence Worker after text jobs exist; return to admission and remove the dedicated trigger if necessary. No migration, deployment or activation is authorized by this PR.

## Unified multi-tool mission pilot

After migrations 002 and 003, migration 004 adds a nullable combined input, without rewriting existing jobs. Fill both existing synthetic totals and text forms, then choose **Review combined mission**. A single owner-bound review covers five tasks: sum and text stats, their two comparisons, and a final deterministic summary depending on both comparisons. Both dependency output hashes are bound to the summary receipt. A mismatch is a verified analytical result, not a runtime failure. The current scheduler executes the graph sequentially; independent graph branches do not imply parallel workers.

Use only synthetic inputs: numbers 120,-35,40, expected 130, text "alpha beta gamma", expected words 3. Expect numeric mismatch -5, text match, combined allMatch false. With expected total 125 both match. Confirm approval replay rejection, cross-account denial, evidence after reopening and tamper rejection. No arbitrary graph, code, tools, external services or model is admitted. Migration, activation and deployment require separate approval; return to admission if acceptance fails, rather than downgrading to a version unable to inspect new manifests.

### Verify an exported calculation offline

Keep the job ID and review hash from the original approval. Select a completed sample or totals job in Mission Control and choose **Download calculation receipt**. The JSON includes the reviewed inputs and a pseudonymous owner binding. Keep it with the same audience as the original job.

From the Agent repository, run the following with your previously retained job ID and hash:

    node src/staging-receipt-cli.mjs JOB_ID REVIEW_HASH < receipt.json

The CLI reads up to 32 KiB from stdin and independently recomputes the approved graph, both outputs, their dependency binding and the result digest. A valid totals discrepancy passes verification and reports `matches: false`. A missing or inconsistent receipt exits with an error. Verification establishes calculation consistency with the supplied review hash. It does not authenticate a server signature, prove who clicked Approve, or establish that the worker ran at a particular time.

## Custom mission composer

Migration 005 (after 002–004) adds an optional composed graph. The signed-in owner can edit an example JSON mission or supply a different graph with a printable ASCII objective (1–100 characters) and 1–6 tasks, subject to the existing 1024-byte HTTP request cap. Task identifiers are unique lowercase ASCII names. Dependencies must point to earlier tasks and have the correct output types; duplicate, forward, cyclic, missing and unrecognized dependencies are rejected. Only five deterministic tools are allowed: math.sum, text.stats, math.compare-total, text.compare-words, and mission.summarize-checks. No shell, code evaluation, network, arbitrary tool calls or model. Comparisons bind the actual declared upstream receipt, even with multiple tasks of the same type. The final summary accepts one to four comparison dependencies. Execution remains sequential. Existing manifests and receipts remain unchanged. Test the editable example and a deliberate mismatch with two independent sums; inspect after reopening and verify the second account cannot read it. The synthetic-data policy remains operator enforced. Apply the migration and activate only after separate authorization. Roll back to admission, not an older active/evidence version, after composed records exist.

## Offline verification of every mission type

The download is available for all five completed mission schemas (sample, totals, text, combined and composed). Use the same CLI with the separately retained job ID and review hash. The verifier separately validates the graph and recomputes each receipt and the final digest. It does not attest to live execution or identity. Composed missions remain bounded to six tasks and five deterministic tools. No migration or deployment is performed by merging this PR.

## Objective planning v1 (no model)

In active private staging, the authenticated same-origin `/api/plan` endpoint accepts an exact object with a printable ASCII `objective` of at most 600 characters. The strict compiler supports four English commands: Sum 12, -5, 8; Verify total 12, -5, 8 equals 15; Count words in "alpha beta"; Verify word count of "alpha beta" equals 2. Combine at most two commands using a semicolon outside quoted text. Unsupported, ambiguous, out-of-range and oversized plans are rejected; this is not a general natural-language model. No objective, job, approval or output is persisted by preview. It returns a typed graph, recognized intents, size/task limits and approval requirement. Transfer it to the composer, review the exact graph, prepare, then approve the resulting manifest. A changed graph requires its own approval. Completed receipts use the existing composed schema and offline verifier. Admission and evidence modes cannot plan. No schema migration beyond the previously reviewed 005 is required. Use synthetic data only; no production, deployment, paid provider, or activation change.

## Reconcile a batch of exported missions

In Mission Control, select an awaiting-review job and choose **Save review reference** before approval. Retain the reference separately from the completed receipt. It pins the job, review hash and owner binding. Saving it never authorizes execution and does not prove an approval occurred. Download the completed receipt through the usual control.

From the repository root, supply the files explicitly:

    node src/staging-receipt-batch-cli.mjs --reviews review-A.json review-B.json --receipts receipt-B.json receipt-A.json

The CLI accepts 1–8 references from one owner and 0–16 receipts. A reference is limited to 1 KiB and a receipt to 32 KiB. The input order is irrelevant. Missing, duplicate and invalid expected jobs appear separately. Unexpected and unreadable submissions are counted, and a duplicate cannot contribute a verified task. Each verified receipt uses the existing independent verifier for its mission schema. Failed comparison IDs appear in the report even if a composed mission ends in an unrelated task.

Exit 0 means the evidence is complete and consistent; inspect `failedComparisons` for actual discrepancies. Exit 1 means reconciliation is incomplete. Exit 2 means the references, file arguments or file encoding/size prevented a run. Reports omit source text, input values and raw outputs and contain a reproducible SHA-256 digest. The digest identifies the report contents; independent custody of original references remains important.
