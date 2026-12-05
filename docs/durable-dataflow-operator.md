# Durable dataflow mission console

This local operator console integrates the merged durable journal and verified native worker engine. It does not modify existing runtime authority or introduce a hosted scheduler.

## Ten operator improvements

1. Prepare bounded user plans with a stable event identifier and persistent exact review.
2. List retained missions using input-free summaries.
3. Filter missions by lifecycle state.
4. Inspect a single persisted mission without exposing its raw input by default.
5. Explicitly view the exact reviewed manifest.
6. Run actual dependent worker waves only after interactive exact approval.
7. Cancel a pending mission with its own digest-bound command.
8. Recover a confirmed dead-owner claim with a distinct digest-bound command; never retry it automatically.
9. Export only fully completed verified records as JSON.
10. Independently recheck exported records and view lifecycle capacity/status.

## Example

Use a new private POSIX directory (mode 0700), an absolute database path inside it, and synthetic inputs. The store has a fixed local actor/tenant, a five-minute original review window and a 16-event cap.

```sh
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite prepare sample examples/native-dataflow.json
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite review sample
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite execute sample
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite list completed
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite status
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite export sample > new-receipt.json
node src/durable-dataflow-cli.mjs --verify new-receipt.json
```

The cancel and recover commands require interactive exact confirmation; recovery checks the original PID using the existing journal. Running cancellation is unsupported. Read-only *operator intent* is not a read-only database transaction: the journal may advance its clock and expire pending reviews during inspection. Export contains plaintext plan and output; use a fresh filename (shell redirection itself can overwrite). Plan files are capped at 64 KiB and portable verification files at 2 MiB. No mutation through piped approvals. Review/output is ASCII-escaped for terminal display.

Offline verification establishes internal consistency, not historical execution, authenticated identity, approval history or signed evidence. Local POSIX private storage only; no encryption, retention deletion, background service, model provider, production change or paid resource. Five regression groups exercise actual SQLite, worker execution, restart, denial, real process loss, export and CLI verification. Interactive PTY acceptance remains separate.

```sh
node --test test/durable-dataflow-operator.test.mjs
```
