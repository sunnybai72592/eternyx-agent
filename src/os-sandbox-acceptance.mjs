// The operating-system sandbox acceptance.
//
// Everything else in this repository checks that the system's own records
// agree with each other. This suite checks something the kernel does: it
// puts a program inside a real confinement and then tries, adversarially, to
// get out of it.
//
// The adversary here is the system itself. It asks the questions a person
// would ask of a claim that "the sandbox keeps the program in": does the
// program see the host's processes, can it reach the network, can it run
// forever, can it eat all the memory, can it fork without bound, is it
// really on a terminal, and does an argument arrive as the bytes that were
// reviewed.
//
// Each question is asked by running a program and measuring what the program
// observed. Nothing here asserts a policy; every assertion is a measurement
// of the kernel's behaviour.
//
// The pid limit is the one limit the kernel counts for the whole real uid
// and not for the sandbox alone, so the suite sets it above the host's
// current usage and never below. That is the honest shape of the limit: it
// bounds the operator's processes, it does not bound only the sandbox's.
//
// What this does not close: the filesystem is not pivoted, so a sandboxed
// program can still read what the operator can read. The user namespace is
// unprivileged, so it is a boundary against a program trying to escape and
// not a boundary against the kernel. The pid limit is shared with every
// process the operator owns. And the suite exercises a Linux host that has
// the primitives; a host without them is refused by the sandbox rather than
// degraded.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import http from 'node:http';
import {
  OS_SANDBOX_SCHEMA,
  OS_SANDBOX_NAMESPACES,
  OS_SANDBOX_DEFAULT_LIMITS,
  createOsSandbox,
  countOwnedProcesses,
  countOwnedTasks,
  probeOsSandbox
} from './os-sandbox.mjs';

export const OS_SANDBOX_ACCEPTANCE_SCHEMA = 'eternyx-os-sandbox-acceptance-v1';

const deny = code => { throw Error(code); };

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

// Run one program inside the sandbox and report what the program saw.
//
// The launcher is used directly rather than a shell, so the argument vector
// is exactly what the kernel receives.
export function runSandboxed(sandbox, program, args, { timeoutMs = 30000 } = {}) {
  const launch = sandbox.launcher(program, args);
  const result = spawnSync(launch.program, launch.args, { encoding: 'utf8', timeout: timeoutMs });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? result.error.code ?? String(result.error) : null
  };
}

// The number of processes the host has right now.
function hostProcessCount() {
  return readdirSync('/proc').filter(name => /^[0-9]+$/.test(name)).length;
}

export async function runOsSandboxAcceptance({ limits = {}, pty = false, probe = null } = {}) {
  const stages = [];

  // A host that cannot confine is reported, not failed.
  //
  // The primitives being installed is not the same as the kernel permitting
  // them, and a host that forbids the namespaces must not be reported as a
  // sandbox that works. The probe measures the host, and an unsupported host
  // is skipped with a reason and never passed.
  const host = probe ?? probeOsSandbox();
  if (!host.supported) {
    return {
      schema: OS_SANDBOX_ACCEPTANCE_SCHEMA,
      passed: false,
      skipped: true,
      reason: host.reason,
      stages,
      evidence: {
        namespaces: [...OS_SANDBOX_NAMESPACES],
        defaultLimits: { ...OS_SANDBOX_DEFAULT_LIMITS },
        kernelConfinementExercised: false,
        filesystemConfinementExercised: false,
        networkExercised: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  }

  // 1. The confinement is declared, and the declaration is the whole thing.
  stages.push(await stage('the-confinement-is-declared-before-anything-runs', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits, pty });
    const declared = sandbox.describe();
    if (declared.schema !== OS_SANDBOX_SCHEMA) deny('OS_SANDBOX_SCHEMA_MISMATCH');
    if (JSON.stringify(declared.namespaces) !== JSON.stringify([...OS_SANDBOX_NAMESPACES])) deny('OS_SANDBOX_NAMESPACES_MISMATCH');
    if (declared.network !== 'none') deny('OS_SANDBOX_NETWORK_DECLARED');
    if (declared.limits.cpuSeconds < 1) deny('OS_SANDBOX_CPU_LIMIT_MISSING');
    if (declared.limits.memoryBytes < 67108864) deny('OS_SANDBOX_MEMORY_LIMIT_MISSING');
    if (declared.limits.openFiles < 16) deny('OS_SANDBOX_FILE_LIMIT_MISSING');
    if (declared.limits.fileSizeBytes < 0) deny('OS_SANDBOX_SIZE_LIMIT_MISSING');
    return {
      schema: declared.schema,
      namespaces: declared.namespaces,
      limits: declared.limits,
      pty: declared.pty,
      network: declared.network
    };
  }));

  // 2. The pid namespace is real: the program sees its own processes and
  //    not the host's.
  stages.push(await stage('a-sandboxed-program-cannot-see-the-host-processes', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits });
    const inside = runSandboxed(sandbox, '/bin/sh', ['-c', 'ls /proc | grep -c "^[0-9]"']);
    const seen = Number((inside.stdout || '').trim());
    const host = hostProcessCount();
    if (!Number.isFinite(seen) || seen < 1) deny('OS_SANDBOX_PID_NAMESPACE_NOT_ENTERED');
    if (seen > 16) deny('OS_SANDBOX_PID_NAMESPACE_NOT_ISOLATED');
    if (host <= seen) deny('OS_SANDBOX_HOST_COUNT_NOT_COMPARABLE');
    return { processesSeenInside: seen, processesOnHost: host };
  }));

  // 3. The network namespace is real: the loopback the host serves on is
  //    not the loopback the program sees.
  stages.push(await stage('a-sandboxed-program-has-no-network', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits });
    const server = http.createServer((request, response) => response.end('host-secret'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const inside = runSandboxed(sandbox, '/usr/bin/python3', [
        '-c',
        `import socket,sys\ntry:\n    s=socket.create_connection(("127.0.0.1",${port}),2)\n    print("connected:"+s.recv(64).decode())\nexcept OSError as e:\n    print("refused:"+str(e.errno))`
      ]);
      const out = (inside.stdout || '').trim();
      if (out.startsWith('connected:')) deny('OS_SANDBOX_NETWORK_NOT_ISOLATED');
      if (!out.startsWith('refused:')) deny('OS_SANDBOX_NETWORK_PROBE_INCONCLUSIVE');
      // The host itself can still reach its own server, so the refusal is
      // the namespace and not a broken fixture.
      const outside = await new Promise(resolve => {
        const request = http.get({ host: '127.0.0.1', port, path: '/' }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        request.on('error', () => resolve(null));
      });
      if (outside !== 'host-secret') deny('OS_SANDBOX_NETWORK_FIXTURE_BROKEN');
      return { hostPort: port, inside: out, hostReached: true };
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }));

  // 4. The cpu limit is real: a program that spins is stopped at the limit.
  stages.push(await stage('a-sandboxed-program-is-bounded-by-cpu-time', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits: { ...limits, cpuSeconds: 2 } });
    const started = Date.now();
    const inside = runSandboxed(sandbox, '/usr/bin/python3', ['-c', 'x=0\nwhile True: x+=1']);
    const elapsed = Date.now() - started;
    if (inside.error) deny('OS_SANDBOX_CPU_PROBE_FAILED');
    if (inside.status === 0) deny('OS_SANDBOX_CPU_LIMIT_NOT_ENFORCED');
    if (elapsed > 15000) deny('OS_SANDBOX_CPU_LIMIT_TOO_LATE');
    return { exitStatus: inside.status, signal: inside.signal, elapsedMs: elapsed, cpuSeconds: 2 };
  }));

  // 5. The memory limit is real: the same program fails under a small
  //    address space and succeeds under a large one.
  stages.push(await stage('a-sandboxed-program-is-bounded-by-memory', async () => {
    const program = '/usr/bin/awk';
    const args = ['BEGIN{s="x";for(i=0;i<26;i++)s=s s;print length(s)}'];
    const small = createOsSandbox({ mode: 'linux-isolated', limits: { ...limits, memoryBytes: 67108864 } });
    const tight = runSandboxed(small, program, args);
    if (tight.status === 0) deny('OS_SANDBOX_MEMORY_LIMIT_NOT_ENFORCED');
    const large = createOsSandbox({ mode: 'linux-isolated', limits: { ...limits, memoryBytes: 1073741824 } });
    const roomy = runSandboxed(large, program, args);
    if (roomy.status !== 0) deny('OS_SANDBOX_MEMORY_LIMIT_TOO_TIGHT');
    if ((roomy.stdout || '').trim() !== '67108864') deny('OS_SANDBOX_MEMORY_PROBE_INCONCLUSIVE');
    return { smallExitStatus: tight.status, largeExitStatus: roomy.status, output: (roomy.stdout || '').trim() };
  }));

  // 6. The pid limit is real: a fork storm is stopped.
  //
  //    The limit is set above the host's current usage because the kernel
  //    counts it for the whole real uid. The measurement is that the storm
  //    stops and that it stops at or below the declared limit.
  stages.push(await stage('a-sandboxed-program-is-bounded-by-process-count', async () => {
    const owned = countOwnedTasks();
    const limit = Math.max(256, (owned ?? 0) + 64);
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits: { ...limits, processes: limit } });
    const inside = runSandboxed(sandbox, '/usr/bin/python3', [
      '-c',
      'import os,time\nn=0\ntry:\n    while n < 100000:\n        pid=os.fork()\n        if pid == 0:\n            time.sleep(30)\n            os._exit(0)\n        n += 1\nexcept OSError as e:\n    print("stopped:%d:%d" % (n, e.errno))\nprint("forks:%d" % n)'
    ], { timeoutMs: 60000 });
    const stopped = /stopped:(\d+):(\d+)/.exec(inside.stdout || '');
    if (!stopped) deny('OS_SANDBOX_PID_LIMIT_NOT_ENFORCED');
    const forks = Number(stopped[1]);
    if (forks > limit) deny('OS_SANDBOX_PID_LIMIT_EXCEEDED');
    if (forks < 1) deny('OS_SANDBOX_PID_PROBE_INCONCLUSIVE');
    return { declaredLimit: limit, hostTasksAtStart: owned, forksBeforeRefusal: forks, errno: Number(stopped[2]) };
  }));

  // 7. A pseudo-terminal is a pseudo-terminal.
  stages.push(await stage('a-sandboxed-program-gets-a-real-terminal', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits, pty: true });
    const inside = runSandboxed(sandbox, '/bin/sh', ['-c', 'test -t 1 && echo IS_TTY; readlink /proc/self/fd/1']);
    const out = inside.stdout || '';
    if (!out.includes('IS_TTY')) deny('OS_SANDBOX_PTY_NOT_ALLOCATED');
    const match = /\/dev\/pts\/\d+/.exec(out);
    if (!match) deny('OS_SANDBOX_PTY_DEVICE_MISSING');
    return { terminal: true, device: match[0] };
  }));

  // 8. An argument arrives as the bytes that were reviewed.
  stages.push(await stage('an-argument-arrives-as-the-bytes-that-were-reviewed', async () => {
    const sandbox = createOsSandbox({ mode: 'linux-isolated', limits, pty: true });
    const literal = 'a b $(id) `id` ; rm -rf / | tee "x" \'q\'';
    const inside = runSandboxed(sandbox, '/usr/bin/python3', ['-c', 'import sys;print(sys.argv[1])', literal]);
    const printed = (inside.stdout || '').replace(/\r\n/g, '\n').split('\n')[0].trim();
    if (printed !== literal) deny('OS_SANDBOX_ARGUMENT_MUTATED');
    return { argument: literal, received: printed };
  }));

  // 9. The refusal paths: a host without the primitives is refused, not
  //    degraded.
  stages.push(await stage('a-host-without-the-primitives-is-refused', async () => {
    const refused = [];
    try {
      createOsSandbox({ mode: 'locked' });
    } catch (error) {
      refused.push(error.message);
    }
    try {
      createOsSandbox({ mode: 'linux-isolated', binDirs: ['/nonexistent-os-sandbox-bin'] });
    } catch (error) {
      refused.push(error.message);
    }
    try {
      createOsSandbox({ mode: 'linux-isolated', limits: { processes: 2 } });
    } catch (error) {
      refused.push(error.message);
    }
    try {
      createOsSandbox({ mode: 'linux-isolated', limits: { memoryBytes: 1024 } });
    } catch (error) {
      refused.push(error.message);
    }
    if (!refused.includes('OS_SANDBOX_LOCKED')) deny('OS_SANDBOX_LOCKED_NOT_REFUSED');
    if (!refused.includes('OS_SANDBOX_TOOL_MISSING')) deny('OS_SANDBOX_TOOL_MISSING_NOT_REFUSED');
    if (!refused.includes('OS_SANDBOX_PID_LIMIT_UNSAFE')) deny('OS_SANDBOX_PID_LIMIT_UNSAFE_NOT_REFUSED');
    if (!refused.includes('OS_SANDBOX_INVALID_CONFIG')) deny('OS_SANDBOX_INVALID_CONFIG_NOT_REFUSED');
    return { refusals: refused };
  }));

  // 10. What was and was not exercised.
  stages.push(await stage('the-report-names-what-was-and-was-not-exercised', () => {
    const ownedProcesses = countOwnedProcesses();
    const ownedTasks = countOwnedTasks();
    return {
      kernelConfinementExercised: true,
      filesystemConfinementExercised: false,
      networkExercised: false,
      hostedVerified: false,
      modelCalls: 0,
      hostProcesses: ownedProcesses,
      hostTasks: ownedTasks
    };
  }));

  const failed = stages.filter(entry => entry.state !== 'passed');
  return {
    schema: OS_SANDBOX_ACCEPTANCE_SCHEMA,
    passed: failed.length === 0,
    skipped: false,
    reason: null,
    stages,
    evidence: {
      namespaces: [...OS_SANDBOX_NAMESPACES],
      defaultLimits: { ...OS_SANDBOX_DEFAULT_LIMITS },
      kernelConfinementExercised: true,
      filesystemConfinementExercised: false,
      networkExercised: false,
      hostedVerified: false,
      modelCalls: 0
    }
  };
}

// The operator-facing entry point.
export async function acceptOsSandboxEndToEnd({ keep = false } = {}) {
  const acceptance = await runOsSandboxAcceptance({});
  return {
    schema: 'eternyx-os-sandbox-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    kernelConfinementExercised: acceptance.evidence.kernelConfinementExercised,
    filesystemConfinementExercised: false,
    networkExercised: false
  };
}
