# Making ETERNYX production ready

Status: **the plan, and the first gate closed.** The repository already has
the agent's governance spine, the tool protocol, the memory, the evidence
chain and a release gate that proves them, and
[the production-readiness verdict](production-readiness.md) computes whether the
*hosted database* conditions are met. What it does not have is the
scaffolding of a *deployment*: one durable store behind a real identity
system, a real model provider, secrets and transport a company can stand
behind, and a service that an operator's proxy can put in front of people.

This page names the gaps as gates. A gate is closed when a drill proves it,
not when a document claims it. Each gate says how it is proved, and the last
section says plainly what is still open.

## The gates

| Gate | What it closes | How it is proved | State |
| --- | --- | --- | --- |
| **P1 · The service** | The runtime runs as a service: it binds where it is told, it answers liveness and readiness, it records every request with an id, and it drains on a stop signal. | A live runtime on a real port: `/api/health` and `/api/ready` are answered, the reply carries a request id, and one log line per request names the route, the status and the time. | **closed** |
| **P2 · Identity** | Accounts and sessions are not one hand-rolled row in one local file. Sign-up, sign-in, session lifetime, revocation and password reset are a real identity system on a real database. | A drill that signs up, signs in, restarts the process, signs out everywhere and deletes the account, and shows the session state change is real. | open |
| **P3 · Durable state** | The threads, the memories, the evidence and the ledger live in a hosted database that survives a restart and is shared by more than one host. | A drill that runs the agent, restarts the process, and reads the same thread back from a second host against the same database. | open |
| **P4 · A real model** | Planning and chat run against a chosen provider with a credential the operator holds, not against a laptop's model server. | A drill that plans a goal through the hosted provider and shows the plan was validated by the same closed schema before anything ran. | open |
| **P5 · Secrets and transport** | No credential is in a file, a log or an image; the link to the outside is TLS, and the answer is keyed to a real identity. | A drill that reads the logs and the images and finds no credential, and that refuses a plaintext connection and a foreign `Host`. | open |
| **P6 · Observability** | A failure at three in the morning is a page, not a silence: logs, metrics and traces on the paths that matter, with alerts that fire on the real failure. | A drill that breaks the model provider and the database in turn and shows the alert that fired and the trace that named the cause. | open |
| **P7 · The gate runs the production checks** | The release gate proves the production conditions, not only the rehearsal, and a release cannot be declared on a rehearsal alone. | The gate's own output: each condition is either proved or named as not proved, and the verdict says which. | open |

## P1 · The service, closed

The runtime was a script that listened on a port. It is now a service:

- **`GET /api/health`** — liveness. It says the process is serving, how long
  it has been up, and what it can do: whether the agent's planner is on,
  which stores are open, where chat runs. It names no key, no path, no
  account and no file, and the release gate checks that it does not.
- **`GET /api/ready`** — readiness. It says whether the service can do the
  job it was started for. Without the agent's own thread store it answers
  `503` and names the reason, rather than claiming to be ready.
- **Every request is identified.** Each reply carries `X-Request-Id`, and
  each request is recorded once with its id, method, path, status and
  duration. A report of "it broke at 14:03" can be matched to one request.
  The record carries no body, no account and no key.
- **The operator's entry point is configuration.** `ETERNYX_PREVIEW_HOST`
  says which interface to bind and `ETERNYX_PREVIEW_LOG=0` turns the log
  off. The log is one JSON object per line, so a shipper can read it without
  a parser. No new `package.json` script is added for this gate: the service
  is the same `npm run preview:live` entry point it already was, and the
  probes are routes on that service rather than a separate command.
- **Stopping is a drain.** `SIGINT` and `SIGTERM` close the model routers and
  the runtime's stores before the process leaves.

The proof lives in `test/preview-service.test.mjs` and in the release gate's
`the-live-preview-runs-as-a-service` leg.

## How the gates are worked

Each gate is a vertical slice, in the same order as every other slice in
this repository:

1. a module with one job and one owner of its truth;
2. tests that fail when the job is not done, including the refusals;
3. a document that says what the slice does and **what it does not close**;
4. a leg in the release gate that proves the slice against something real;
5. the full suite, and the gate, and then the commit.

A gate is closed when its drill passes against something real. It is not
closed because a document says so, and it is not closed because the code
looks right.

## What this does not close

- **Only the first gate is closed.** P2 to P7 are named, not done. The
  runtime is still a sandboxed preview with one local SQLite file for its
  accounts, one for its threads and one for its memories, and sessions that
  die with the process.
- **A service is not a deployment.** Binding one interface, answering a
  health probe and logging a request do not make a system reachable, secure
  or operable in the world. The transport in front of it — TLS, the proxy,
  the secret store, the alert routing — is P5 and P6, and both are open.
- **The liveness and readiness answers are honest but narrow.** They report
  what this process can do. They do not check that the model provider answers
  today, that the database is reachable now, or that the queue is draining.
  A dependency that is down still passes `/api/health`; that is what
  `/api/ready` is for, and it is deliberately conservative.
- **The request log is not observability.** One JSON line per request is a
  record, not a metric, not a trace and not an alert. Nothing here pages
  anybody at three in the morning.
- **The planning still runs on a laptop's model.** The hosted provider path
  covers chat only, and it is opt-in. Production planning needs a chosen
  provider and a credential, which is P4 and which this repository does not
  do.
- **Nothing here was proved against a provider.** The drills in this
  repository run against local stores and a local model. A condition that
  needs a provider's credential is recorded as not proved, not as passed.
