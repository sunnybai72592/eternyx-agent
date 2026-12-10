# System telemetry: the subsystems report their own numbers

Phase S declared six service objectives and Phase T proved that a mission can
be accepted end to end. Both left the same hole open, and Phase T named it
in its own words: *the observability stage measures objectives that the
subsystems do not yet report into the store themselves, so those numbers are
the acceptance's own and not the system's own.*

That hole was a measurement gap with a specific shape. The objectives were
named against subsystems — the queue, the gateway, the lease, the audit chain
— but the numbers that landed in the observability store were computed by
the thing that was being measured. The acceptance knew it had succeeded, so
it recorded a success rate of one. The acceptance had just recomputed the
chain, so it recorded an integrity of one. What the store proved was that the
acceptance could count, not that the system could be measured.

`src/system-telemetry.mjs` closes that gap in the only honest way available:
each objective is derived from the store that owns the facts behind it.

## The rule

A measurement belongs to the subsystem that owns its facts.

- The **queue** reports `mission.success-rate` and `queue.dispatch-latency`,
  because the queue is the only thing that knows which objectives completed,
  which failed, and when an objective was approved and when it was dispatched.
- The **gateway** reports `inference.availability` and
  `budget.daily-ceiling`, because the gateway is the only thing that knows
  which calls reached a transport, which were refused by a governance rule,
  and what the tenant spent today.
- The **lease** reports `lease.exclusivity`, because exclusivity is not a flag
  the lease keeps: it is a property of the sequence of its own events.
- The **audit chain** reports `audit.integrity`, because the chain is the only
  thing that can say whether it still recomputes.

## The three refusals

The telemetry is not allowed to guess, and the module says so in code.

**An unreadable subsystem is unmeasured, with a reason.** A store that is not
configured, a store that is configured but absent from disk, a store that
cannot be opened, a store that cannot be read and a scope the store was never
opened for are all facts about the world. Each produces an *unmeasured*
objective with the reason attached and a `null` value. None of them produces a
number.

**An objective with no samples stays silent.** The mission success rate is
`completed / (completed + failed)`. An objective that was cancelled, expired
or interrupted has neither succeeded nor failed: it was withdrawn, and
counting a deliberate cancellation as an outage would make an operator's
correct decision look like a failure. Those objectives are reported in the
detail. When no objective has reached a terminal outcome at all, the
objective is unmeasured rather than zero — a system that has not run is not a
system that has failed.

**Silence is never filled in.** `recordSystemMeasurements` writes only the
measured objectives. An unmeasured objective is returned as unmeasured and
never written, so the store's own silence stays visible as silence. A
placeholder would look exactly like a passing measurement, and the alert list
would then treat it as a signal.

The two refusals are the point. A telemetry layer that fills gaps is worse
than no telemetry layer, because it converts the absence of evidence into
evidence of health.

## What each number means

- **`mission.success-rate`** — `completed / (completed + failed)` over the
  scope's objectives. The detail carries the completed, failed and withdrawn
  counts.
- **`queue.dispatch-latency`** — the **worst observed** latency between an
  objective's approval and its dispatch, in milliseconds. The objective is an
  at-most ceiling, and the only value that can breach a ceiling is the slowest
  one; a mean would hide exactly the case the objective exists to catch. The
  queue now carries the two timestamps it was missing (`approved_at` and
  `dispatched_at`, schema 6), and a resumed objective is measured from the
  approval that resumed it.
- **`inference.availability`** — `settled / (settled + failed)`. A call
  refused by a governance rule never reached a transport, so it is not an
  outage and is not counted against the availability. The gateway exposes
  this as `summary()`, so nobody has to page through the call log to learn it.
- **`lease.exclusivity`** — `1 - violations / acquisitions`, where a
  violation is an acquisition granted while the previous holder's lease was
  still live, a fence that did not increase, or a renewal by a fenced-out
  holder. The lease's own enforcement makes violations hard to produce, which
  is the point: the number is derived from the event log rather than
  asserted.
- **`audit.integrity`** — `1` when the chain recomputes and `0` when it does
  not, with the break point and reason in the detail.
- **`budget.daily-ceiling`** — `1` while the tenant's spend is inside the
  daily ceiling and `0` when it is not, with both numbers in the detail.

## The operator surface

```
ETERNYX_QUEUE_PATH=… ETERNYX_INFERENCE_GATEWAY_PATH=… \
ETERNYX_HOSTED_LEASE_PATH=… ETERNYX_AUDIT_CHAIN_PATH=… \
ETERNYX_OBSERVABILITY_PATH=… npm run telemetry -- measure
```

`measure` reports every objective without writing anything. `record` reports
every objective, records the measured ones into the observability store and
reports what is on fire. `status` reports the objectives, the error budgets
and the alerts already in the store. The audit chain needs its signing key to
be read, so `ETERNYX_AUDIT_KEY` is taken as a hexadecimal string; without it
the audit objective is unmeasured with the reason, not a guess.

The module is a reader of the subsystems it measures. It opens each of them
in the operator's own review mode, closes it again, refuses to open one that
is not already on disk, and never relaxes a mode or writes to a subsystem
store. The one store it does create is the sink it writes into: the
observability store is created when it is configured and missing, because a
measurement that cannot be written anywhere is not a measurement.

## The acceptance now measures the system

The observability stage of the mission acceptance no longer records the
acceptance's own arithmetic. It calls the telemetry, which reads the
acceptance's own queue, gateway and audit chain, and records what it
derives. The acceptance's own report now carries the budgets for the five
objectives the acceptance actually touches, and it names the sixth
(`lease.exclusivity`) as unmeasured with the reason, because there is no
lease store in that run. The stage still refuses to close an incident while
its signal is bad, and the incident still closes only against a healthy
measurement.

The release gate records the new check as
`subsystems-report-their-own-measurements`. It builds a real queue with a
completed objective, a real gateway with a settled call, a real lease and a
real audit chain, measures them through the telemetry, records them into a
real observability store, and proves that a store that cannot be read leaves
its objective unmeasured while the objectives that can be read are still
measured.

## What this does not close

The telemetry reports what the subsystems know; it does not make the
subsystems better, and it does not close the gap between a rehearsal and a
deployment.

- **The measurements are rehearsal measurements.** Every store is a local
  SQLite file in this repository. Nothing here proves that a hosted
  PostgreSQL lease, a hosted gateway or a hosted audit chain report the same
  numbers, because no hosted store was exercised.
- **The queue's success rate counts only the terminal states it knows.** An
  objective that is still `running` or `approved` is not counted at all, so a
  mission that is in flight is invisible to the rate rather than visible as
  pending. There is no attempt-rate denominator and no in-flight objective in
  the detail.
- **The dispatch latency is a worst-case number over the objectives that
  carry the timestamps.** Objectives that predate the schema-6 migration keep
  a zero timestamp and are not sampled, so the reported worst case is the
  worst case among the measured objectives, not among all objectives ever
  submitted.
- **The lease exclusivity rate is computed from a local event log.** The
  local lease store cannot arbitrate between real hosts, so the exclusivity it
  proves is the exclusivity of one process against one file. It does not
  prove anything about a partition between two machines.
- **The budget objective is the gateway's tenant daily ceiling.** The cost
  ledger's own per-mission ceilings are not yet wired into the telemetry, so
  a mission that overruns its own ceiling without breaching the tenant's
  daily ceiling is not visible in this objective.
- **The audit integrity objective is one chain's integrity.** It says the
  chain recomputes; it does not say that every subsystem's state is covered
  by that chain, and the chain in this repository records mission events
  rather than every internal write.
- **The telemetry does not run on its own.** Nothing schedules it. The
  measurements land in the store when something calls `record`, so an
  operator who never calls it sees no measurements, and the objectives stay
  unmeasured rather than stale.
- **No hosted model, no provider and no network was exercised** by any of
  this. The gateway measurement is taken from a fixture transport.
