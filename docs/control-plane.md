# The unified operator surface

Every governed subsystem in this repository has its own review CLI. That is
correct for depth and wrong for operation. An operator asking "is the system
healthy" would otherwise have to know that the answer is spread across eleven
commands, eleven environment variables and eleven separate databases, and that
a subsystem which failed to open simply would not appear in the output at all.

`src/control-plane.mjs` is one reader over all of them, and `src/eternyx-cli.mjs`
is the single entry point that exposes it.

## What it reads

| Subsystem | Store path variable | Chain |
| --- | --- | --- |
| inference gateway | `ETERNYX_INFERENCE_GATEWAY_PATH` | yes |
| capability registry | `ETERNYX_CAPABILITY_REGISTRY_PATH` | yes |
| policy artifacts | `ETERNYX_POLICY_ARTIFACTS_PATH` | yes |
| objective runtime | `ETERNYX_OBJECTIVE_RUNTIME_PATH` | yes |
| semantic memory | `ETERNYX_SEMANTIC_MEMORY_PATH` | yes |
| hosted lease | `ETERNYX_HOSTED_LEASE_PATH` | yes |
| durable scheduler | `ETERNYX_MISSION_SCHEDULER_PATH` | yes |
| objective queue | `ETERNYX_QUEUE_PATH` | no |
| cost ledger | `ETERNYX_COST_LEDGER_PATH` | no |
| audit chain | `ETERNYX_AUDIT_CHAIN_PATH` | yes |

The paths are the same variables the subsystem CLIs already use, so a store
configured for one surface is visible to all of them. The audit chain is read
only when `ETERNYX_AUDIT_CHAIN_KEY` holds a signing key; without one the
control plane reports the chain as unreadable rather than pretending it is
empty.

## The three commands

    node src/eternyx-cli.mjs status       one view of every subsystem
    node src/eternyx-cli.mjs doctor       the findings, and nothing else
    node src/eternyx-cli.mjs verify       recompute every chain the system keeps
    node src/eternyx-cli.mjs subsystems   the registry this surface reads

The scope is the operator scope, `ETERNYX_CONTROL_PLANE_ACTOR` and
`ETERNYX_CONTROL_PLANE_TENANT`, defaulting to the local operator. It is not a
caller supplied label for an action: the control plane reads, it never acts.

## What it refuses

The control plane is a reader, and it holds three lines.

It never opens a store that is not already present on disk. A status request
therefore cannot create an empty database, and a subsystem that is configured
but absent is reported as `CONTROL_PLANE_STORE_MISSING` rather than quietly
materialising as a fresh, empty, healthy-looking store.

It never relaxes a mode. Each store is opened in exactly the mode its own
review CLI uses: `offline-review`, `offline-rehearsal` or `local-rehearsal`.

It never hides a failure. Every subsystem appears in the output whether or not
it could be opened, and a subsystem whose hash chain no longer recomputes
degrades the whole surface with `CONTROL_PLANE_CHAIN_INVALID` and the exact
sequence number where the chain broke. A store opened with a scope that does
not match its own reports `CONTROL_PLANE_SCOPE_MISMATCH` rather than pretending
that it holds nothing.

## In the workspace

The local workspace serves the same status at `POST /api/status`, behind the
same origin and token guard as every other write-shaped route. A workspace
without a control plane answers `CONTROL_PLANE_DISABLED` instead of inventing
one.

## What this does not close

The control plane reads the local single-host stores; it does not unify them,
and each subsystem still keeps its own database, its own chain and its own
principal scope. There is no cross-store atomicity, no distributed transaction
and no single chain that covers every subsystem, so a finding in one store and
a finding in another are two findings rather than one incident. The surface
reports what it can see: a subsystem that keeps its state somewhere else, such
as the in-process sandbox, the adversarial guard or the connector transport,
does not appear here at all. Verification proves that a chain recomputes; it
does not prove that the chain is complete, that its key was rotated, or that
the writer was authorised.
