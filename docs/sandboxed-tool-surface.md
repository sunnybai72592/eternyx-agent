# The sandboxed tool surface

The tool registry in `core.mjs` is five deterministic functions: they take a value and return a value, they touch nothing outside the process and they are verified by recomputing their output from their input. That is the right foundation and it is deliberately small. It is also the whole capability surface, which means the agent cannot read a file, cannot call a service and cannot run a program.

`src/sandbox-tools.mjs` is the other half: the tools that reach outside the process, built so that reaching outside is the *normal* case and escaping is the one that is refused.

## Three rules

**Every path is confined to a root the operator chose.** A path is resolved, and then resolved again through the real filesystem, and the result must still be inside the root. The two resolutions are the point. The first handles `..` lexically. The second handles the case where a component of the path is a symlink to somewhere else entirely — a symlink *inside* the root that points *out* of it is refused, and its path being inside the root does not save it. For a path that does not exist yet, the nearest existing ancestor is resolved and confined instead, so a missing component cannot hide an escaping symlink.

**Every external target is on an allowlist the operator chose.** Hosts, commands and their permitted arguments are named in advance. A tool cannot widen its own allowlist, and a request cannot introduce a host that was not named. A program that is not on the list does not run; an argument that is not on the list is refused. Processes are launched with `execFile` and `shell: false`, so there is no shell to interpret anything.

**Every result is verified.** A file read is verified against the bytes that were read. A write is verified against the bytes on disk afterwards. A process result is verified against its exit code and its output digest. A fetch is verified against the bytes that arrived. If verification does not hold, the call is a denial and not a partial result.

## The tools

| Tool | Purpose | Bound |
| --- | --- | --- |
| `fs.read` | read a UTF-8 text file | 1 MiB, inside the root |
| `fs.write` | write a UTF-8 text file | 1 MiB, inside the root |
| `fs.mkdir` | create a directory | inside the root |
| `process.exec` | run an allowlisted program | allowlisted command *and* arguments, 10 s timeout, 256 KiB output |
| `http.get` | fetch a URL | allowlisted host, http/https only, 1 MiB response |

The tools are exposed in the same shape as the core registry, so a caller that can use `math.sum` can use `fs.read` without learning a new calling convention. A model still sees a description and an input schema, never a program.

## The configuration is trusted

`createSandbox` takes the root, the egress hosts, the commands and their allowed arguments. This is operator configuration and is never taken from a request. The allowlists are empty by default, so a sandbox created with nothing named can do nothing outside itself.

## Operator surface

```
node src/sandbox-tools-cli.mjs catalog
node src/sandbox-tools-cli.mjs read <path>
node src/sandbox-tools-cli.mjs write <path> <content>
node src/sandbox-tools-cli.mjs mkdir <path>
node src/sandbox-tools-cli.mjs exec <command> [args...]
node src/sandbox-tools-cli.mjs get <url>
```

The root comes from `ETERNYX_SANDBOX_ROOT`. The allowlists come from `ETERNYX_SANDBOX_EGRESS_HOSTS` and `ETERNYX_SANDBOX_COMMANDS`, both comma-separated and both empty by default.

## Release gate

`sandboxed-tool-surface-executes-and-verifies` in `src/release-acceptance.mjs` proves:

- a file can be written and read back, and both results verify against the bytes;
- a path outside the root is refused;
- a symlink out of the root is refused even though its path is inside;
- only an allowlisted program runs, and only with allowlisted arguments;
- a proposal is validated before anything runs.

The gate runs entirely offline.
