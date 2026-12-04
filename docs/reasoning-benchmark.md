# Comparing planner revisions offline

List the eight public test objectives with `node src/reasoning-benchmark-cli.mjs --objectives`. Capture the raw planner response to each objective from both revisions under the same conditions. Use the suite name from the listing and put the response strings in two objects, baseline and candidate, keyed by case ID. The complete paired input must fit in 256 KiB.

Run the synthetic worked example from the repository root:

    node src/reasoning-benchmark-cli.mjs < examples/planning-replay.json

The example models a revision that restores the second task of a two-step objective. The expected comparison is 7/8 versus 8/8. These are hand-authored recordings. Replace them with independently collected responses to evaluate a real revision.

The evaluator replays each response through the existing planner, compares ordered tools and their exact literal inputs, and requires an explicit valid abstention on missing data or a request involving an unavailable external action. Task IDs may differ. Alternative valid strategies can fail this exact-plan rubric. Rejected proposals earn zero, including on abstention cases.

The report lists gains and regressions per case. Exit 0 means the candidate passed every case and fixed at least one baseline failure, making it eligible for human review. Exit 1 holds the candidate. Exit 2 indicates invalid input or usage. The SHA-256 digests identify the rubric and ordered response strings for reproducibility. They do not authenticate the recorder or establish model provenance. Evaluation never executes a mission, calls a provider or changes the active revision. Live acceptance and independent held-out evaluation remain separate.

## Measuring an installed local planner

On a machine with an already installed model and an offline-configured Ollama server, run this in a shell:

    ETERNYX_LOCAL_MODEL=1 ETERNYX_EVALUATE_LOCAL=I_CONFIRM_OFFLINE_PLANNING_ONLY ETERNYX_MODEL='your-installed-model:tag' node src/local-planner-evaluation-cli.mjs

The default run samples a fresh 128-bit seed. Pass the reported seed as the sole argument to repeat the same six objectives with another revision. Each objective is sent to the normal planner once. The scorer checks tool choice, exact input, task order and abstention. No proposed tasks are executed. Only the loopback inventory and chat endpoints are used. The evaluator checks the reported model digest before and after each inference. A complete report includes per-case outcomes and wall-clock planner latency including loopback transport. Exit 0 means all six passed, 1 means a complete run contained quality failures, and 2 means no complete score is available.

The public templates exercise five planning behaviors plus mixed-authority abstention. Fresh values reduce memorization of specific answers. Six template cases do not establish broad reasoning ability, blind held-out generalization or throughput. Compare several seeds on the same hardware and keep every run, including failures. CI exercises the evaluator with a synthetic HTTP server. Actual model quality requires running the command against installed weights.
