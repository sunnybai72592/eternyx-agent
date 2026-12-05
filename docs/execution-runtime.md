# Governed local execution — Blueprint phase 05

`src/execution-runtime.mjs` runs local commands under the governance plane. It exists because a process boundary is where an agent normally stops being governable: an unrestricted shell gives a model the ability to run any program, with any argument, in any directory, inheriting the operator's environment, for an unbounded time, at unbounded cost.

This runtime removes each of those freedoms separately, and none of them is removed by asking the model to behave.

## The command catalog is operator state

A command is declared by the operator with `defineCommand` and registered when the runtime is created. The declaration names the program, the literal argument vector, the inputs a caller may fill, the working directory, the cost model, the output ceiling and the time limit.

```js
defineCommand({
  id:'count',
  program:process.execPath,
  args:['-e','const fs=require("node:fs");process.stdout.write(String(fs.readFileSync(process.argv[1],"utf8").length))',''],
  inputs:[{name:'file',at:2,pattern:'^[A-Za-z0-9_.-]{1,64}$',path:true}],
  cost_micro:100,
  micro_per_kib:10,
  max_output_bytes:8192,
  timeout_ms:5000
});
```

An input binds to one argument position rather than to a placeholder token inside the argument text. A placeholder would collide with ordinary program source: a command that runs a script containing `{spawn}` could not be expressed, and the operator would be forced to avoid ordinary code in an argument. Positional binding keeps the argument text entirely literal, so the catalog can express real commands.

The caller chooses a command identifier and supplies values. It cannot introduce a program, an argument, a working directory, a time limit or a cost. A program that does not exist, or that is not executable, is refused when the runtime is created, so a missing program is a startup failure rather than a runtime surprise.

## There is no shell

The program is spawned directly with an argument vector. `shell:false` is not a configuration choice; there is no code path that builds a command string.

A value is data. It is never syntax. A value of `; touch pwned.txt` is passed to the program as a literal character sequence and is never interpreted as a second command. This is verified in `test/execution-runtime.test.mjs` rather than asserted in prose.

## The environment is constructed, not inherited

The child receives a fixed environment: the sandbox root as `HOME` and `TMPDIR`, a bounded `PATH`, and `LANG`/`LC_ALL` set to `C`. Nothing from the operator's environment is passed down, so a secret that happens to be in the parent's environment does not reach the process.

## The sandbox root is anchored

The root is resolved and its device and inode are recorded at startup. Before a command is offered for review, and again before the process is spawned, the root is re-checked. A root that was replaced while the runtime was open is refused with `EXECUTION_ROOT_CHANGED` rather than written to.

The working directory is always inside the root. An input marked `path:true` must resolve inside the root; anything that escapes is refused with `EXECUTION_PATH_DENIED`.

This is process and filesystem containment, not an operating system sandbox. A program that runs with its own privileges can still reach whatever the operator's user account can reach. The guarantee is about what the agent is *given*, not about what the kernel forbids.

## Authority is not the caller's

The execution path is a governed action and is checked like every other one:

1. The principal token is verified against the signing key. A forged or expired token stops here.
2. The mission contract is validated and must be owned by the principal.
3. The autonomy level must be at least L2 and within the principal's own level.
4. The contract must not be in `delegated` mode. A delegated worker has no local shell.
5. The principal must hold `tool.shell`. Only the `manager` and `executive` roles carry it.
6. The command must appear in the contract as `shell.<command id>`. A contract that names `shell.count` does not authorize `shell.list`.
7. The reviewed hash must be confirmed with the exact string `APPROVE <hash>`. The hash covers the program, the resolved argument vector, the working directory, the inputs, the limits, the cost bound, the mission and the principal.

The `tool.shell` capability is deliberately separate from `tool.network`. A principal that may reach the internet may not run a local program.

## The money is committed before the process starts

The bound is the worst case the command can reach: `cost_micro + micro_per_kib * ceil(max_output_bytes / 1024)`. It is reserved in the ledger before the spawn, so a command that costs money always has that money committed first. The actual cost is computed from the bytes actually produced and charged afterwards with `ledger.charge`. A charge can never exceed what was reserved, so the ledger cannot be used to spend money that was never committed.

`finish` closes the mission and releases the unspent part of the reservation, so the money trail accounts for the whole commitment.

## The process is bounded

The command is terminated when it exceeds its time limit (`EXECUTION_TIMEOUT`) or its output ceiling (`EXECUTION_OUTPUT_LIMIT`). In both cases the process is killed as a process group, so a child that forked does not survive the runtime that started it. Cancellation through `cancel` terminates a running process rather than merely marking it cancelled.

A non-zero exit code is data, not a runtime failure. The receipt records the exit code and the run is reported as completed; the caller decides what a non-zero code means.

## The receipt is verifiable

The receipt records the exit code, the signal, the duration, the byte counts, the captured output, the hashes of that output and the cost. `verify` recomputes the receipt digest and the output hashes and checks them against the stored receipt, so a caller can check a receipt without trusting the runtime that produced it. A tampered receipt does not verify.

## What this does not establish

There is no interactive terminal, no pseudo-terminal, no job control and no streaming session: a command runs and returns. There is no resource accounting beyond wall-clock time and output bytes, no CPU or memory limit on the child, and no network namespace, so a program that reaches the network does so with the operator's connectivity. There is no multi-user isolation: the sandbox is one operator's directory. There is no proof that a program is safe to run, only proof that it was reviewed, bounded and recorded.

Run node --test test/execution-runtime.test.mjs and npm run execution.
