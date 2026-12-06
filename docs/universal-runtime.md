# Universal Runtime: browser-independent local worker

This is an opt-in local execution milestone, not the full Universal Computer Runtime. It uses the existing SQLite objective queue and deterministic tool graph. It does not run arbitrary Python, read the web, send Gmail, change GitHub, change Calendar, or launch operating-system commands. It issues no automatic approvals and installs no service.

## Try a synthetic task

Use Node 22.13+ and create a dedicated private directory outside the checkout. On POSIX, run `mkdir -m 700 "$HOME/eternyx-runtime-private"` and set `export ETERNYX_RUNTIME_QUEUE_PATH="$HOME/eternyx-runtime-private/runtime.sqlite"`. On Windows use a directory with permissions restricted to your account, outside the checkout, e.g. PowerShell `$env:ETERNYX_RUNTIME_QUEUE_PATH = Join-Path $env:LOCALAPPDATA 'EternyxRuntime\runtime.sqlite'` after creating the parent folder. Do not use synced storage or store secrets; the local database is not encrypted.

1. `npm run runtime -- submit examples/runtime-graph.json` creates a review and prints the exact graph and ID.
2. `npm run runtime -- approve <id>` shows the exact stored manifest. Type the displayed `APPROVE <digest>` after inspecting the inputs. Approvals expire five minutes after submission. To repeat the sample, use a new event ID and get fresh approval.
3. `npm run runtime -- run --once` claims and executes one approved graph. Or start `npm run runtime -- run --watch` in a second terminal to automatically claim newly approved jobs while the worker process is alive. No browser or web server is needed. The worker logs state and receipt count, not inputs or output values.
4. `npm run runtime -- inspect <id>` displays verified graph receipts. `list` shows summaries. `cancel <id>` cancels a pending item or requests cancellation of a running item; a request does not prove execution stopped.

## Supervised runs

`npm run runtime -- supervise` runs one approved graph in a separate worker process and settles it durably. It is the crash-aware path: a worker that dies leaves the objective `interrupted` with its verified checkpoints intact, and nothing is retried automatically.

- `npm run runtime -- checkpoints <id>` lists the durable per-task receipts that already survived.
- `npm run runtime -- resume <id>` shows the exact reviewed graph and asks for `RESUME <digest>`. Only the tasks without a checkpoint are run again; a checkpointed task keeps its original receipt and is not rerun.

Use `supervise` when you want the separate-process behaviour and the operator to decide about a crash. Use `run --once` for the simpler in-process dispatch. Both write to the same queue file, so the two paths are visible to each other.

The background CLI uses its own SQLite scope; it cannot claim or approve web Operations jobs. Each graph uses fixed input arguments and only runs tasks once their dependencies are satisfied; dependencies enforce order, not output piping. Existing queue checks verify every receipt before committing completion. Stop the watcher with Ctrl+C; it finishes an in-flight job before exit. A crash can leave an interrupted claim. `recover` asks for an exact confirmation and records eligible expired claims as interrupted, with no retry or requeue. Keep the database on the same trusted host and PID namespace. The process does not outlive host shutdown or auto-restart.

A supervised worker is a separate OS process. It is not sandboxed, it runs with the operator's own privileges, and a crash is recorded as `interrupted` rather than guessed. Slot release happens only in the durable terminal settlement, so replacement work is never admitted while a claim is unresolved.

## What is still out of scope

- **Pyodide:** editable and reviewable Python is a prototype idea. Before accepting arbitrary code, require an independent runtime boundary, denied network by default, bounded CPU/memory/output and a receipt the browser cannot fabricate.
- **Live research:** main discovery is offline. A future read-only adapter needs explicit opt-in, bounded requests, source provenance, robust treatment of untrusted page text, and provider budget limits.
- **External actions:** Gmail, GitHub and Calendar mutations need destination- and payload-bound, short-lived, one-use approvals, provider-enforced scopes and duplicate protection. Do not put them in automatically dispatched graphs.
- **Memory:** existing local SQLite notes remain available as a separate opt-in feature. This worker does not ingest them automatically or depend on hosted account or memory storage.
- **Universal OS runtime:** this worker is not a general sandbox, VM, remote daemon, or production scheduler.

Existing Operations web queue reviews also require the typed exact approval command alongside the review checkbox. Approval there does not dispatch work; its manual dispatch remains separate from the background CLI.

## Mission Control background demo

This opt-in demo only accepts the checked-in two-calculation sample. Configure a fresh private queue as above, then set `ETERNYX_MISSION_DEMO=1` and the same `ETERNYX_RUNTIME_QUEUE_PATH` in two terminals (PowerShell: `$env:ETERNYX_MISSION_DEMO = '1'`). From the checkout, run `npm run web` in the first terminal and `npm run runtime -- run --watch` in the second. Both processes must be on the same trusted local computer. Do not expose the loopback port.

Open Mission Control, pick **Run a sample in the background → Prepare sample**, inspect the exact inputs and type the displayed `APPROVE <digest>` command. Press **Approve for background**. Close and reopen the tab to inspect the persisted job ID and verified receipts. Both sample sums should be 45. The browser does not run the steps or start the worker. If the worker is off, approval stays queued until it is claimed or expires. Stop the watcher with Ctrl+C. Do not install it as a service for this rehearsal.

Saved sample jobs are listed newest first and each one is labelled "latest run" or "earlier run". The newest run is decided by the queue's own insertion order, so two runs prepared in the same clock tick still have exactly one newest member. Selecting an earlier run keeps its receipts readable, and the panel states that those receipts belong to an earlier run rather than the latest one.

The demo has its own queue scope, separate from the normal runtime CLI and the Operations manual queue, even if they share a database file. In demo mode the CLI does not submit, approve, or cancel jobs; those actions are available only through the opt-in local page. No custom graphs, model context, connectors, shell commands, public hosting, or persistent service activation. The queue is not encrypted. On Windows use a user-only directory outside the checkout and do not use synced storage.
