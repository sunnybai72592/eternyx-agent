# Private staging: fixed sample dispatch after approval

The Worker can give its **fixed, two-calculation sample** to Cloudflare's short background continuation after a successful, exact, owner-scoped approval. This is opt-in via `STAGING_SAMPLE_DISPATCH=1` and only works in the existing `active` rehearsal phase and legacy worker mode. It does not run custom missions, checkpoints, models, or external tools. It cannot work in sign-in-only or read-only evidence mode.

Both this path and the existing schedule must atomically claim the same approved D1 job, so only one can execute it. Without the flag or platform lifetime hook, the job stays queued for the normal worker. A failure before claiming leaves it queued; an interruption after claim continues to follow the existing stale-claim rules. The short background continuation is not a replacement for durable scheduled orchestration of longer missions.

## Acceptance after separate approval

Use the exact reviewed build, existing Access policy and staging D1, and a bounded single-sample rehearsal. Keep scheduled execution off for this specific acceptance so that a completed receipt proves the new dispatch path. Prepare the fixed sample and submit its exact approval; close the browser, then reopen in the same account and inspect the persisted receipt. Verify both outputs are 45 and a different account cannot inspect them. Relock staging after the test. No schema migration, production changes, or new infrastructure are required by this code.

Cloudflare documents that [Cron Trigger changes may take up to 15 minutes to propagate](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration), while the sample's approval expires much sooner. This is a possible reason for a job staying approved after first installing a schedule, not a diagnosis of any individual run. Verify actual scheduler delivery before relying on a newly installed trigger.
