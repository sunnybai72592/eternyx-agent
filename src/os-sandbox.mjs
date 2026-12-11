// The operating-system sandbox.
//
// Everything this repository checks is a check. A path that is inside the
// root is inside the root because the runtime said so, and the program inside
// the root can still read the rest of the filesystem, can still see every
// process on the host, and can still open a socket. Those are not small
// gaps: they are the difference between a tool surface and a boundary.
//
// So the confinement has to be made by the kernel, and this module makes it
// with the primitives every Linux host already has:
//
//   user     a new user namespace, so the process has a uid that is not the
//            operator's uid and cannot act as the operator outside it
//   mount    a new mount namespace, so a mount the process makes does not
//            escape into the host
//   pid      a new pid namespace, so the process cannot see the host's
//            processes and cannot signal them
//   ipc      a new ipc namespace, so the process cannot reach another
//            process's shared memory or semaphores
//   uts      a new uts namespace, so the hostname it reports is its own
//   net      a new network namespace, so it has no interface, no route and
//            no way out — the network is not restricted, it is absent
//
// The resource limits are the kernel's own, applied to the process that is
// about to become the program:
//
//   cpu       RLIMIT_CPU      seconds of processor time
//   memory    RLIMIT_AS      bytes of address space
//   processes RLIMIT_NPROC   processes for the real uid
//   files     RLIMIT_NOFILE  open file descriptors
//   size      RLIMIT_FSIZE   bytes written to one file
//
// And a pseudo-terminal is a real pseudo-terminal: the program is run under a
// pty, so it sees a terminal, its output is line-discipline processed, and
// `isatty` is true. A process that is given a pipe is not given a terminal,
// and a system that claims to give one has not.
//
// What this does not close: the filesystem is not pivoted, so the program can
// still read what the operator can read — the mount namespace stops a mount
// from escaping, it does not stop a read. The pid limit is counted by the
// kernel per real uid on the host, so it bounds the operator's processes and
// not only the sandbox's, which is why it is opt-in and refused when the
// host's current usage has already reached it. The user namespace is
// unprivileged, so it is a boundary against a program that is trying to
// escape and not a boundary against the kernel. And the sandbox is the
// kernel's, not this repository's: it is as strong as the primitives on the
// host, and a host without them is refused rather than degraded.
import { readdirSync, readFileSync, statSync, accessSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, isAbsolute } from 'node:path';

export const OS_SANDBOX_SCHEMA = 'eternyx-os-sandbox-v1';

const deny = code => { throw Error(code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

const DEFAULT_BIN_DIRS = Object.freeze(['/usr/bin', '/bin', '/usr/local/bin']);

// The namespaces the sandbox creates.
//
// The list is closed. A sandbox that took its namespaces from a caller would
// be a sandbox whose strength is a decision of the caller, and the whole
// point is that the strength is not the caller's to choose.
export const OS_SANDBOX_NAMESPACES = Object.freeze(['user', 'mount', 'pid', 'ipc', 'uts', 'net']);

// The default limits.
//
// The memory limit is large because a modern runtime reserves a large
// virtual address space before it allocates anything, and a limit that
// stops the program from starting is not a limit on the program's memory.
// The pid limit is off by default for the reason in the header: the kernel
// counts it per real uid on the host, so it is the operator's to set and the
// sandbox's to refuse.
export const OS_SANDBOX_DEFAULT_LIMITS = Object.freeze({
  cpuSeconds: 5,
  memoryBytes: 2147483648,
  processes: null,
  openFiles: 256,
  fileSizeBytes: 10485760
});

export const OS_SANDBOX_LIMITS = Object.freeze(['cpuSeconds', 'memoryBytes', 'processes', 'openFiles', 'fileSizeBytes']);

// The confinement profiles.
//
// A profile is the set of kernel primitives that are used, and the choice of
// profile changes the strength of the boundary, so it is declared in the
// review manifest and committed to by the review hash.
//
//   program  the process is mapped to root inside the user namespace, so it
//            cannot act as the operator outside it, and its address space is
//            bounded with RLIMIT_AS
//   browser  the process keeps its own uid inside the user namespace, because
//            a browser that believes it is root refuses to run its own
//            sandbox, and its memory is bounded with RLIMIT_DATA because a
//            browser reserves a very large virtual address space and a limit
//            that stops it from starting is not a limit on its memory
//
// The browser profile is a weaker user-namespace boundary than the program
// profile: inside the namespace the process is the operator by uid. It is
// used because a browser with its own sandbox intact is worth more than a
// browser whose own sandbox was switched off to make the uid work.
export const OS_SANDBOX_PROFILES = Object.freeze(['program', 'browser']);

// Quote one argument for a shell command line.
//
// The pty is allocated by `script`, which runs the command through a shell,
// so the command line has to survive a shell. The encoding is the ordinary
// single-quote encoding and it is total: every byte of the argument arrives
// as the same byte, and a byte that is a quote arrives as a quote.
export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// The number of tasks the real uid owns right now.
//
// The kernel counts RLIMIT_NPROC per real uid and counts threads, not
// processes, so a uid with one process and thirty threads has already used
// thirty of its limit. A limit below this number is not a limit on the
// sandbox: it is a limit on the host, and the host would stop being able to
// fork.
//
// The count is of the whole uid on the host, so it includes every process the
// operator is running. That is the price of the only pid limit an unprivileged
// host offers, and it is why the limit is opt-in and refused when the host's
// current usage has already reached it.
export function countOwnedTasks(uid = process.getuid()) {
  let names;
  try { names = readdirSync('/proc'); } catch { return null; }
  let count = 0;
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    let status;
    try { status = readFileSync(join('/proc', name, 'status'), 'utf8'); } catch { continue; }
    const match = /^Uid:\s+(\d+)/m.exec(status);
    if (!match || Number(match[1]) !== uid) continue;
    const threads = /^Threads:\s+(\d+)/m.exec(status);
    count += threads ? Number(threads[1]) : 1;
  }
  return count;
}

// The number of processes the real uid owns right now.
//
// This is the count an operator reads as "how much of the machine is mine".
// The kernel's own pid limit is counted in threads, and both numbers are
// reported because the limit is refused against the larger of the two.
export function countOwnedProcesses(uid = process.getuid()) {
  let names;
  try { names = readdirSync('/proc'); } catch { return null; }
  let count = 0;
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    let status;
    try { status = readFileSync(join('/proc', name, 'status'), 'utf8'); } catch { continue; }
    const match = /^Uid:\s+(\d+)/m.exec(status);
    if (match && Number(match[1]) === uid) count += 1;
  }
  return count;
}

// Find one of the tools the sandbox needs.
//
// A sandbox that cannot find its tools is refused at configuration time.
// Degrading to a weaker sandbox because a binary is missing is how a
// boundary becomes a suggestion.
function resolveTool(name, binDirs) {
  for (const dir of binDirs) {
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* the next directory is tried */ }
  }
  return null;
}

// Can this host actually confine a program?
//
// The primitives being installed is not the same as the kernel permitting
// them. A container host may have `unshare` on disk and forbid the user
// namespace in the kernel, and a host that forbids it must be reported as
// forbidden rather than as a sandbox that silently does nothing.
//
// The probe asks the kernel, by asking the kernel's own tool to create the
// namespaces and run nothing at all. It is a measurement, not a guess.
// The probe result for one set of binary directories.
//
// The probe costs a fork, so it is done once per host and remembered. The
// answer cannot change while the process is alive in any way that matters:
// a host that forbids the user namespace forbids it for the whole run.
const probeCache = new Map();

export function probeOsSandbox({ binDirs = DEFAULT_BIN_DIRS, profile = 'program' } = {}) {
  const key = (Array.isArray(binDirs) ? binDirs.join('\u0000') : '') + '\u0001' + profile;
  if (probeCache.has(key)) return probeCache.get(key);
  const result = runOsSandboxProbe(binDirs, profile);
  probeCache.set(key, result);
  return result;
}

function runOsSandboxProbe(binDirs, profile) {
  if (process.platform !== 'linux') return { supported: false, reason: 'OS_SANDBOX_UNSUPPORTED_PLATFORM' };
  if (!OS_SANDBOX_PROFILES.includes(profile)) return { supported: false, reason: 'OS_SANDBOX_INVALID_CONFIG' };
  const unshare = resolveTool('unshare', binDirs);
  if (unshare === null) return { supported: false, reason: 'OS_SANDBOX_TOOL_MISSING' };
  const probe = spawnSync(unshare, [...namespaceArgsFor(profile), '--', '/bin/true'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error) return { supported: false, reason: 'OS_SANDBOX_PROBE_FAILED' };
  if (probe.status !== 0) {
    const detail = (probe.stderr || '').trim().split('\n')[0] || 'OS_SANDBOX_PROBE_FAILED';
    return { supported: false, reason: 'OS_SANDBOX_NAMESPACE_REFUSED', detail };
  }
  return { supported: true, reason: null };
}

// The namespace arguments for one profile.
//
// `--fork` is required with a pid namespace so that the program becomes pid 1
// in its own namespace, and `--mount-proc` mounts the procfs that belongs to
// that namespace, so the program sees its own processes and not the host's.
//
// The user namespace is entered two different ways. The program profile maps
// the operator to root inside the namespace, so the program cannot act as the
// operator outside it. The browser profile maps the operator to the operator's
// own uid, because a browser started as root inside the namespace refuses to
// run at all — and a browser that is switched off its own sandbox to be
// allowed to start is a browser that is not confined.
function namespaceArgsFor(profile, uid = process.getuid(), gid = process.getgid()) {
  const user = profile === 'browser'
    ? ['--user', `--map-user=${uid}`, `--map-group=${gid}`]
    : ['--user', '--map-root-user'];
  return [...user, '--mount', '--pid', '--fork', '--mount-proc', '--ipc', '--uts', '--net'];
}

// Create the sandbox.
//
// The declaration it returns is what goes into the review manifest, so the
// reviewer approves the confinement and not only the command.
export function createOsSandbox({ mode = 'locked', binDirs = DEFAULT_BIN_DIRS, limits = OS_SANDBOX_DEFAULT_LIMITS, pty = false, profile = 'program' } = {}) {
  if (mode !== 'linux-isolated') deny('OS_SANDBOX_LOCKED');
  if (process.platform !== 'linux') deny('OS_SANDBOX_UNSUPPORTED_PLATFORM');
  if (!OS_SANDBOX_PROFILES.includes(profile)) deny('OS_SANDBOX_INVALID_CONFIG');
  if (!Array.isArray(binDirs) || binDirs.length < 1 || binDirs.length > 8 || !binDirs.every(dir => typeof dir === 'string' && isAbsolute(dir) && !dir.includes('\0'))) deny('OS_SANDBOX_INVALID_CONFIG');
  if (typeof pty !== 'boolean') deny('OS_SANDBOX_INVALID_CONFIG');
  if (!limits || typeof limits !== 'object') deny('OS_SANDBOX_INVALID_CONFIG');
  for (const key of Object.keys(limits)) {
    if (!OS_SANDBOX_LIMITS.includes(key)) deny('OS_SANDBOX_INVALID_CONFIG');
  }
  const declared = { ...OS_SANDBOX_DEFAULT_LIMITS, ...limits };
  if (!integer(declared.cpuSeconds, 1, 3600)) deny('OS_SANDBOX_INVALID_CONFIG');
  if (!integer(declared.memoryBytes, 67108864, 8589934592)) deny('OS_SANDBOX_INVALID_CONFIG');
  if (declared.processes !== null && !integer(declared.processes, 2, 65536)) deny('OS_SANDBOX_INVALID_CONFIG');
  if (!integer(declared.openFiles, 16, 4096)) deny('OS_SANDBOX_INVALID_CONFIG');
  if (!integer(declared.fileSizeBytes, 0, 1073741824)) deny('OS_SANDBOX_INVALID_CONFIG');

  const unshare = resolveTool('unshare', binDirs);
  const prlimit = resolveTool('prlimit', binDirs);
  if (unshare === null || prlimit === null) deny('OS_SANDBOX_TOOL_MISSING');
  const script = pty ? resolveTool('script', binDirs) : null;
  if (pty && script === null) deny('OS_SANDBOX_TOOL_MISSING');

  // The pid limit is only safe when it is above what the host already owns.
  //
  // The kernel's counter is per real uid and is shared with every process
  // the operator is running, so a limit that is at or below the current
  // usage would refuse the operator's own work as well as the sandbox's.
  //
  // This is checked before the host is probed, because it is a property of
  // the requested configuration and not of the host's permission.
  const owned = countOwnedTasks();
  if (declared.processes !== null && owned !== null && declared.processes <= owned) deny('OS_SANDBOX_PID_LIMIT_UNSAFE');

  // The host must permit the confinement, and the permission is measured
  // rather than assumed. A host that has the tools and forbids the
  // namespaces is refused, because a sandbox that cannot confine is not a
  // sandbox. The probe uses this profile's own namespace arguments, so a
  // host that permits one profile and not the other is told the truth.
  const probe = probeOsSandbox({ binDirs, profile });
  if (!probe.supported) deny(probe.reason);

  // The resource arguments, in the order the kernel wants them.
  //
  // The memory limit is the one that differs between the profiles. A browser
  // reserves a very large virtual address space before it allocates anything,
  // so RLIMIT_AS stops it from starting rather than from using too much, and
  // the browser profile bounds the data segment instead.
  function resourceArgs() {
    const args = [
      `--cpu=${declared.cpuSeconds}`,
      profile === 'browser' ? `--data=${declared.memoryBytes}` : `--as=${declared.memoryBytes}`,
      `--nofile=${declared.openFiles}`,
      `--fsize=${declared.fileSizeBytes}`
    ];
    if (declared.processes !== null) args.push(`--nproc=${declared.processes}`);
    return args;
  }

  // The namespace arguments.
  //
  // `--fork` is required with a pid namespace so that the program becomes
  // pid 1 in its own namespace, and `--mount-proc` mounts the procfs that
  // belongs to that namespace, so the program sees its own processes and not
  // the host's.
  function namespaceArgs() {
    return namespaceArgsFor(profile);
  }

  // The launcher for one program.
  //
  // The program and its arguments are passed as an argument vector, so a
  // value that contains a shell metacharacter is a literal character
  // sequence. The pty is the one place a shell appears, and there the
  // command line is quoted so that the shell sees the same bytes.
  function launcher(program, args) {
    if (typeof program !== 'string' || program.length === 0 || program.includes('\0')) deny('OS_SANDBOX_INVALID_PROGRAM');
    if (!Array.isArray(args) || !args.every(argument => typeof argument === 'string' && !argument.includes('\0'))) deny('OS_SANDBOX_INVALID_PROGRAM');
    const inner = [prlimit, ...resourceArgs(), '--', program, ...args];
    if (pty) {
      const command = inner.map(argument => shellQuote(argument)).join(' ');
      return { program: unshare, args: [...namespaceArgs(), script, '-qec', command, '/dev/null'] };
    }
    return { program: unshare, args: [...namespaceArgs(), ...inner] };
  }

  // The declaration that goes into a review manifest.
  function describe() {
    return {
      schema: OS_SANDBOX_SCHEMA,
      profile,
      namespaces: [...OS_SANDBOX_NAMESPACES],
      limits: { ...declared },
      memoryLimit: profile === 'browser' ? 'data-segment' : 'address-space',
      pty,
      network: 'none'
    };
  }

  return Object.freeze({
    schema: OS_SANDBOX_SCHEMA,
    mode,
    profile,
    pty,
    namespaces: [...OS_SANDBOX_NAMESPACES],
    limits: Object.freeze({ ...declared }),
    launcher,
    describe
  });
}
