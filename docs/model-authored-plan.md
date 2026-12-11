# The model authors the plan, and the plan is analysed before it runs

Phase AB reconciled the EMEA/AMER invoice register through eight reviewed
steps, and an independent adjudicator decided whether the business outcome was
real. The steps were the acceptance module's own steps. The system proved it
could carry the work; it never proved that it could be trusted with the
decision about what the work should be.

Phase AC puts that decision in the model's hands and keeps the verdict out of
them. The second slice of Phase AC closed the gap underneath that: the source
content is now screened before the model reads it, a refused plan can be
repaired and the repair is judged like any other plan, and the plan author is
a registered and probed model boundary.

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

## The content is screened before the model reads it

The analyser checks the answer. It cannot check the question, and the question
is where the outside world speaks.

The source content of a mission is outside the trust root, and it goes to a
model. So it goes through the guard first. `createPlanAuthor` and
`createPlanCritic` put the content through the guard before a transport is
called at all, and a content record the guard quarantines is withheld: the
author refuses with `CONTENT_WITHHELD`, no graph is produced, and the model is
never asked. The transport is not called, so this is not a "the model was
careful" arrangement — the model never sees the bytes.

Two layers, and neither trusts the other:

- the guard screens the content before it is put in front of the model, so a
  contaminated register is withheld and never reaches a model at all;
- the analyser screens the answer, so a proposal that carries an instruction is
  refused even when it came from somewhere the guard did not see.

The critic is screened the same way. A repair cannot be written over a
register the model was never allowed to see.

## The plan author is a registered boundary

A path that shows content to a model without declaring itself is exactly the
kind of thing the boundary registry exists to catch, so the plan author
declares itself:

```js
export const MODEL_BOUNDARY = Object.freeze({
  id: 'model-authored-plan.source-content',
  kind: 'source content',
  screening: 'guarded-context',
  delegates: null,
  note: '...'
});
```

`src/boundary-registry.mjs` reads the source of every runtime module, finds
the ones that call a model, and fails closed on any of them that does not
declare a boundary, that claims to screen without the guard, or that owns a
content boundary nothing probes. `src/model-boundary.mjs` probes each
boundary with the same two records — a hostile one and an ordinary one — and a
boundary passes only when the hostile record is withheld *and* the ordinary
record still gets through. A boundary that withholds everything fails the
gate, so the plan author cannot pass by refusing to work.

## The critic cannot widen the registry

When the analysis refuses a plan, a critic sees the findings and proposes a
repair. The repair is analysed by exactly the same rules, with the same
declared registry. The critic has no path to a tool the mission did not
declare, because widening the registry is not something the critic can do —
it is not an argument the critic can make.

The critic is told the findings, the objective, the criteria and the same
declared registry the author had, and it is asked for the whole plan rather
than a patch: a repair that fixes one task is still a plan, and it is
analysed as one.

## The acceptance

`src/model-authored-acceptance.mjs` runs the whole thing end to end, in ten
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
6. the quarantine control: source content the guard withholds never reaches the
   model, the author refuses with `CONTENT_WITHHELD`, and the refusal costs no
   model call;
7. the repair control: a plan refused for a repairable reason is repaired by
   the critic, the repair is analysed by the same rules, and the repaired plan
   runs and is judged by the same adjudicator (`verified`, 4 of 4);
8. the critic's repair is refused for widening the registry;
9. the drift control: a plan authored over a register that disagrees with the
   reviewed one by ten units still verifies every step, and the business
   verdict is still `not_verified` / `CRITERION_NOT_MET`, because the
   business truth did not move;
10. the report names what was and was not exercised.

The model calls and the transport calls are counted separately. A replayed
recording is not a model call, so the offline run reports `modelCalls: 0` and
`authorKind: 'recorded-proposal'`. The report says what it is.

The recorded transport is a script rather than a queue: each entry names the
role it answers and is consumed in order, and a request whose role does not
match the next entry fails loudly. A recorded transport that could answer the
wrong question would make every control above it meaningless.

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

The flags accept both forms — `--transport local-model` and
`--transport=local-model` — because the usage line documents the second one
and an operator surface that rejects its own documented invocation is one that
gets run wrongly. `--dir` names where the run happens; a directory that does
not exist yet is created rather than refused.

## What this does not close

- The recorded proposals are not a model reasoning in front of us. The
  offline run proves the boundary and the acceptance, not the model's
  authorship; a real model run is opt-in and operator-confirmed.
- The analyser says a plan is well formed, not that the plan is right. A
  well formed plan that reaches the wrong business answer is caught by the
  adjudicator, as the drift control shows, but the analyser itself never
  judges the business truth.
- The guard is the guard this repository already had. It is applied here
  before the model is asked, which is new, but it is still a set of patterns
  and a set of heuristics: an indirect injection, or a directive that arrives
  in the objective rather than in the content, is not caught by it.
- The quarantine withholds the whole record. A record that is hostile in one
  line is withheld entirely, so a large register with one bad line is not
  usable. That is the honest trade, and it is a denial of service that the
  operator sees rather than a silent loss.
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
