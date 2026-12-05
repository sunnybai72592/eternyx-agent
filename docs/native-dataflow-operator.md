# Native dataflow operator

Run a user-defined bounded multi-stage computation using the merged native dataflow engine, with an interactive exact approval. No model or external connector is involved.

```sh
node src/native-dataflow-cli.mjs --local-rehearsal examples/native-dataflow.json > receipt.json
node src/native-dataflow-cli.mjs --verify receipt.json
node --test test/native-dataflow-operator.test.mjs
```

Review and type the exact digest command shown on the terminal. Standard error carries the review; standard output contains the complete result record only after all workers complete and the engine rechecks the dependencies and receipts. Choose a new output filename: shell redirection can overwrite a file even if execution is refused. The program itself does not create or overwrite files. Do not share private inputs; the exported record contains the plan and results in plaintext. Input plans are limited to 64 KiB and verification files to 2 MiB. Piped approval and noninteractive execution are denied. Wrong approval cancels the run.

The example uses four tasks over three worker waves; 45 plus 3 verified words produces 48, then a final summary of 45 and 48. The final sum is 93. The operator interface uses fixed local scope, no hosted identity, and does not authorize arbitrary tools. Each invocation creates a separate volatile run; one-use approval is within that run, not a durable cross-process replay ledger. Offline verification does not prove execution, authenticity or approval history. The terminal interaction still needs manual PTY acceptance; automated tests exercise the reviewed operator function and noninteractive CLI refusal.

No hosted changes, dependencies, production resources, provider activation, scheduler or billing.
