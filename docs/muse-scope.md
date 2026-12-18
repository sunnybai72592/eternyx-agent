# The scope of a goal

The outcome check (`docs/muse-outcome.md`) decides whether a run achieved the
goal. It can only do that if it knows what the goal required — and the only
honest source for that is the person's own words. This subsystem reads them,
and it puts a gate in front of every side effect.

## Why it exists

The loop already refused to run a write without an approval. But an approval
answers a different question: *may this action happen?* It does not answer
*is this the action the goal asked for?*

The gap was visible in the agent's own behaviour. A goal that said "Send 500
dollars to alice" could be planned as "send 500 dollars to bob" and the
person would be asked to approve it — with a question about Alice on the
screen and a plan that paid Bob. Worse, a goal that said 500 could be planned
as 600: the handler ran, the money moved, and only afterwards did the check
notice that the amount was different. The failure was detected after the
effect, which is exactly the moment when detecting it is too late.

So the scope is read **before** the question is asked, and the action is
checked again **immediately before dispatch**. A mismatch fails the run with
the handler never called.

## What it reads

`src/muse/scope.mjs` reads four reviewed things out of the goal:

1. **The numbers the goal named.** "Send 500 dollars to alice" names 500. The
   number is parsed exactly: a sign is part of the number, a thousands
   separator is not, and a decimal is a decimal. "Add 12.5 and 2.5" is never
   quietly turned into 12 and 5.
2. **The target the goal named.** The word after a target preposition
   (`to`, `from`, `into`, `onto`, `towards`, `for`) or after a colon. A
   one-token name or address is a destination; a phrase like "the report" is
   content, and content is not compared.
3. **The actions the goal forbade.** A negation followed by an effect verb in
   the same sentence — "Save a draft but do not send it" forbids sending. A
   forbidden action is not a requirement, and it is refused before it runs.
4. **Whether the goal was a question.** "What is a draft?" asks about a
   draft; it does not ask for one to be saved.

Everything here is a closed, reviewed rule set. It never comes from the
model, and it never comes from the model's rewritten objective — the
orchestrator reads the objective out of the thread, which is the person's own
words.

## Which action the goal asked for

A capability is written `domain.action` — `mail.send`, `calendar.list`,
`draft.save`. The **action** is the last segment of the name, and the verb
forms of an action are derived from its own English word: `send` gives send,
sends, sent and sending; `list` gives list, lists, listed and listing; `save`
gives save, saves, saved and saving. So the goal "list events" asks for
`calendar.list`, and "Send 500 dollars to alice" asks for `mail.send`, without
the reader holding an example of either.

A capability may also name idioms its action word does not cover — "book" and
"schedule" for `calendar.create`, "email" for `mail.send`. Those are reviewed,
small, and attached to the capability they belong to.

The **registered** capabilities are part of the reading, not a list of
examples: the orchestrator passes the connector registry's catalogue to
`deriveScope`, so a capability an operator registers (`sprint.complete`) is read
from the goal by the same rules. A capability nobody registered is never
inside the goal, and the gate refuses it with
`THE_ACTION_WAS_NOT_ASKED_FOR`.

## The gate

`checkActionScope(scope, { capability, input })` answers one question: is this
the action the goal asked for? It reads the action's *trusted* arguments —
the ones inside the plan, which the approval is bound to by the plan digest —
and returns one of:

- `ok: true`
- `THE_GOAL_FORBIDS_THIS_ACTION` — the goal said not to do this.
- `THE_ACTION_WAS_NOT_ASKED_FOR` — the goal asked for nothing this would do.
- `THE_AMOUNT_CHANGED` — the goal named a different amount.
- `THE_TARGET_CHANGED` — the goal named a different destination.

The orchestrator applies it in two places:

- **Before the approval is offered.** A run whose plan would do something
  outside the goal fails there, and no question is ever put to the person.
- **Immediately before dispatch.** The action is re-checked against the goal
  as the handler is about to be called, so the action that was approved is the
  action that would really run.

The approval notice carries the destination, the amount and the version from
the trusted arguments, so the person is shown the action rather than a
description of it.

## A write is proved by what was stored

A write receipt that says only "the handler ran" proves nothing. A receipt
that names only a version proves nothing at all. The check requires:

- a **destination** — where it landed;
- a **revision** — which revision it wrote.

When the capability declares which of its arguments carries the content it
stores (`contentField`, reviewed operator metadata, write capabilities only),
the receipt must also carry the **digest of the content read back from the
destination**. A handler that stored something else reports a different
digest, and the write stays unproved: the outstanding reason is
`THE_STORED_CONTENT_DOES_NOT_MATCH_THE_INTENT`.

## Numbers the local tools cannot serve

`math.sum` and `math.summary` work in whole numbers. A goal that needs a
decimal is reported as an **unsupported format** — verdict `blocked`, reason
`UNSUPPORTED_NUMBER_FORMAT`, next action "Ask for whole numbers" — rather
than answered with a number nobody computed. The tool was not widened to
cover it.

## Where it is applied

- `src/muse/scope.mjs` — the reader and the gate.
- `src/muse/outcome.mjs` — the effect requirement carries the goal's numbers
  and targets, and the proof is compared against them.
- `src/muse/orchestrator.mjs` — the two gates and the approval notice.
- `src/muse/connectors.mjs` — `contentDigest`, and the optional
  `contentField` a write capability may declare.
- `src/preview-muse.mjs` and `web/preview.js` — the approval is offered only
  while it is still open, and the action is shown with the question.
- `test/muse-scope.test.mjs` — the cases, with the handler-call count as the
  assertion.
- `src/release-acceptance.mjs` — the leg
  `a-muse-action-outside-the-goal-never-reaches-the-handler`.

## What this does not close

- The rules recognise a small, deliberate English shape — a number, a target
  after a preposition, a negation before a verb, a question at the start. A
  goal phrased outside that shape yields no scope, and is checked only for the
  effects it names.
- The scope is a boundary against the obvious substitutions (a different
  amount, a different person, an action the goal forbade). It is not a
  parser of natural language, and it does not understand a destination the
  goal described in its own words.
- The gate compares what the goal named with what the action carries. It does
  not decide whether the goal was a good idea, and it does not judge a
  connector's own honesty: a connector that reports a destination and a
  revision it did not achieve still passes, because nothing here can read
  back a system that offers no read-back.
- The content digest ties the confirmation to the intended content only when
  the operator declares which argument carries it. A write capability with no
  `contentField` is proved by its destination and revision alone.
- The gate reads the *verb*, not the domain. "Send 500 dollars to alice" asks
  for a send; it does not say whether the send goes by mail or by SMS, so a
  connector for either is inside the verb the goal used. Only the reviewed
  verbs and the registered capabilities are in scope.
