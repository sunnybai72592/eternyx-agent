# Model-assisted native dataflow preparation

Ten integrated improvements: explicit opt-in to the existing local Ollama adapter; planning-only model routing; bounded objective and call budget; typed literal and derived task proposals; strict unsupported/invalid response handling; existing native dataflow validation including cycles and fields; digest-bound volatile preview with expiry; separate exact retention consent; persistent pending review handoff without execution; separate operator execution and semantic receipt verification using the existing durable console.

Use an already installed, explicitly configured trusted offline Ollama model, a private POSIX directory and a synthetic objective text file. The adapter calls IPv4 loopback only; it cannot attest the model server's egress behavior. No model download or paid provider is enabled.

```sh
node src/model-dataflow-cli.mjs --local-model-review model:tag /absolute/private/runs.sqlite example objective.txt
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite review example
node src/durable-dataflow-cli.mjs --local-rehearsal /absolute/private/runs.sqlite execute example
```

The first command asks for explicit consent to send the objective to the local model and then a separate exact RETAIN command. No model output executes automatically; the persistent journal creates its own exact review, which must be independently approved. An existing event cannot be replaced. A failed retention attempt is not retried automatically; inspect the journal if a storage operation fails after committing. The model preview and response digest are volatile, not a durable provenance chain; only the approved-for-retention task plan enters the existing journal. The model label is configuration, not attested identity.

Structural validation does not establish semantic correctness or accuracy. Inspect literal values and all derived references; models may omit or invent information. No general AI quality, model availability, or hosted acceptance is claimed. Data is plaintext in the local journal. No external tools, scheduler activation, production changes, new dependencies or paid resources. Tests exercise synthetic adapters, actual durable workers, and noninteractive denial; real model and interactive PTY acceptance remain separate.

```sh
node --test test/model-dataflow-planner.test.mjs
```

## Adaptive decomposition and reviewed revision (v2)

The preview now includes deterministic topology analysis over the validated plan: unique dependency edges, topological waves, graph depth, roots, terminal output tasks and each task's dependencies. It does not run tasks, predict output, or establish that a graph satisfies the natural-language objective.

For a single explicit revision, use the same arguments with `--local-model-revise` instead of `--local-model-review`. The terminal shows the prior proposal, asks for bounded feedback, displays the objective and feedback to be sent to the same local model, and requires the exact `REVISE <previous proposal hash>`. The previous proposal is superseded before inference; a failed or unsupported revision cannot restore it. The revised objective is unchanged, and the previous plan and feedback are passed as data in bounded planning context. No new tools, execution authority, or automatic repair loop. A new event ID is derived from the old proposal hash and printed for subsequent review. Retention requires the new exact digest, then execution requires the separate existing durable review. Preview v2 binds the derived topology and revision lineage (previous proposal, feedback and context hashes); this provenance remains volatile, not part of the durable dataflow journal.

The original mode still performs only one model call. Revision mode permits two attempts total. Existing pending and completed journal entries are unchanged. Synthetic tests cover actual local verified execution after independent approval, but no real-model revision acceptance or interactive PTY journey for the new mode has been run. No paid infrastructure, schema changes or production deployment.

## Alternative plan comparison (v3)

Use `--local-model-compare` with the same arguments as the review mode. Review the initial plan, then explicitly type `ALTERNATIVE <proposal hash>` to send it and the unchanged objective to the same trusted local planning route. Both candidates are withheld from retention. A failed or unsupported alternative cancels the initial proposal rather than silently falling back. The CLI permits two calls only.

The comparison recomputes task count, graph depth, estimated two-slot batches per dependency wave, reference count, serialized literal input bytes, tool names and terminal task count. The first five are structural proxies, not measured time, cost, quality or resource usage. A candidate dominates only if no proxy is worse and at least one improves; ties and trade-offs have no preferred candidate. Even dominance is not semantic equivalence: an incomplete plan can look cheaper. Inspect both full graphs. No automatic selection, execution, or model promotion.

Explicitly enter a candidate event ID and `SELECT <event ID> <comparison hash>`. This retires the unselected plan, binds the pair hashes into a fresh retention digest, and keeps the earlier expiration. The selected plan still requires exact RETAIN followed by an independent durable APPROVE. Selection and comparison provenance are volatile. The trusted API is not an authentication boundary. No database schema change, external provider, production deployment, paid resource or actual benchmark timing. Synthetic tests exercise comparison and local execution; live model comparison and interactive PTY acceptance remain untested.

## Experience-assisted alternative (trusted local API)

Construct the planner with `experience` set to an open `createMissionExperience` bridge using the same `durableOperatorScope`. Generate the baseline with ordinary `propose` (no memory context). Call `previewExperience({eventId,previousEventId,proposalHash,refs,consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'})`, inspect the exact objective, baseline graph and historical strategy context, and call `proposeExperienceAlternative({...sameInput,reviewHash,confirmation:'USE EXPERIENCE '+reviewHash})`. The preview is deterministic for the same live baseline and memory revisions, expires with the baseline and does not contact the model. The second model call uses the same route, unchanged objective and reviewed context (4096 bytes combined limit). Both candidates are withheld; compare/select/retain/independent durable approval use the existing path. Source freshness is checked before and after inference, at comparison/selection and immediately before retention. A failed or unsupported generation withdraws the baseline; stale selected experience cannot be retained. For another revision or alternative of an experience-assisted candidate, start with a fresh baseline to avoid dropping provenance.

Comparison labels the experience-assisted candidate and reports structural proxies only. It explicitly does not establish improvement or semantic equivalence; a smaller plan can be wrong. This API does not yet expose a terminal workflow, benchmark learned performance, retain failed missions, promote a strategy automatically or attest cross-store snapshots. Context provenance is volatile and a durable plan becomes its own separately reviewed artifact, not a live dependency on memory. No model weights change, external provider, database schema change or paid infrastructure. Tests use actual local journal and memory stores, synthetic planning adapters and verified deterministic execution. Live model experience transfer is not established.
