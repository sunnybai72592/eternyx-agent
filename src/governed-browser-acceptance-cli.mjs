// Operator CLI for the governed browser acceptance.
//
//   run      run the acceptance that measures the browser's confinement
//   catalog  show the confinement this host would apply to a browser
//
// The acceptance renders a document inside real kernel namespaces and
// measures what the kernel did. It reaches no public origin, consults no
// model, and the report says so rather than implying otherwise.
import { acceptGovernedBrowserEndToEnd, runGovernedBrowserAcceptance } from './governed-browser-acceptance.mjs';
import { createGovernedBrowser, GOVERNED_BROWSER_MAX_BYTES } from './governed-browser.mjs';
import { createOsSandbox, probeOsSandbox } from './os-sandbox.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/governed-browser-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_BROWSER_COMMAND');
    const report = await acceptGovernedBrowserEndToEnd();
    say(report);
    // A host that cannot confine is skipped, and a skipped run is neither a
    // failure of the system nor a pass.
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_BROWSER_COMMAND');
    let declared = null;
    let refusal = null;
    try {
      declared = createOsSandbox({ mode: 'linux-isolated', profile: 'browser' }).describe();
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    let browser = null;
    try {
      browser = createGovernedBrowser({
        mode: 'offline-rehearsal',
        scope: { actor: 'catalog', tenant: 'local' },
        origins: [{ id: 'example', paths: ['/page'] }],
        sandbox: createOsSandbox({ mode: 'linux-isolated', profile: 'browser' })
      }).catalog();
    } catch (error) {
      browser = { refusal: error instanceof Error ? error.message : String(error) };
    }
    say({
      schema: 'eternyx-governed-browser-catalog-v1',
      declared,
      refusal,
      origins: browser,
      probe: probeOsSandbox({ profile: 'browser' }),
      maxBytes: GOVERNED_BROWSER_MAX_BYTES
    });
    return;
  }
  deny('INVALID_BROWSER_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'BROWSER_COMMAND_FAILED'); process.exitCode = 1; }
