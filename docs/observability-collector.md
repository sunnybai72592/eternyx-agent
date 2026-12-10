# The observability collector

A supervised, fenced writer that keeps the service objectives current.

## The gap

The objectives were declared in Phase S, derived from the stores that own
their facts in Phase U, and given a freshness rule in Phase T so that a
quiet signal is reported as stale rather than as a pass. All three were
about the arithmetic. None of them was about the clock.

Nothing in this repository ever ran the measurement loop on a schedule.
`npm run measure:loop` swept once and stopped, and the operator had to ask
the system how it was doing. The objectives therefore went stale the moment
nobody was watching, and the design answered that by calling the objective
stale — honest, and useless. A system that measures itself only when
somebody asks has objectives that are wrong by default.

## What the collector is

`src/observability-collector.mjs` writes the measurements that keep the
objectives current. It has three properties the measurement loop did not.

**It is supervised.** The lease is renewed before every sweep, not after.
A collector whose renewal failed has been fenced out: another host took the
work over and moved the fence up. A fenced-out collector stops writing. It
does not write one last measurement "because it had the data", because a
measurement written by a host that no longer holds the work is a
measurement from the past pretending to be the present.

**It is fenced.** The collector claims a work item in the hosted execution
store under a verified principal. The tenant of the collector is the tenant
the principal signed and never a caller's label; a collector for another
tenant is refused with `COLLECTOR_TENANT_MISMATCH` rather than being
allowed to write silently somewhere else. A second collector is refused
while the lease is live (`HOSTED_WORK_ALREADY_LEASED`), and a takeover
after an expired lease moves the fence up.

**It is attributable.** Every measurement the collector writes is stamped
with the host, the work item and the fence that wrote it:

```json
{
  "source": "system-telemetry",
  "subsystem": "mission-runner",
  "collector": { "hostId": "collector-host-a", "workId": "observability-collector", "fence": 1, "at": 1750000000000 }
}
```

The stamp is what makes the fence mean something. The continuity audit
reads the measurements back with their stamps and reports every measurement
whose fence is lower than the highest fence already recorded at that
moment. Such a measurement is a write from a stale writer.

The audit is a reader. It never deletes a stale measurement and never
repairs the store: a write from a fenced-out writer is evidence that the
fencing failed, and erasing it would erase the evidence.

## What it never does

The collector measures through the system telemetry, exactly as the loop
did, and records exactly what the telemetry derived. It never invents a
measurement. It never records a placeholder for an objective it could not
measure, so an objective whose subsystem cannot be read stays unmeasured
and the silence stays visible as silence. A failed sweep is counted and
reported; it does not take the collector down.

## The operator surface

```
node src/observability-collector-cli.mjs run --sweeps 3
node src/observability-collector-cli.mjs status
node src/observability-collector-cli.mjs audit
```

The stores, the signing key and the principal token come from the
environment, never from the command line, so a shell history and a process
listing do not carry the key or the token:

| Variable | Meaning |
| --- | --- |
| `ETERNYX_OBSERVABILITY_PATH` | path of the observability store |
| `ETERNYX_HOSTED_STORE` | path of the hosted execution store |
| `ETERNYX_HOSTED_KEY` | hex of the principal signing key |
| `ETERNYX_HOSTED_TOKEN` | a signed principal token |

The subsystem stores the telemetry reads are the ones the telemetry already
reads: `ETERNYX_QUEUE_PATH`, `ETERNYX_INFERENCE_GATEWAY_PATH`,
`ETERNYX_HOSTED_LEASE_PATH`, `ETERNYX_AUDIT_CHAIN_PATH` and
`ETERNYX_COST_LEDGER_PATH`.

## The release gate

The check is `a-supervised-collector-keeps-the-objectives-current`. It runs
the collector against real stores: it claims the work item, writes the
objectives it measured, every measurement names the writer that produced
it, a second collector is refused while the lease is live, a collector for
another tenant is refused, and the continuity audit sees a clean history.

`npm run collector` runs the same collector from a shell.

## What this does not close

The collector runs as a process on one machine against one filesystem. It is
not installed as a system service, there is no scheduler that restarts it,
no watchdog that notices the process died and no deployment that runs it on
more than one host. The supervised property is enforced by the protocol
itself — a fenced-out collector stops writing — and not by an external
supervisor that brings it back.

The continuity audit is read from the store on demand and does not watch the
store continuously.

The collector writes only to a local SQLite observability store. No network
partition, no clock skew between hosts, no replicated store and no database
failover were exercised. No hosted platform was exercised, and no external
action of any kind was taken.
