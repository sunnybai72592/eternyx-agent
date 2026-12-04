# Comparing planner revisions offline

List the eight public test objectives with `node src/reasoning-benchmark-cli.mjs --objectives`. Capture the raw planner response to each objective from both revisions under the same conditions. Use the suite name from the listing and put the response strings in two objects, baseline and candidate, keyed by case ID. The complete paired input must fit in 256 KiB.

Run the synthetic worked example from the repository root:

    node src/reasoning-benchmark-cli.mjs < examples/planning-replay.json

The example models a revision that restores the second task of a two-step objective. The expected comparison is 7/8 versus 8/8. These are hand-authored recordings. Replace them with independently collected responses to evaluate a real revision.

The evaluator replays each response through the existing planner, compares ordered tools and their exact literal inputs, and requires an explicit valid abstention on missing data or a request involving an unavailable external action. Task IDs may differ. Alternative valid strategies can fail this exact-plan rubric. Rejected proposals earn zero, including on abstention cases.

The report lists gains and regressions per case. Exit 0 means the candidate passed every case and fixed at least one baseline failure, making it eligible for human review. Exit 1 holds the candidate. Exit 2 indicates invalid input or usage. The SHA-256 digests identify the rubric and ordered response strings for reproducibility. They do not authenticate the recorder or establish model provenance. Evaluation never executes a mission, calls a provider or changes the active revision. Live acceptance and independent held-out evaluation remain separate.
