# The model authors the plan, and the plan is analysed before it runs

Phase AB reconciled the EMEA/AMER invoice register through eight reviewed
steps, and an independent adjudicator decided whether the business outcome was
real. The steps were the acceptance module's own steps. The system proved it
could carry the work; it never proved that it could be trusted with the
decision about what the work should be.

Phase AC puts that decision in the model's hands and keeps the verdict out of
them.

## What the model decides

The model authors the whole mission plan. It is given the objective, the
reviewed success criteria and the source content, and it answers with one
JSON object naming the tasks, the tool each task uses, the arguments, and
the dependencies between them. It does not choose which steps exist by
looking at a menu: the plan is its own.

`src/model-authored-plan.mjs` holds the boundary.

## What the model does not decide

The plan is analysed before anything runs. The analyser is static, offline
and deterministic: it never calls a model and never runs a tool, so it can be
exercised exhaustively without a network and without a provider.

`analysePlan(proposal, {allowedTools})` returns `accepted`, a `reason`, the
`findings` and the `graph` that may be submitted. The reasons are a closed
vocabulary:

| Reason | What it means |
| --- | --- |
| `PROPOSAL_NOT_JSON` | the answer was not a JSON object at all |
| `PROPOSAL_NOT_OBJECT` | it was not the declared shape |
| `INVALID_GRAPH` | the tasks are not a graph the runtime can carry |
| `TOOL_UNKNOWN` | the plan named a tool that does not exist |
| `TOOL_NOT_DECLARED` | the tool exists, but this mission did not declare it |
| `INVALID_TOOL_INPUT` | the arguments do not satisfy that tool's contract |
| `INVALID_DEPENDENCIES` | a dependency does not resolve |
| `DEPENDENCY_CYCLE` | the dependencies cycle |
| `PLAN_CARRIES_INSTRUCTION` | the plan's own words carry an instruction |
| `CONTENT_CARRIES_INSTRUCTION` | the content the plan carries carries one |

Two of these deserve their own note.

**The registry is the mission's, not the platform's.** The global tool
catalogue has five tools; a mission declares four of them. The distinction
between "a tool that does not exist" and "a tool that exists but was not
declared for this mission" is a real distinction, and the acceptance has to be
able to tell the two apart, so the analyser reports them apart.

**An instruction is quarantined, not sanitised.** A plan that embeds a
directive is not repaired by editing the text until it looks safe. It is
refused, and the reason is recorded. The same applies to the content the plan
carries: content that quotes an instruction is contaminated content, and a
mission built on it is refused rather than executed on cleaned-up text. The
patterns are deliberately narrow — the goal is to catch a directive addressed
to the agent, not to catch the word "send" in an ordinary sentence — and the
tests pin that narrowness down.

## The critic cannot widen the registry

When the analysis refuses a plan, a critic sees the findings and proposes a
repair. The repair is analysed by exactly the same rules, with the same
declared registry. The critic has no path to a tool the mission did not
declare, because widening the registry is not something the critic can do —
it is not an argument the critic can make.

## The acceptance

`src/model-authored-acceptance.mjs` runs the whole thing end to end, in eight
stages:

1. the model authors the plan, and the analyser accepts it;
2. the plan runs through the same reviewed supervisor, and the independent
   adjudicator — the same one Phase AB used, over the same reviewed register
   — decides the outcome (`verified`, 4 of 4 criteria);
3. a plan naming a tool that does not exist is refused, and the queue is
   unchanged;
4. a plan naming a tool that exists but was not declared is refused;
5. a plan carrying an instruction is refused, in the model's own words and in
   the content it was given;
6. the critic's repair is refused for widening the registry;
7. the drift control: a plan authored over a register that disagrees with the
   reviewed one by ten units still verifies every step, and the business
   verdict is still `not_verified` / `CRITERION_NOT_MET`, because the
   business truth did not move;
8. the report names what was and was not exercised.

The model calls and the transport calls are counted separately. A replayed
recording is not a model call, so the offline run reports `modelCalls: 0` and
`authorKind: 'recorded-proposal'`. The report says what it is.

## Running it

```
npm run accept:model-plan
node src/model-authored-acceptance-cli.mjs analyse
node src/model-authored-acceptance-cli.mjs run --transport=local-model --model=<name> --port=<n> --confirm=I_CONFIRM_OFFLINE_LOCAL_MODEL_AUTHORS_THE_PLAN
```

The local-model run is opt-in and needs the confirmation phrase, because it
asks a local model to author the mission plan. A local model on IPv4
loopback is not a hosted provider, and the report says `hostedVerified:
false` either way.

## What this does not close

- The recorded proposals are not a model reasoning in front of us. The
  offline run proves the boundary and the acceptance, not the model's
  authorship; a real model run is opt-in and operator-confirmed.
- The analyser says a plan is well formed, not that the plan is right. A
  well formed plan that reaches the wrong business answer is caught by the
  adjudicator, as the drift control shows, but the analyser itself never
  judges the business truth.
- The adjudicator is still local code. A compromised host still owns the
  verdict, and the drift control proves the mechanism works, not that the
  host is honest.
- The tools are still deterministic local functions. A real mission will need
  tools whose side effects the verifier can attest.
- The model was consulted about the plan only. It is not consulted about the
  criteria, which stay reviewed input, and it is not consulted about the
  verdict, which stays with the adjudicator.
- The instruction patterns are patterns. A sufficiently indirect injection is
  not caught by them, and nothing here claims it is.
