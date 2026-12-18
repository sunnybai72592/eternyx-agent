# The browser on this host

A Linux host has more than one name for the same Chromium. The distribution
package may install it as `google-chrome`, as `chromium`, or as the headless
shell; the binary may sit in `/usr/bin` or under `/usr/lib`. A module that
names one path works on one machine and refuses, confusingly, on the others —
and the refusal it produces reads like a security decision when it is really a
missing file.

So the browser is resolved from a short, explicit list of the places the same
browser is installed, and the list is the whole answer.

## What it does

`src/browser-binary.mjs` exports two things:

- `BROWSER_BINARY_CANDIDATES` — the ordered list of paths a Chromium is
  installed at on Linux.
- `findBrowserBinary(candidates)` — the first candidate that exists **and is
  a file**. A directory at a candidate path is not a browser, so it is skipped
  the same way a missing path is.
- `resolveBrowserBinary(requested, candidates)` — the binary to launch. A
  named binary is honoured exactly as it was given; no particular binary is
  answered from the candidate list.

Both browser runtimes use it:

- `src/governed-browser.mjs` — the confined browser. A named binary that is
  not there is refused with `GOVERNED_BROWSER_BINARY_DENIED`; it is never
  quietly replaced by a different one.
- `src/browser-render-runtime.mjs` — the reviewed render runtime. The same
  resolution, the same refusal (`BROWSER_BINARY_DENIED`).

## What it does not do

It does not install a browser. When no candidate is present the answer is
still a refusal: there is no browser, so there is no browser to confine, and
the refusal must never become a download. The caller decides whether to ask
an operator for a binary.

## Where it is used

- `src/browser-binary.mjs` — the list and the resolution.
- `src/governed-browser.mjs`, `src/browser-render-runtime.mjs` — the two
  runtimes.
- `test/browser-binary.test.mjs` — the resolution rules.
- `test/browser-render-runtime.test.mjs` — the runtime finds the browser on
  the host rather than naming it.
- `src/release-acceptance.mjs` — the leg
  `a-browser-is-resolved-from-the-host-and-never-downloaded`.

## What this does not close

- Resolving a binary by path does not check what the binary is. A file at
  `/usr/bin/chromium` that is not Chromium would be launched and confined the
  same way, and the confinement limits would still apply to it. The signature
  of the browser is not verified; only the confinement is.
- The list is Linux-only. A macOS or Windows host has a different name for
  the same browser and is not covered here.
- A binary outside the list can still be used by naming it explicitly. The
  list is where the runtime looks; it is not a policy about which browser is
  allowed.
- Resolution happens once, at startup. A browser that is removed afterwards
  is not re-checked until the next start.
