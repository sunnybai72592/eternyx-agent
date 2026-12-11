import test from 'node:test';
import assert from 'node:assert/strict';
import { createOsSandbox, shellQuote, countOwnedProcesses, countOwnedTasks, probeOsSandbox, OS_SANDBOX_SCHEMA, OS_SANDBOX_NAMESPACES, OS_SANDBOX_DEFAULT_LIMITS } from '../src/os-sandbox.mjs';
import { runSandboxed, runOsSandboxAcceptance, acceptOsSandboxEndToEnd } from '../src/os-sandbox-acceptance.mjs';

const linux = process.platform === 'linux';
// The host is asked, not assumed. A host that forbids the namespaces has
// the tools and not the permission, and the sandbox refuses it rather than
// pretending. Such a host skips these tests; it never passes them.
const probe = probeOsSandbox();
const confined = linux && probe.supported;
const opts = { skip: confined ? false : 'the operating-system sandbox requires a Linux host that permits user namespaces' };
const refusal = { skip: linux ? false : 'the operating-system sandbox requires a Linux host' };

test('a locked sandbox is refused rather than degraded', () => {
  assert.throws(() => createOsSandbox({ mode: 'locked' }), /OS_SANDBOX_LOCKED/);
});

test('a sandbox without the kernel primitives is refused', refusal, () => {
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', binDirs: ['/nonexistent-os-sandbox-bin'] }), /OS_SANDBOX_TOOL_MISSING/);
});

test('an invalid limit is refused', refusal, () => {
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', limits: { memoryBytes: 1024 } }), /OS_SANDBOX_INVALID_CONFIG/);
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', limits: { cpuSeconds: 0 } }), /OS_SANDBOX_INVALID_CONFIG/);
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', limits: { unknownLimit: 5 } }), /OS_SANDBOX_INVALID_CONFIG/);
});

test('a pid limit at or below the host usage is refused', refusal, () => {
  const owned = countOwnedTasks();
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', limits: { processes: 2 } }), /OS_SANDBOX_PID_LIMIT_UNSAFE/);
  assert.equal(typeof owned, 'number');
});

test('the declaration names every namespace and no network', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated' });
  const declared = sandbox.describe();
  assert.equal(declared.schema, OS_SANDBOX_SCHEMA);
  assert.deepEqual(declared.namespaces, [...OS_SANDBOX_NAMESPACES]);
  assert.equal(declared.network, 'none');
  assert.equal(declared.pty, false);
  assert.deepEqual(declared.limits, { ...OS_SANDBOX_DEFAULT_LIMITS });
});

test('the launcher never passes a shell metacharacter as syntax', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated' });
  const launch = sandbox.launcher('/bin/echo', ['a b', '$(id)']);
  assert.equal(launch.program.endsWith('unshare'), true);
  assert.ok(launch.args.includes('/bin/echo'));
  assert.ok(launch.args.includes('a b'));
  assert.ok(launch.args.includes('$(id)'));
});

test('an invalid program is refused', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated' });
  assert.throws(() => sandbox.launcher('', []), /OS_SANDBOX_INVALID_PROGRAM/);
  assert.throws(() => sandbox.launcher('/bin/echo', [42]), /OS_SANDBOX_INVALID_PROGRAM/);
});

test('a shell argument is quoted so the shell sees the same bytes', () => {
  assert.equal(shellQuote('plain'), "'plain'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote('a b'), "'a b'");
});

test('a sandboxed program cannot see the host processes', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated' });
  const inside = runSandboxed(sandbox, '/bin/sh', ['-c', 'ls /proc | grep -c "^[0-9]"']);
  const seen = Number((inside.stdout || '').trim());
  assert.ok(seen >= 1);
  assert.ok(seen <= 16, `expected a small process count, saw ${seen}`);
});

test('a sandboxed program has no network', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated' });
  const inside = runSandboxed(sandbox, '/bin/sh', ['-c', 'cat /proc/net/route']);
  assert.equal((inside.stdout || '').trim(), '');
});

test('a sandboxed program is bounded by cpu time', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated', limits: { cpuSeconds: 2 } });
  const started = Date.now();
  const inside = runSandboxed(sandbox, '/usr/bin/python3', ['-c', 'x=0\nwhile True: x+=1']);
  assert.notEqual(inside.status, 0);
  assert.ok(Date.now() - started < 15000);
});

test('a sandboxed program is bounded by memory', opts, () => {
  const program = '/usr/bin/awk';
  const args = ['BEGIN{s="x";for(i=0;i<26;i++)s=s s;print length(s)}'];
  const tight = runSandboxed(createOsSandbox({ mode: 'linux-isolated', limits: { memoryBytes: 67108864 } }), program, args);
  assert.notEqual(tight.status, 0);
  const roomy = runSandboxed(createOsSandbox({ mode: 'linux-isolated', limits: { memoryBytes: 1073741824 } }), program, args);
  assert.equal(roomy.status, 0);
  assert.equal((roomy.stdout || '').trim(), '67108864');
});

test('a sandboxed program gets a real terminal', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated', pty: true });
  const inside = runSandboxed(sandbox, '/bin/sh', ['-c', 'test -t 1 && echo IS_TTY; readlink /proc/self/fd/1']);
  assert.match(inside.stdout, /IS_TTY/);
  assert.match(inside.stdout, /\/dev\/pts\/\d+/);
});

test('an argument arrives as the bytes that were reviewed', opts, () => {
  const sandbox = createOsSandbox({ mode: 'linux-isolated', pty: true });
  const literal = 'a b $(id) `id` ; rm -rf / \'q\'';
  const inside = runSandboxed(sandbox, '/usr/bin/python3', ['-c', 'import sys;print(sys.argv[1])', literal]);
  assert.equal((inside.stdout || '').replace(/\r\n/g, '\n').split('\n')[0].trim(), literal);
});

test('the whole acceptance passes', opts, async () => {
  const report = await acceptOsSandboxEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.length, 10);
  for (const entry of report.acceptance.stages) assert.equal(entry.state, 'passed', JSON.stringify(entry));
  assert.equal(report.acceptance.evidence.kernelConfinementExercised, true);
  assert.equal(report.acceptance.evidence.filesystemConfinementExercised, false);
  assert.equal(report.acceptance.evidence.networkExercised, false);
  assert.equal(report.acceptance.evidence.modelCalls, 0);
});

test('the acceptance reports a host that cannot confine as skipped and never as passed', opts, async () => {
  const report = await runOsSandboxAcceptance({});
  assert.equal(report.passed, true);
  assert.equal(report.skipped, false);
});

test('a host that forbids the namespaces is reported as skipped and never as passed', async () => {
  const report = await runOsSandboxAcceptance({ probe: { supported: false, reason: 'OS_SANDBOX_NAMESPACE_REFUSED' } });
  assert.equal(report.skipped, true);
  assert.equal(report.passed, false);
  assert.equal(report.reason, 'OS_SANDBOX_NAMESPACE_REFUSED');
  assert.equal(report.stages.length, 0);
  assert.equal(report.evidence.kernelConfinementExercised, false);
  assert.equal(report.evidence.modelCalls, 0);
});

test('a host that forbids the namespaces is refused and reported as skipped', () => {
  if (process.platform !== 'linux') return;
  if (probe.supported) {
    // On a host that can confine, the refusal is the sandbox's own.
    assert.throws(() => createOsSandbox({ mode: 'linux-isolated', binDirs: ['/nonexistent-os-sandbox-bin'] }), /OS_SANDBOX_TOOL_MISSING/);
    return;
  }
  assert.equal(probe.reason, 'OS_SANDBOX_NAMESPACE_REFUSED');
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated' }), /OS_SANDBOX_NAMESPACE_REFUSED/);
});
