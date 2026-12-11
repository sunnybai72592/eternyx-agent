# The governed browser

## What this is

A headless browser that is a tool rather than a fixed function.

The repository already had a browser (`src/browser-render-runtime.mjs`). It
rendered markup the repository generated, on an installed Chrome, with no
kernel confinement: the browser could read the operator's files, could see
every process on the host, and could open a socket. It was safe only because
the markup was safe. That is a rendering function, not a boundary.

`src/governed-browser.mjs` is a browser that renders a document the caller
supplies, inside a confinement made by the operating system, with the
document's own program switched off and with no route out.

## The controls

### Kernel confinement

The browser runs inside six namespaces, made by the kernel:

| namespace | what it takes away |
|---|---|
| `user` | the operator's authority outside the namespace |
| `mount` | a mount the browser makes does not escape to the host |
| `pid` | the browser cannot see or signal the host's processes |
| `ipc` | the browser cannot reach another process's shared memory |
| `uts` | the hostname the browser reports is its own |
| `net` | the browser has no interface, no route and no way out |

The browser uses a dedicated sandbox profile
(`createOsSandbox({mode:'linux-isolated',profile:'browser'})`) for two
reasons that were both measured:

* **Identity uid mapping, not `--map-root-user`.** A browser that believes
  it is root refuses to start at all ("Running as root without --no-sandbox
  is not supported"). Switching off its own sandbox to work around that
  would trade a real boundary for a real boundary, so the browser keeps its
  own sandbox and keeps its own uid instead. The user namespace is therefore
  a weaker boundary in this profile than in the program profile, and the
  declaration says so (`profile: 'browser'`).
* **`RLIMIT_DATA`, not `RLIMIT_AS`.** A browser reserves a very large
  virtual address space before it allocates anything. An address-space limit
  stops the browser from starting rather than from using too much memory;
  measured, `--as=68719476736` timed out and `--as=137438953472` was
  needed to start at all. The data-segment limit is the knob that bounds
  what the browser actually uses, and the kernel's own answer is read back
  out of `/proc/<pid>/limits` by the acceptance suite.

### No page scripts

The page's script execution is disabled through the browser's protocol
before the document is loaded (`Emulation.setScriptExecutionDisabled`). A
document with a `<script>` in it is still rendered, and the script never
runs. The measurement is the document's own marker: the acceptance suite
renders a document that sets `window.__eternyxProbe` and asserts that the
marker is still `undefined` afterwards.

### No network

Two independent mechanisms:

* the `net` namespace has no interface, so there is nothing to connect to;
* the browser is told at the protocol layer that every URL is blocked
  (`Network.setBlockedURLs({urls:['*']})`), so the block does not depend on
  the namespace alone.

The acceptance suite measures this by serving a fixture on the host's
loopback and showing that a program inside the namespace cannot reach it
while the host itself can.

### The DevTools protocol over pipes, not a port

A governed browser inside an empty network namespace cannot be driven over
TCP, because there is no interface to bind a port to. So the browser is
driven over the DevTools protocol on file descriptors 3 and 4, framed with
null bytes. There is no port to connect to and no port to attack.

### The observation is not the page

The operator reads the result through the inspector, not through the
document. The document cannot move the observation because the document
cannot run a program, and the expression that reads the result is evaluated
by the browser.

### The review commits to the confinement

The manifest carries the whole sandbox declaration — the profile, the
namespaces, the limits, the memory limit kind — and the review hash is the
hash of that manifest. Change the limits and the review hash changes, so an
approval that was given no longer applies. The acceptance suite asserts
that two sandboxes with different limits produce different review hashes.

### One surface for egress

The browser is not an egress path. It has no route out and it fetches
nothing. Fetching is the job of the external action surface
(`src/external-action.mjs`), which is the one surface that carries a
derived idempotency key, a receipt and an audit entry for every action that
leaves the machine.

## How to use it

```js
import { createGovernedBrowser } from './src/governed-browser.mjs';
import { createOsSandbox } from './src/os-sandbox.mjs';

const browser = createGovernedBrowser({
  mode: 'offline-rehearsal',
  scope: { actor: 'browser-operator', tenant: 'local' },
  origins: [{ id: 'fixture', paths: ['/page'] }],
  sandbox: createOsSandbox({ mode: 'linux-isolated', profile: 'browser' })
});

const prepared = browser.prepare({ actor: 'browser-operator', tenant: 'local' }, {
  eventId: 'render-1',
  originId: 'fixture',
  path: '/page',
  html: '<!doctype html><html><head><title>Governed</title></head><body><h1>Hello</h1></body></html>'
});

// The reviewer approves the manifest, and the confirmation is the hash.
const run = await browser.execute({ actor: 'browser-operator', tenant: 'local' }, {
  id: prepared.id,
  reviewHash: prepared.reviewHash,
  confirmation: 'APPROVE ' + prepared.reviewHash
});

run.result.observation;  // { title, text, links, scripts, marker }
run.result.kernel;       // the pid, the kernel's limits and the namespaces
```

## Acceptance

```sh
npm run accept:governed-browser
```

Nine stages, every one of them a measurement:

1. the confinement is declared before anything runs;
2. a document is rendered and observed;
3. the page cannot run a program;
4. the kernel applied the declared limits and the process is in a namespace
   the host is not in;
5. the browser has no network and the host's loopback is not its loopback;
6. the review hash commits to the confinement;
7. the refusals: a locked browser, an undeclared origin, an undeclared
   path, an oversized document, a foreign scope, a wrong approval;
8. the render key is derived and a replay is the same render;
9. what was and was not exercised.

On a host that forbids the user namespace the suite is **skipped**, never
passed, and the report carries the reason.

## What this does not close

* **The filesystem is not pivoted.** The browser can still read what the
  operator can read. The mount namespace stops a mount from escaping; it
  does not stop a read.
* **The user namespace is weaker in the browser profile.** The browser
  keeps the operator's uid inside the namespace, because a browser with its
  own sandbox intact is worth more than a browser whose own sandbox was
  switched off. The boundary there is the browser's own sandbox plus the
  namespaces, not the uid change.
* **The browser renders bytes, it does not fetch them.** The bytes are the
  caller's to supply and the origin declaration is about attribution and
  the receipt, not about a fetch the browser performs. A caller that wants a
  fetched document must go through the external action surface.
* **The confinement is the kernel's, not this repository's.** A host
  without the primitives is refused rather than degraded, and the suite on
  such a host is skipped.
* **The suite exercises a loopback fixture and a data document.** No public
  origin was contacted, no hosted model was called, and the model-call count
  in the report is zero.
* **The observation is a text extraction.** The browser is asked for the
  title, the visible text, the link count and the script count. It is not a
  screenshot, not a layout engine result and not a visual regression suite.
