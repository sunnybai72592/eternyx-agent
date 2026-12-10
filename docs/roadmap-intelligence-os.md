# The Eternyx Road to the Autonomous Operating System of Intelligence

This document is the agreed programme plan. It records where the system stands,
the strategic bets, the phase sequence, the decision gates, the metrics that
decide whether the programme is working, and what the programme deliberately
refuses to build. It is a decision document, not a promise: every claim in it
must end in a runnable gate.

## The vision

ETERNYX is one system in which every intelligence, model, agent, alias and bot
works smoothly, reliably and autonomously, connected as an ecosystem that never
leaves a user disappointed: a timeless, premium, superintelligent operating
platform where a stated task is finished.

## Where the system stands

The substrate already exists. 295 modules, 235 test files, 196 documents,
2,033 tests, and six consolidation objectives merged to `main`: complete
unification (identity, mission lifecycle, audit correlation, cost accounting),
a governed planner driven by a real approved model, automatic boundary
registration, authenticated tenant isolation with durable cross-host execution,
live observability, and a real multi-step business mission whose outcome is
verified by an independent adjudicator.

What is not yet true is the *proof surface*. The remaining gaps are not "we
lacked the code" gaps; they are "we have not demonstrated this against reality"
gaps.

| Vision promise | Current state | Evidence |
| --- | --- | --- |
| Everything in one ecosystem | One identity, one ledger, one audit chain | Phases A, W |
| Feels superintelligent | Steps are operator-written, not model-chosen | `modelCalls: 0` in Phase AB |
| Task done, never disappointed | One mission shape verified; arbitrary missions unproven | `docs/business-acceptance.md` |
| Works anywhere | Hosted path exists but is never exercised against a hosted platform | `docs/hosted-migration.md` |
| Timeless, premium | No product surface, no service objective, no on-call reality | `docs/release-evidence.md` |
| Can do anything | Bounded tools; no general computer, browser or terminal; egress loopback-only | `SECURITY.md` Article XIX |
| Autonomous | Single-host scheduler; no cross-host L5 coordination | `docs/blueprint-status.md` |

## The governing principle

> No capability ships without an adversarial, independently verified
> demonstration that it works on a system we did not control, for a task we did
> not script.

This replaces "we built it" with "it survived contact." Every phase must
answer: who tried to break this, what did they try, and what did the system do?

## Three strategic bets

1. **Earned Autonomy** (the moat). The system chooses its own steps, and its
   business outcome is verified by an independent adjudicator against truth it
   did not derive from itself.
2. **Reality Binding** (the credibility). Hosted platform, real network egress,
   real credentials, real browser and terminal, real failure, exercised
   continuously rather than rehearsed.
3. **Guaranteed Experience** (the retention). Every user request ends in a
   definitive, provable outcome: done, or failed with a reason and a next
   action. Never ambiguous.

All three are kept. The programme changes emphasis, never removes one.

## Roadmap

### Phase AC — The model chooses the mission plan (Bet A, 3–4 weeks)

Extend Phase AB from a scripted graph to a model-generated graph. The planner
proposes steps; a static analyser checks every proposed tool call against the
boundary registry before execution; a critic pass proposes a repair plan; the
adjudicator still scores the business truth independently.

Acceptance: the same eight-step register reconciliation, with a model-authored
graph; the drift control still returns `not_verified`; an adversarial plan
(a wrong tool, a tool absent from the registry, an instruction injected inside
register content) is refused.

Decision: whether the model plans goals before tools, or tools before the
model. Recommendation: the model plans goals, the tool selector proposes
calls, the analyser arbitrates.

### Phase AD — Hosted reality (Bet B, 4–6 weeks)

Apply the PostgreSQL candidate (`db/supervised-candidate.sql`) to a real hosted
database with real authentication, row-level security, migrations, backups and
point-in-time recovery. Then run the same Phase Z and Phase AB suites against
the hosted database. No new features, only the same guarantees proven on
foreign infrastructure.

Acceptance: hosted tenant isolation proved by a cross-tenant attack test that
is attempted rather than simulated; a backup and restore drill that restores a
mission mid-flight and resumes it.

Decision: vendor. Recommendation: keep the Postgres-compatible abstraction,
provision one managed Postgres now, defer multi-cloud.

### Phase AE — Universal action surface (Bet B, 6–8 weeks)

Close `SECURITY.md` Article XIX: operating-system sandboxing, CPU, memory and
pid limits, a real pseudo-terminal, headless browser as a governed tool, and
credentialed outbound egress with per-origin allowlists and rate limits. Every
external action carries a derived idempotency key, a receipt and an audit
entry, and an `externalActions: true` variant of the business acceptance, so
the first time the system touches the outside world, the acceptance already
exists and is already adversarial.

Decision: sandbox technology, and whether public egress ships before browser
automation. Recommendation: egress first (smaller, larger value), browser
second.

### Phase AF — Autonomy at L5, honestly bounded (Bets A and B, 6–8 weeks)

Cross-host mandate scheduler: multiple supervisors, a shared durable lease,
distributed slot arbitration, duplicate-action prevention, safe unattended
resume, and escalation to a human when a mission leaves its mandate. The
escalations are the product: a system that knows when to ask is what "never
disappointed" means.

Decision: escalation channel (chat, email, webhook) and whether autonomous
external action is permitted without per-mission approval.

### Phase AG — The experience layer (Bet C, 8–10 weeks)

The point where this becomes a platform rather than a library: one console
where a user states a goal in natural language, watches the mission form, sees
live progress and cost, receives a definitive outcome with its evidence, and can
ask "why did you do that" and get an answer from the audit chain. Plus
conversational memory, proactive re-engagement on stale mandates, and an
expectation contract: at intake the system states in plain language what it will
attempt, what "done" means, and what it will ask for.

Decision: web or command-line and API first. Recommendation: the web console is
the flagship, the command line stays the operator and acceptance surface.

### Phase AH — Continuous adversarial assurance (Bet C, continuous)

The quality moat is not a feature but a schedule: nightly fuzzing of the
boundary registry, hostile-mission red-team runs, drift detection on model
behaviour, regression gates on every objective, and a public honesty ledger in
which every known limitation is published and every claim is tied to a runnable
gate. Timelessness is the property of a system whose claims cannot silently rot.

## Sequencing and decision gates

```
AC (model plans)  ──┐
                   ├─→ AE (universal action) ─→ AF (L5 autonomy) ─→ AG (experience) ─→ AH (continuous)
AD (hosted reality)┘
```

- AC and AD run in parallel, with different owners. AD is the long pole and
  starts first even though AC is the more visible work.
- AE gates AF: autonomy must not be granted over an unsandboxed, egress-limited
  surface.
- AF gates AG: do not ship a console for autonomous action before the action is
  safe.
- AG and AH run indefinitely.

Gate between phases, unchanged from Phases A to AB and now applied to reality
rather than to code: every phase adds a named release-gate check, includes a
negative control that must fail, states "What this does not close", and passes
CI.

## Metrics that decide whether this is working

| Dimension | Metric | Target |
| --- | --- | --- |
| Autonomy | Missions whose plan is model-authored | 100% by AC |
| Trust | Missions ending `verified` without human intervention | above 90% by AF |
| Honesty | False-positive `verified` verdicts in adversarial runs | 0 |
| Completion | User requests ending in a definitive outcome, not "pending" | above 99% by AG |
| Reachability | Minutes to reproduce a hosted mission end to end | under 15 by AD |
| Durability | Missions surviving host loss with zero lost verified steps | 100% |
| Capability | External actions with a verified receipt and an audit entry | 100% |
| Latency | Time to definitive outcome, p95 | under 10 minutes for routine missions |

The false-positive metric matters most. A platform that is right 70% of the
time and honest about the other 30% will never disappoint a serious user. One
that is wrong 2% of the time and hides it will.

## What we deliberately do not build

No unbounded autonomous external action without a mandate. No capability without
a negative control. No claim without a runnable gate. No second database
engine. No multi-cloud until single-cloud hosting is proven. No console feature
that the audit chain cannot explain.

## The first step

Phase AC and Phase AD start in parallel, with AD provisioned first because it
is the long pole.

**Step one, in order:**

1. Record this plan (this document) and the agreed phase sequence in
   `docs/blueprint-status.md`.
2. Create the Phase AC branch from `origin/main`.
3. Provision the hosted Postgres for Phase AD and record the connection
   boundary as operator state, never as request data.
4. Build the Phase AC acceptance: a model-authored graph, a boundary analyser
   that refuses an undeclared tool, an injected-instruction refusal, and a
   drift control that still returns `not_verified`.

Step one completes when the Phase AC branch carries a runnable acceptance and
the hosted database is provisioned and reachable from a rehearsal script that
does not touch production data.
