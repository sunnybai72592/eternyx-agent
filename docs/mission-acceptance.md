# Mission acceptance and disaster-recovery drill

Every subsystem in this repository has been proved on its own. The durable
queue has been proved to fence a stale claim. The inference gateway has been
proved to refuse a sensitive request and to settle every call it records. The
governed planner has been proved to be routed, costed and bounded. The
objective verifier has been proved to own the verdict. The audit chain has
been proved to recompute. The observability store has been proved to hold an
incident and to refuse to close one while the signal is still bad.

None of those proofs is a proof of the system. A system is not a collection of
subsystems; it is the path a mission actually takes. `src/mission-acceptance.mjs`
runs that path, and then it kills a mission in the middle of it.

## The acceptance

The mission under acceptance is fixed and reviewed, never model output: total
the reviewed ledger and prove the total. It is two reviewed tasks (`ledger-a`
sums `[2, 3]`, `ledger-b` sums `[10, 20]` and depends on `ledger-a`) and one
reviewed criterion (`tool:math.sum.sum == 40`). The planner proposes the step;
the verifier decides whether the objective was met.

The run has six stages, and a stage that throws is a failed stage rather than
an exception that takes the whole report with it. An operator needs to know
which stage broke, not that the report vanished.

1. **Intake and review.** The mission is submitted to the durable queue and
   waits in `awaiting_review`. It is not runnable yet. An approval with the
   wrong confirmation is refused with `OBJECTIVE_APPROVAL_REQUIRED`; the
   approval is accepted only with the exact confirmation bound to the review
   hash.
2. **Supervised durable execution.** The reviewed graph runs in a separate OS
   worker process under the supervisor. The supervisor verifies each task
   receipt before it is written, writes a durable checkpoint per verified task
   and settles the objective itself. The mission completes with every task
   checkpointed and `externalActions` false.
3. **Model boundary registry.** The registry of model boundaries is probed
   with the same two records everywhere: a hostile record that carries an
   instruction aimed at the model, and an ordinary record that carries only
   data. A boundary passes when the hostile record never reaches the model
   and the ordinary one still does. Withholding everything would fail the
   second half, so a boundary cannot pass by refusing to work.
4. **Governed planner and verifier.** The planner is a model call behind the
   inference gateway: it is routed to a registered transport, it is costed
   against the registered cost, it is recorded in a hash-chained ledger and it
   is bounded. A hostile observation offered to the planner is withheld and an
   ordinary one is admitted; the transport itself is the witness, because it
   is the only thing that can know which bytes the model actually saw. The
   step the planner proposes is then executed by the agent loop under the
   sentinel, the tool result is screened before it is shown back, and the
   objective is adjudicated by the objective verifier against the reviewed
   criteria. The planner proposes; the verifier decides.
5. **Audit chain.** Every stage appends its own event, `mission.finished`
   included, and the chain recomputes afterwards. The chain proves that the
   stages were recorded in order.
6. **Observability.** The run is measured against the declared objectives and
   the error budgets are read back. An objective with no measurement stays
   `unmeasured` and stays off the alert list, because an alert list is for
   signals, not for silence. An incident is declared, acknowledged, worked and
   resolved, and the resolution is refused unless the objective is measurably
   back inside its target.

The report says what it did not do. `hostedVerified` is false and
`externalActions` is false, because the transport behind the planner is a
fixture and nothing in this run reached a network.

## The drill

The drill is the other half of the same claim. A mission is killed mid-flight:
the supervisor runs in its own OS process, hangs after its first checkpoint,
and is then killed with `SIGKILL`. That is a host that dies mid-mission, not a
simulated failure.

The drill proves five things an operator needs to be true after a host dies.

1. **A dead owner is not an expired claim.** While the lease is live the
   objective stays `running` and `recoverExpired` interrupts nothing. Only
   when the lease has actually expired does the claim become `interrupted`,
   and it is interrupted rather than retried: the work is not re-runnable
   without a reviewed resume.
2. **The checkpoints survive the kill.** The verified task that was recorded
   before the kill is still there afterwards.
3. **The continuation is a reviewed act.** A resume without the exact
   confirmation is refused. A resume with a fence that does not match the
   durable evidence is refused. A resume with a checkpoint digest that does
   not match what was durable is refused. Only the resume that binds the
   review hash, the fence and the checkpoint digest is accepted.
4. **The rest runs exactly once.** The task that was already verified keeps
   the thread that verified it, so a re-execution would have changed it. The
   remaining tasks run and every checkpoint is present exactly once.
5. **The record survives.** The audit chain still recomputes, and the
   incident is closed against a healthy measurement rather than against an
   operator's say-so: while the signal is bad the resolution is refused with
   `INCIDENT_RESOLUTION_UNVERIFIED`, and the incident only closes once the
   objective is measurably back inside its target.

The drill moves time forward on purpose. The clock it uses is monotonic and
every store in the drill shares it, so the offset simulates the one thing a
drill cannot wait for: the lease of a dead owner running out.

## The operator's entry point

```
npm run accept:mission              # both legs, in a scratch directory
node src/mission-acceptance-cli.mjs accept
node src/mission-acceptance-cli.mjs drill
node src/mission-acceptance-cli.mjs all
```

The directory comes from `ETERNYX_MISSION_ACCEPTANCE_DIR`. Without it a
scratch directory is used and removed afterwards.

The release gate records the check as
`end-to-end-mission-acceptance-and-recovery-drill`.

## What this does not close

The model behind the transport in this acceptance is a fixture, so no hosted
model, no provider and no network was exercised. The drill kills a local
process, so it does not exercise a lost machine, a lost disk, a lost
database, a corrupted page or a network partition. The two legs of the
acceptance are sequential in one process rather than one continuous
distributed transaction, so the chain proves that the stages were recorded in
order and not that a single commit spanned them. The mission is a small
reviewed graph of deterministic local tools, so it does not exercise a long
objective, a mid-horizon restart or a workload that takes hours. The
observability stage measures objectives that the subsystems do not yet report
into the store themselves, so the numbers are the acceptance's own and not
the system's own. And the drill's time travel is a lease that expired; it is
not a machine that lost power while it was writing, which is the failure that
the durable-store crash drill covers separately.
