# The capability promotion registry

The intelligence kernel carries a fixed catalogue of capabilities, and six of them are `locked`: `connect.remote`, `compute.remote`, `automation.scheduler`, `engineering.execute`, `perception.semantic` and `evolution.promote`.

That word has been doing a lot of work. Until now it meant "there is no code path here" — a code change and nothing else. It could not mean "there is a code path here, it has never been reviewed, and here is the review record that would unlock it", because nothing in the repository recorded such a review.

So the wall was binary in the wrong direction. A capability was either open or absent, and the only honest way to open one was to edit the source. An operator with a reviewed case for `perception.semantic` had exactly one option: a pull request that touches the catalogue, and nothing recorded why.

`src/capability-registry.mjs` makes `locked` a *state* rather than an absence.

## The promotion

```
propose -> evidence -> gate -> review -> activate
```

The shape is deliberately the same as the policy artifact registry, so the codebase has one promotion concept rather than two.

**Nothing promotes itself.** Activation needs the exact typed confirmation `APPROVE <reviewHash>` over the promotion's own manifest. There is no auto-promotion path.

**A promotion is evidence-bound.** The evidence names a review, its digest and the individual checks that ran. A check that failed refuses the promotion by the system itself, before anyone is asked to approve it (`REVIEW_CHECK_FAILED`).

**A promotion may never widen the blast radius.** The `egress-scope-gate` refuses a remote promotion that has no egress review (`EGRESS_REVIEW_MISSING`) or no bounded budget (`REMOTE_BUDGET_MISSING`), and refuses a *local* promotion that carries remote bounds (`REMOTE_BOUND_ON_LOCAL_PROMOTION`). The bounds are part of the promotion, not of the runtime, so they are visible before the capability is ever used.

**Every promotion stays.** A new version supersedes the old one without deleting it, and a demotion back to `locked` is itself a recorded, reviewed event with the `DEMOTE <reviewHash>` confirmation. Losing a capability is an operational event and is recorded as one.

## The two levels

- `local-reviewed` — the level the kernel already uses for the capabilities that shipped open.
- `remote-reviewed` — additionally allows egress, and only with an egress review and a daily budget.

`applyPromotions(catalog, registry)` is the only place the catalogue and the registry meet. It produces a catalogue, not a permission: a promoted capability still passes through the kernel's own execution path, which authorizes each call separately. Promotion removes the *structural* block, not the per-call check.

## Operator surface

```
node src/capability-registry-cli.mjs levels
node src/capability-registry-cli.mjs list
node src/capability-registry-cli.mjs active <id>
node src/capability-registry-cli.mjs events [limit]
node src/capability-registry-cli.mjs verify
```

The path comes from `ETERNYX_CAPABILITY_REGISTRY_PATH`. The CLI only reads. Proposing, activating and demoting are reviewed actions, not shell commands.

## Release gate

`locked-capability-promotion-with-approval-record` in `src/release-acceptance.mjs` proves the properties that make the registry meaningful:

- a capability that is not in the fixed catalogue cannot be promoted at all;
- a locked capability stays locked until a promotion is activated;
- a review whose own checks failed cannot be activated, even with a correct review hash;
- a remote promotion without an egress review and a bounded budget is refused;
- a local promotion carrying remote bounds is refused;
- a demotion returns the capability to `locked` and is on the record.

The gate runs entirely offline. It does not promote anything and it does not unlock a capability in the kernel.
