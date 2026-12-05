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
