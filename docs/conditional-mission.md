# Conditional native missions — ten integrated execution improvements

Blueprint phases 02, 03, 05 and 15. This opt-in local engine builds on the existing fixed CORE tools, Sentinel and real worker graph. The separate versioned manifest avoids changing existing native-dataflow v1 receipts, queues or hosted staging contracts.

1. Typed conditional plan with up to eight tasks and explicit guard/reference dependencies.
2. Six integer predicates (eq, ne, lt, lte, gt, gte), no caller expressions or evaluation.
3. Guarded literal fixed-tool execution.
4. Guarded derived sum/summary tasks with upstream verified scalar inputs.
5. Explicit skipped-guard evidence and actual predicate values.
6. Transitive skipped-dependency propagation with no fabricated output.
7. Exclusive joins requiring exactly one verified alternative; zero or multiple fail closed.
8. Bounded topological waves, at most two real worker threads and no partial success on failure.
9. Offline verification reconstructing every decision, join, input and receipt, including skipped records.
10. Scoped exact one-use approval, event replay denial, deadline, capacity and cancellation/drain.

All branches, guard values, fixed tools, references and limits are reviewed before execution. Conditions only inspect verified integer fields; a missing skipped guard source causes a skip, not a default value. All references must point to an existing allowed scalar output field. An ordinary derived task skips if any source was skipped. An exclusive join selects exactly one verified referenced source, then executes its fixed numeric tool on that single value; it does not guess or pick a default. A false guard takes precedence over dependency evaluation. Task order in the receipt is topological wave order with stable original order within each wave. Historical verification proves internal consistency, not that a particular computer ran the work.

Run node --test test/conditional-mission.test.mjs. Ten focused tests cover both branch outcomes, all predicates, exclusive cardinality, invalid graph, tamper, numeric and time limits, scope, replay and cancellation. Trusted local volatile library only; no persistent conditional queue integration, hosted runtime, arbitrary code, external tools, model inference, production or paid infrastructure. No new dependencies.
