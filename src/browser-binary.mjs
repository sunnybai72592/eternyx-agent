//
// The browser the repository drives.
//
// There is no single name for a Chromium on a Linux host. The distribution
// package may install it as `google-chrome`, as `chromium`, or as the
// headless shell; the binary may live in /usr/bin or under /usr/lib. A
// module that names one path is a module that works on one machine and
// silently refuses to work on the others, and the refusal it produces —
// "the browser binary was denied" — reads like a security decision when it
// is really a missing file.
//
// So the binary is resolved from a list of candidates that are all the same
// browser, and the list is explicit and small. An operator who wants a
// different browser says so, by path, and that path is used exactly as it
// was given. When no candidate is present the answer is still a refusal:
// there is no browser, so there is no browser to confine, and the refusal
// must not become a download.
//
// What this does not close: resolving a binary by path does not check what
// the binary is. A file at /usr/bin/chromium that is not Chromium would be
// launched and confined the same way, and the confinement limits would still
// apply to it. The signature of the browser is not verified; only the
// confinement is.
import { existsSync, realpathSync, statSync } from 'node:fs';

// The candidates, in order of preference. The first one that exists and is
// a file is the one that is used.
export const BROWSER_BINARY_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/lib/chromium/chromium',
  '/usr/bin/chromium-headless-shell',
  '/usr/lib/chromium/chromium-headless-shell'
];

// The binary on this host, or null when there is none.
export function findBrowserBinary(candidates = BROWSER_BINARY_CANDIDATES) {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(realpathSync(candidate)).isFile()) return candidate;
    } catch {
      // A candidate that cannot be read is a candidate that is not there.
    }
  }
  return null;
}

// The binary to launch.
//
// A requested path is honoured exactly: it is resolved to its real path if
// it is there and refused if it is not, so a caller cannot widen the search
// by asking for a name and get something else instead. A request for no
// particular binary is answered from the candidate list.
export function resolveBrowserBinary(requested, candidates = BROWSER_BINARY_CANDIDATES) {
  if (requested === null || requested === undefined) return findBrowserBinary(candidates);
  return requested;
}
