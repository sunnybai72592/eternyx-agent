// Operator CLI for the operating-system sandbox acceptance.
//
//   run      run the acceptance that measures the kernel's confinement
//   catalog  show the confinement this host would apply
//
// The acceptance spawns programs inside real kernel namespaces and measures
// what they observed. It reaches no network, consults no model, and the
// report says so rather than implying otherwise.
import { acceptOsSandboxEndToEnd, runOsSandboxAcceptance } from './os-sandbox-acceptance.mjs';
import { createOsSandbox, countOwnedProcesses, countOwnedTasks, probeOsSandbox, OS_SANDBOX_DEFAULT_LIMITS } from './os-sandbox.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/os-sandbox-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_SANDBOX_COMMAND');
    const report = await acceptOsSandboxEndToEnd();
    say(report);
    // A host that cannot confine is skipped, and a skipped run is not a
    // failure of the system and is not a pass either.
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_SANDBOX_COMMAND');
    let declared = null;
    let refusal = null;
    try {
      declared = createOsSandbox({ mode: 'linux-isolated' }).describe();
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    say({
      schema: 'eternyx-os-sandbox-catalog-v1',
      declared,
      refusal,
      probe: probeOsSandbox(),
      defaultLimits: { ...OS_SANDBOX_DEFAULT_LIMITS },
      hostProcesses: countOwnedProcesses(),
      hostTasks: countOwnedTasks()
    });
    return;
  }
  deny('INVALID_SANDBOX_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'SANDBOX_COMMAND_FAILED'); process.exitCode = 1; }
