# Measurement freshness: the objectives are current, not stale

Phase U made each objective a derivation from the store that owns the facts
behind it, so the numbers in the observability store became the system's own
numbers instead of the acceptance's own numbers. That left the second half
of the problem untouched, and it is the same shape as the first one: nothing
was keeping those numbers current.

A store that holds one measurement from yesterday and a store that holds a
measurement from a second ago were indistinguishable. Both said "within
objective", both had a full error budget, and neither was on the alert list.
A system that had stopped reporting — because the process died, because the
store was unreachable, because nobody called the measurement — looked exactly
like a system that was reporting perfectly. The alert list stayed silent,
because nothing was burning: the signal had simply gone quiet.

That is the failure this phase closes. It has three parts.

## Freshness is a fact, not a feeling

The budget of an objective now carries the moment its newest measurement was
taken, how old that measurement is, and whether it has aged out of the
window the objective applies to. The state of an objective is one of four:

| state | meaning |
| --- | --- |
| `unmeasured` | the objective has never been measured. Nothing is known. |
| `stale` | the objective was measured, but the newest measurement has aged out of the window. The signal has gone quiet. |
| `within-objective` | there are fresh measurements and they are inside the objective. |
| `breached` | there are fresh measurements and at least one of them is outside the objective. |

`stale` is deliberately not `unmeasured`. An objective that has never run and
an objective that ran yesterday and has not run since are different facts, and
the operator needs to tell them apart: the first has never worked, the
second worked and then stopped.

`stale` is deliberately not `within-objective` either. The measurement is
real, and it was inside the objective when it was taken, but it says nothing
about now. Reporting it as a pass is how a system that stopped reporting
keeps looking healthy.

## A quiet signal is not an alarm

A stale objective is not on the alert list. Nothing is burning, and a system
that alerts on silence is a system nobody reads. But it is on the operator's
screen: `report()` carries a `stale` list naming each stale objective with
the moment of its last measurement and its age, and the control plane's
observability row counts them alongside the alerts and the incidents.

The rule is the one the observability store has had since it was written: an
incident may only be resolved when the signal that caused it is measurably
back inside its objective. That rule now has a second half. Closing an
incident against a measurement that has aged out of the window is refused
with `INCIDENT_RESOLUTION_STALE`, separately from the
`INCIDENT_RESOLUTION_UNVERIFIED` that means "there is no measurement at all".
The distinction matters: one is an absence of evidence and the other is
evidence that has expired.

## The loop that keeps them current

`src/measurement-loop.mjs` sweeps the telemetry on an interval and records
what it derived, so the objectives in the store stay inside their window.
It is the same measurement code the operator's own `measure` command uses, so
there is no second implementation of what a measurement is.

The loop is deliberately boring about failure, because a measurement loop
that dies is a measurement loop that reports nothing from then on:

- A sweep that throws is a **failed sweep**. It is counted, its reason is
  reported, and the loop keeps going. The failure is visible in the store
  anyway, because a failed sweep means the objectives stop being refreshed
  and the freshness rule turns them stale.
- The loop never invents a measurement. It records what the telemetry
  derived and nothing else, and it never records a placeholder for an
  objective it could not measure, so the silence stays silence.
- The loop is bounded. `run({count})` performs a fixed number of sweeps, and
  `maxSweeps` stops the scheduled loop after a number of sweeps.

The operator surface is `npm run measure:loop` (one sweep now) and
`node src/measurement-loop-cli.mjs run --interval <ms> --count <n>` (a
bounded run). The stores are named by the same environment variables the
telemetry uses.

## The budget objective reads its own subsystem

Phase U read the tenant's daily ceiling from the gateway and left the cost
ledger's own per-mission ceilings unwired, which was a mismatch: the
objective is declared against the `cost-ledger` subsystem. The ledger now
exposes `missions(scope)`, which lists every mission in the scope with its
ceiling beside what it reserved and settled, and the telemetry reads it. The
objective is one only when the tenant's daily ceiling holds **and** every
mission the ledger knows about is inside its own ceiling. A source that could
not be read is named in the detail rather than assumed, and a mission that is
over its ceiling is named by its id.

The observability store is now a subsystem of the control plane as well, so
the operator's single screen carries the objectives, the alerts, the stale
objectives and the incidents next to every other durable store.

## What this does not close

Freshness makes the numbers honest about their age. It does not make the
system healthy, and it does not close the gap between a rehearsal and a
deployment.

- **The window is the objective's own window, and it is long.** The mission
  success rate is measured over a day, so a system that stopped reporting is
  called stale only after a day of silence. A shorter window would catch it
  sooner and would forget more.
- **Nothing in the repository schedules the loop.** The loop exists and the
  CLI runs it, but a deployment has to run it — with a supervisor, with a
  restart policy, with a single owner — and none of that is here. Until
  something runs the loop, the objectives go stale and stay stale, which is
  honest but is not a measurement.
- **The loop runs in one process.** It is not fenced, it does not hold a
  lease, and two copies of it running at once would both write to the store.
  The measurements are append-only so nothing is lost, but the store would
  hold two series of measurements rather than one.
- **A failed sweep is visible but not explained.** The loop reports the
  reason of the failure and the store turns the objectives stale, but
  nothing links the two: an operator sees a stale objective and a failed
  sweep in two different places and has to join them by hand.
- **The cost ledger's own ceilings are now read, but the ledger's own
  integrity is not measured.** The budget objective says that every mission
  the ledger knows about is inside its ceiling; it does not say that the
  ledger's rows have not been tampered with, because the ledger has no
  hash-chained log to recompute.
- **Every store behind the numbers is a local rehearsal.** Nothing here
  proves that a hosted lease, gateway, ledger or audit chain report the same
  numbers, and no hosted model, provider or network was exercised.
