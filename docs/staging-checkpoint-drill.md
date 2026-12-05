# Checkpoint recovery fault drill

Run after the [standard staging release rehearsal](hosted-staging-rehearsal.md):

```sh
node src/staging-checkpoint-drill-cli.mjs
```

Ten cases exercise the real checkpoint Worker against a fresh disposable SQLite database per case. Cases 1–8 simulate a storage error immediately **before** and immediately **after** the database commits each transition:

| Transition | Before commit | After commit |
| --- | --- | --- |
| Worker claim | The job is still approved | The claim persists with an empty prefix |
| Receipt prefix | The previous prefix is unchanged | Exactly one additional receipt persists |
| Final receipt | The partial job can finish later | Completion persists and cannot be rewritten |
| Cancellation | The owner can cancel on a fresh request | Cancellation remains final after a lost response |

Cases 9–10 pause a worker after reading a resumable job. They separately confirm that cancellation wins over the stale writer and that relocking before its next durable write stops progress. Successfully recovered receipts are checked with the separate offline verifier. The drill does not assume exactly-once computation: it checks durable state and observable receipts.

The report contains only check names and pass/fail results. Exit code 0 means all ten passed; 1 means at least one failed, and 2 means unexpected arguments. Neither the tool nor its tests call Cloudflare, access live D1, or activate staging. Local SQLite with injected faults does not prove provider behavior, live access policy, or scheduler delivery.
