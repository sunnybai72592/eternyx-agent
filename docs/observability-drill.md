# Secrets of the night: what a failure looks like when nobody is watching

P6 asks for the thing an operator wants at three in the morning: a failure is
a page and not a silence. The criterion says it in one line — "logs, metrics
and traces on the paths that matter, with alerts that fire on the real
failure" — and names the proof: a drill that
**breaks the model provider and the database in turn** and shows
**the alert that fired and the trace that named the cause**.

This page is that drill and what it found.

## What the platform could already do

The metrics were real. Every objective the system declares — mission success,
queue dispatch latency, inference availability, lease exclusivity, audit
integrity, the daily spend ceiling — is derived from the store that owns the
facts behind it, and the numbers are recorded into a durable observability
store with an error budget and a burn rate on top.

The alerts were real too, and deliberately quiet. An objective with no
measurements is not an alert, because a system that alerts on silence is a
system nobody reads. That rule is right for a service level.

It was wrong for a watch.

A subsystem that was configured and can no longer be read is not "no news".
It is the loudest thing on the platform, because the objective it carried has
stopped reporting entirely. The telemetry says so — `the configured store is
not present on disk`, `the store could not be opened` — and then nobody hears
it, because the service-level alert list has nothing to say about an
objective it cannot measure.

There were no traces at all. When a model call failed, the numbers said that
model calls were failing and nothing said that the provider had refused the
connection.

## What the drill does

`src/observability-acceptance-drill.mjs` breaks three things for real, in one process,
against stores it created itself. It is offline, spends nothing and needs no
credential.

### The model provider breaks

The real hosted provider adapter is pointed at an endpoint whose transport
fails, so the call fails with the provider's own named refusal:
`HOSTED_PROVIDER_CONNECTION_ERROR`. The real inference gateway records the
failed call in its append-only event log. The real telemetry measures
`inference.availability` at zero. The real observability store raises a
critical alert with `OBJECTIVE_BREACHED`. The page that follows names the
cause, the subsystem and the trace id, and it is delivered through the real
channel transport.

### The database is tampered with

The durable record is written with a forged row — inserted directly into the
audit database, never signed, with a payload hash that does not match its
payload. The chain no longer recomputes, and it says exactly where it broke:
`PAYLOAD_HASH_MISMATCH` at entry 3. The telemetry measures `audit.integrity`
at zero, the alert fires, and the page names the sequence number where the
chain broke.

### The database is gone

The store that carries the lease is removed from the disk. Nothing measures
now, nothing raises a service-level alert, and the objective has gone quiet.
This is the failure that used to be invisible, and it is the reason the watch
exists: a configured subsystem that stopped reporting is a fault, so the
quiet becomes a page with the reason the telemetry gave.

The system was quiet while it was well, too. The drill measures and sweeps
before it breaks anything, and the alert list is empty and nothing is paged —
because a watch that pages all the time is a watch nobody reads. A subsystem
nobody configured is not paged, and a subsystem with no data yet is not
paged. Only a configured subsystem that stopped answering, and an objective
measured outside its target, are faults.

## The two new pieces

### `src/failure-trace.mjs` — the trace

A trace is the set of spans that belong to one failure. Each span names the
subsystem it happened in, whether it ended in an error, and — when it did —
the code that named the cause. The store is SQLite, append-only, and
hash-chained: a span is written when it opens and closed by a new row rather
than by editing the old one, and `verify()` recomputes the chain so a trace
that has been edited does not verify.

The cause is a code and a subsystem, never a value. A trace that carried the
failing payload would carry whatever was in it.

### `src/failure-watch.mjs` — the watch

The watch records the measurements, reads the alert list and decides what is
a fault:

* **a breach is a page** — an objective measured outside its target, with
  the cause the caller attaches to it. Only the caller knows which failure
  produced the measurement: the objective says that model calls are failing,
  and only the model path can say that the provider refused the connection.
* **a silence is a page too** — an objective whose configured store cannot be
  read, with the reason the telemetry gave.
* **a fault is paged once** — a watch that sweeps every minute must not send
  the same page every minute, so the repeats are counted and not sent.

Each page carries a trace id, and the trace is the reason the page can say
what broke instead of only that something did.

## What the drill proves, and how it fails if it cannot

Every control is a boolean in `src/observability-acceptance-drill.mjs` and every one of
them has to be true:

* the provider failure was named, the gateway recorded the failed call, and
  the gateway's own log carries the reason;
* the objective was measured as a failure and the alert fired with
  `OBJECTIVE_BREACHED` and a critical severity;
* the trace named the cause, and the page named the cause and the trace id;
* the forged row was detected and the chain named the entry where it broke;
* the vanished store went quiet, raised no service-level alert, and was
  paged anyway with the reason it went quiet;
* the watch paged no noise, suppressed the repeat of a fault that was still
  the same fault, and left the trace and incident chains verifiable;
* the pages were raised on the escalation surface, one per fault, each
  delivered, each carrying screened evidence, and the surface's own chain
  recomputes.

A page that cannot be delivered fails the drill. It is never turned into a
skip: a drill that could not prove the failure became a page closes no
limitation.

## What this does not close

What this does not close: this drill runs on one machine against stores it
created itself, so it breaks the rehearsal plane's databases and not the
hosted PostgreSQL — that is the host-database partition drill's job and it
stays a named boundary. The page is delivered to a stubbed webhook and not to
a pager service, and the escalation surface that carries it is a local file
rather than the hosted queue. The page body is raised on the escalation
surface, so it carries the surface's own screening verdict on every piece of
evidence and the surface's own chain, but a page the surface accepted is
still not proof that a human read it. There is no OpenTelemetry
exporter and no trace propagation between processes: the trace is a durable
local record of the spans of one failure. The logs that are read are the
gateway's own append-only event log and the observability incident chain, not
a central log aggregator. And nothing here closes an incident, because
closing one is a decision a human makes.

The gate row in `docs/deployment-readiness.md` therefore stays **open**: the
failure is a page and the trace names the cause, on this machine, in this
process. A deployment that pages a human at three in the morning, with the
hosted database broken and the page delivered to a real pager, is still to be
shown.
