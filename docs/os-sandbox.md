# The operating-system sandbox

## The gap this closes

Everything the repository checked before this was a check. A path was inside the root because the runtime said so. A command was bounded because the runtime had counted it. A receipt was honest because the runtime had hashed it.

Those are all true, and none of them is a boundary. A program spawned by the governed execution runtime could read the whole filesystem the operator could read, could enumerate every process on the host, could open a socket, could allocate memory until the machine died, and could fork until the operator's own shell could not start a process. The runtime's timeout, output cap and cost ledger bound what the runtime could *see*. They did not bound what the process could *do*.

So the confinement has to be made by the kernel, using the primitives every Linux host already has.

## What the sandbox is

`src/os-sandbox.mjs` builds a launcher that runs one program inside:

| Namespace | What it prevents |
|---|---|
| `user` | The program has a uid that is not the operator's uid, and cannot act as the operator outside the namespace. |
| `mount` | A mount the program makes does not escape into the host. |
| `pid` | The program cannot see the host's processes and cannot signal them. |
| `ipc` | The program cannot reach another process's shared memory or semaphores. |
| `uts` | The hostname it reports is its own. |
| `net` | It has no interface, no route and no way out. The network is not restricted; it is absent. |

The resource limits are the kernel's own, applied by `prlimit` to the process that is about to become the program:

| Limit | Kernel resource | Default |
|---|---|---|
| `cpuSeconds` | `RLIMIT_CPU` | 5 |
| `memoryBytes` | `RLIMIT_AS` | 2 GiB |
| `processes` | `RLIMIT_NPROC` | off (opt-in) |
| `openFiles` | `RLIMIT_NOFILE` | 256 |
| `fileSizeBytes` | `RLIMIT_FSIZE` | 10 MiB |

And a pseudo-terminal is a real pseudo-terminal: with `pty: true` the program runs under `script -qec`, so `isatty` is true and the output is line-discipline processed.

## What it refuses

The sandbox fails closed. It never degrades into a weaker sandbox because a binary is missing.

- `OS_SANDBOX_LOCKED` — the mode was not `linux-isolated`.
- `OS_SANDBOX_UNSUPPORTED_PLATFORM` — the host is not Linux.
- `OS_SANDBOX_TOOL_MISSING` — `unshare`, `prlimit` or `script` is not present.
- `OS_SANDBOX_NAMESPACE_REFUSED` — the tools are present but the kernel forbids the user namespace. The permission is measured, not assumed: the sandbox asks the kernel's own tool to create the namespaces and run nothing at all, and a host that refuses is refused. A host that has the tools and not the permission is exactly the case where a sandbox must not pretend.
- `OS_SANDBOX_INVALID_CONFIG` — a limit or a path is out of range, or an unknown limit key was supplied.
- `OS_SANDBOX_PID_LIMIT_UNSAFE` — the requested pid limit is at or below what the host's real uid already owns. The kernel counts that limit for the whole uid, so a limit at the current usage would refuse the operator's own work as well as the sandbox's.
- `OS_SANDBOX_INVALID_PROGRAM` — the program or an argument is not a string, or contains a null byte.

## How it joins the runtime

`createExecutionRuntime` takes an optional `sandbox`. When it is present:

1. `sandbox.describe()` is frozen into the review manifest, so the **reviewed hash commits to the confinement** and not only to the command. A reviewer approves the boundary and the work together, and a different set of limits produces a different hash.
2. The program is spawned through `sandbox.launcher(program, args)`. The argument vector is passed through unchanged, so a value containing `$(id)`, a space, a quote or a semicolon arrives at the program as the same bytes.

The runtime's own guarantees are unchanged: the environment is still constructed rather than inherited, the timeout still kills the process group, the output cap still applies, the money is still committed before the process starts and settled afterwards, and the receipt is still a signed record.

## The acceptance

`src/os-sandbox-acceptance.mjs` does not assert a policy. It puts programs inside the confinement and asks them what they can see. Ten stages, all passing:

1. `the-confinement-is-declared-before-anything-runs` — the declaration names every namespace and no network.
2. `a-sandboxed-program-cannot-see-the-host-processes` — the program sees a handful of processes; the host has hundreds.
3. `a-sandboxed-program-has-no-network` — a loopback server the host can reach is refused by the program.
4. `a-sandboxed-program-is-bounded-by-cpu-time` — a spinning program is stopped at the limit.
5. `a-sandboxed-program-is-bounded-by-memory` — the same program fails under 64 MiB and succeeds under 1 GiB.
6. `a-sandboxed-program-is-bounded-by-process-count` — a fork storm is stopped, at or below the declared limit.
7. `a-sandboxed-program-gets-a-real-terminal` — `isatty` is true and the device is `/dev/pts/N`.
8. `an-argument-arrives-as-the-bytes-that-were-reviewed` — a literal argument survives the shell the pty introduces.
9. `a-host-without-the-primitives-is-refused` — the four refusal paths fire.
10. `the-report-names-what-was-and-was-not-exercised` — the report states what was and was not exercised.

A host that cannot confine is reported as **skipped**, with the reason, and never as passed. The acceptance measures the kernel; a host that forbids the namespaces has neither been proven nor disproven, and a report that said otherwise would be a lie about the machine it ran on.

Run it with `npm run accept:os-sandbox`, or `node src/os-sandbox-acceptance-cli.mjs catalog` to see the confinement this host would apply.

## What this does not close

- **The filesystem is not pivoted.** The program can still read what the operator can read. The mount namespace stops a mount from escaping; it does not stop a read. A confined filesystem needs a pivot root and a read-only bind, which needs privileges this host does not grant.
- **The pid limit is the operator's, not only the sandbox's.** `RLIMIT_NPROC` is counted per real uid on the host. It bounds every process the operator owns, which is why it is opt-in and refused when the host's current usage has already reached it.
- **The user namespace is unprivileged.** It is a boundary against a program that is trying to escape, and not a boundary against the kernel. A kernel bug or a privileged helper defeats it.
- **The sandbox is the kernel's, not this repository's.** It is exactly as strong as the primitives on the host. A host without `unshare` and `prlimit` is refused, not degraded.
- **`/proc` is not fully hidden.** The program sees its own namespace's processes; the mount of `procfs` is scoped to the pid namespace, but a program that reads `/proc/1/root` can still walk the host's mount tree.
- **No seccomp filter is applied.** The confinement restricts what the program can see and how much of the machine it can take. It does not restrict which syscalls the program may make.
- **The acceptance ran on one Linux host.** It proves the primitives behave as described here. It does not prove they behave the same way on every kernel. On a host that forbids the user namespace the acceptance is skipped rather than passed, and the sandbox itself is refused with `OS_SANDBOX_NAMESPACE_REFUSED`.
