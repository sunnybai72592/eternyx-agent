# One-command hosted staging rehearsal

Run the pre-deployment gate from the repository root:

```sh
node src/hosted-staging-rehearsal-cli.mjs
```

It executes actual Worker handlers against a disposable SQLite database and two simulated native Access identities. There is no listener, provider connection, secret, input path, live D1 database, or live Cloudflare change. Use this before deciding whether to authorize a separate hosted rollout.

## Ten checks

1. The native identity allowlist and exact staging hostname gate access.
2. Sign-in-only mode refuses preparation and its scheduled handler changes nothing.
3. A legacy fixed mission produces an independently verifiable receipt before upgrade.
4. Numeric SQL migrations apply in order and preserve the original receipt on reopening SQLite.
5. A supported objective produces a reviewable graph without queuing; unsupported work does not become a mission.
6. The second identity cannot list, read, approve, or cancel the owner’s mission.
7. The exact approval runs once and is not replaceable by a loose command or replay.
8. Only the correct trigger completes the job, duplicate ticks do not rewrite it, and the result survives reopening SQLite.
9. Read-only evidence mode verifies the completed receipt independently, rejects altered output, and refuses writes.
10. Returning to sign-in-only mode hides both receipts without deleting or changing them.

The JSON output reports the first failed check, if any, without printing job IDs, hashes or receipts. Exit codes: 0 all checks passed; 1 rehearsal failed; 2 unsupported arguments. The tests run as part of the existing node:test suite. This proves local behavior only. It does not check browser interaction, Cloudflare identity configuration, Cron propagation, or a live account's database.
