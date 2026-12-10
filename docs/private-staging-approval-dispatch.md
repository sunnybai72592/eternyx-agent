# Private staging: fixed sample dispatch after approval

The Worker can give its **fixed, two-calculation sample** to Cloudflare's short background continuation after a successful, exact, owner-scoped approval. This is opt-in via `STAGING_SAMPLE_DISPATCH=1` and only works in the existing `active` rehearsal phase and legacy worker mode. It does not run custom missions, checkpoints, models, or external tools. It cannot work in sign-in-only or read-only evidence mode.

Both this path and the existing schedule must atomically claim the same approved D1 job, so only one can execute it. Without the flag or platform lifetime hook, the job stays queued for the normal worker. A failure before claiming leaves it queued; an interruption after claim continues to follow the existing stale-claim rules. The short background continuation is not a replacement for durable scheduled orchestration of longer missions.

## Acceptance after separate approval

Use the exact reviewed build, existing Access policy and staging D1, and a bounded single-sample rehearsal. Keep scheduled execution off for this specific acceptance so that a completed receipt proves the new dispatch path. Prepare the fixed sample and submit its exact approval; close the browser, then reopen in the same account and inspect the persisted receipt. Verify both outputs are 45 and a different account cannot inspect them. Relock staging after the test. No schema migration, production changes, or new infrastructure are required by this code.

Cloudflare documents that [Cron Trigger changes may take up to 15 minutes to propagate](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration), while the sample's approval expires much sooner. This is a possible reason for a job staying approved after first installing a schedule, not a diagnosis of any individual run. Verify actual scheduler delivery before relying on a newly installed trigger.

### Record the result and relock

- Before testing, record the exact deployed revision, private target, dedicated database, short expiry, and zero Cron Triggers. Use the fixed sample only; leave checkpoints, parallel execution and adaptive mode off. The existing release bundle checks source files, not the deployed revision or database's applied migrations.
- After approving once, close the tab without clicking Refresh or taking any other action. Reopen as the same test account and verify the saved receipt against the retained job ID and review hash, with both results 45. Keep raw identifiers and credentials out of public reports.
- Return to admission and verify execution is disabled. To verify retention independently, a reviewed switch to evidence mode must unset the active expiry and leave cron off; confirm the same result and digest are readable by the original owner, the second account sees no receipt, and prepare, approve and cancel remain locked. Return to admission at the end.
- A completion is published only while the running legacy claim and active staging deadline are still valid at the application's final write check. A timed-out claim is not retried automatically. This check is not a guarantee that every already-running invocation observes a provider configuration change immediately.
- Record this as a **hosted fixed-sample** result only if the actual signed-in session completed it. A local fixture, a deploy record or a visible sign-in page does not qualify. This does not prove live revocation, recovery of interrupted work, or a restored database.
