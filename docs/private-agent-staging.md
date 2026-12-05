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

### Verify an exported calculation offline

Keep the job ID and review hash from the original approval. Select a completed sample or totals job in Mission Control and choose **Download calculation receipt**. The JSON includes the reviewed inputs and a pseudonymous owner binding. Keep it with the same audience as the original job.

From the Agent repository, run the following with your previously retained job ID and hash:

    node src/staging-receipt-cli.mjs JOB_ID REVIEW_HASH < receipt.json

The CLI reads up to 32 KiB from stdin and independently recomputes the approved graph, both outputs, their dependency binding and the result digest. A valid totals discrepancy passes verification and reports `matches: false`. A missing or inconsistent receipt exits with an error. Verification establishes calculation consistency with the supplied review hash. It does not authenticate a server signature, prove who clicked Approve, or establish that the worker ran at a particular time.
