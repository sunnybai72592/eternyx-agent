# The business acceptance

A real multi-step piece of business work, whose outcomes are verified
independently of the tools that produced the evidence.

## The gap

The acceptance that existed before this one proved that the machinery works.
A mission was reviewed, run under supervision, adjudicated against criteria,
costed and audited. It was a real path through real subsystems, and it proved
that the path works.

It did not prove that the path can carry a piece of business, because the
mission it ran was `math.sum` over two hand-picked arrays and the only
criterion was "the sum is 40". A verifier that can only say "40" cannot tell
a business outcome from a coincidence. It cannot notice a total that is
wrong, a line that was never read, or a regional split that does not add up,
because it has no idea what the right answer looks like.

## The mission

The mission is an accounting task: reconcile the EMEA/AMER invoice register.

```
INVOICE INV-1001 EMEA 1200
INVOICE INV-1002 EMEA 900
INVOICE INV-1003 AMER 1750
INVOICE INV-1004 AMER 400
```

It is eight reviewed steps with real dependencies. The register is read once.
The invoice count, the overdue count and the two regional counts are taken
from that reading. The two regional totals are computed from the regional
counts. The overall summary is computed from the two regional totals. A step
never runs before the step it depends on, and the acceptance proves it: the
graph session reports every verified step as it happens, and the order of
those reports is checked against the reviewed dependency graph.

The steps run through the real supervisor, in a separate OS process, with a
durable claim, a durable checkpoint per verified step and a durable
settlement. The mission is reviewed before it runs: an approval with the
wrong confirmation is refused, and an unreviewed mission cannot be claimed.

## The outcomes

Four business outcomes have to hold, and they are stated in business language:

1. the whole register was read: four lines, four invoices;
2. no invoice is overdue;
3. the regional counts cover the register exactly: EMEA 2, AMER 2;
4. the receivables total is 4250, the two regional totals agree with it, and
   the summary's count agrees with the invoice count.

## How the verification is independent

The adjudicator never asks a tool what the right answer is. It carries its
own reading of the reviewed register and does its own arithmetic on it, in
plain JavaScript, and then compares what the receipts say with what the
register says.

That matters because the tool layer and the business layer are different
claims. `math.summary` verifies that the summary of a list of integers is
the summary of that list. It says nothing about whether that list is the
register. The business truth lives in one place -- the reviewed register --
and the mission and the adjudicator are measured against it separately.

Two controls prove that the verdict is earned rather than assumed.

**The drift control.** A second mission runs through the same supervisor
with a register that disagrees with the reviewed register by one unit. Every
one of its eight steps ran and every tool verified its own output, because
the tools are right about the data they were given. The business verdict is
still `not_verified`, with the reason `CRITERION_NOT_MET`, because the
business truth did not move. A tool-level check could never have caught
this; that is the whole point of a second, independent reading.

**The missing-evidence control.** Adjudicating with no receipts at all is
`insufficient_evidence` with the reason `NO_VERIFIED_RECEIPTS`. Absent
evidence is never rounded up to a pass, and a criterion whose evidence is
missing is `unknown` rather than `met`.

A criterion that the adjudicator does not know is also `unknown`. It cannot
be talked into a verdict it has no rule for.

## The operator surface

```
node src/business-acceptance-cli.mjs run
node src/business-acceptance-cli.mjs criteria
```

`criteria` prints the reviewed register and the business criteria, so an
operator can read what will be judged before anything runs.

## The release gate

The check is `a-real-business-mission-is-verified-end-to-end`. It runs the
whole acceptance and asserts that every stage passed, that the four business
outcomes were met, that the drift control was refused, that no external
action happened and that no hosted model was involved.

## What this does not close

No model decided the steps and no model was consulted. The steps are the
reviewed steps of `src/business-acceptance.mjs`; a mission whose steps were
chosen by a model is a different exercise, and the report says `modelCalls:
0` rather than implying otherwise.

The mission ran entirely on local deterministic tools against one local
filesystem. No hosted platform, no network, no public provider and no
external action of any kind was exercised, and `externalActions` is false
because nothing outside this machine was touched.

The acceptance proves that this business outcome, on this register, is
verified by this adjudicator. It does not prove that an arbitrary business
mission is: the criteria, the register and the adjudicator's rules are
reviewed input for this one mission. A mission whose outcomes need a
judgement a program cannot make -- is this invoice reasonable, is this
customer credit-worthy -- is not covered here, and the honest answer to
such a mission is a person looking at it, not a receipt.
