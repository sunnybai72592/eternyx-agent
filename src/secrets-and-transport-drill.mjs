// The secrets and transport drill.
//
// P5 asks for three things at once: no credential is in a file, a log or an
// image; the link to the outside is TLS; and a foreign `Host` is refused.
// This drill proves the parts that can be proved on a machine that has no
// deployment, and it is explicit about the part it cannot.
//
//   * **the scanner is not vacuous** — a synthetic credential is written to a
//     temporary file and the scanner has to find it. A scan that reports
//     nothing because it never looks is not a result, so the positive
//     control runs first and a scanner that misses the synthetic value fails
//     the drill.
//   * **the files** — every file the repository tracks is read and scanned.
//     A finding is a rule, a file, a line and a column: the value that
//     matched is never part of the finding, because a scanner that printed
//     the secret would put it into the next log line.
//   * **the build context and the published artifact** — the context a
//     container would be built from is computed from the ignore policy, and
//     the artifact this repository publishes is built and read. The
//     credential-bearing files on the machine are excluded by that policy,
//     and the report says which ones.
//   * **the logs** — the live preview runtime is started with its real
//     logger, a request carrying a credential in a header and in a query
//     string is made, and the log lines are read. The lines have to exist
//     (a logger that never ran proves nothing) and they have to be free of
//     the credential.
//   * **the link to the outside is TLS** — the real transports are asked
//     for a plaintext endpoint and each refuses with its own named reason.
//   * **a foreign `Host` is refused** — the operator workspace is asked for
//     a request carrying someone else's `Host` and answers 403, and the
//     right `Host` is answered.
//
// The identity half is named, not claimed. "The answer is keyed to a real
// identity" is proved by the real P2 drills, which need a hosted database;
// this drill does not run them and does not pretend to.
//
// What this does not close: this drill reads the working tree, the build
// context and the log lines of one process on one machine. It cannot see a
// secret that was committed and later removed, a secret that was encoded
// before it was written down, a credential in a container image that is
// built elsewhere, or the logs of a deployment that is not this machine. The
// preview runtime sits behind a TLS-terminating proxy, so the `Host` refusal
// is proved on the operator workspace rather than on the proxy's own edge.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { scanForCredentials } from './secret-scan.mjs';
import { buildPreview } from '../scripts/build-edge-preview.mjs';
import { startPreviewRuntime } from './preview-runtime.mjs';
import { startLocalWeb } from './local-web.mjs';
import { createHostedProviderAdapter, createHostedProviderScreener } from './hosted-provider.mjs';
import { createChannelTransport, createChannelScreener } from './channel-delivery.mjs';
import { createAuditSinkTransport, createAuditSinkScreener } from './audit-sink.mjs';

export const SECRETS_AND_TRANSPORT_DRILL_SCHEMA = 'eternyx-secrets-and-transport-drill-v1';

const deny = code => { throw Error(code); };

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

// Files that are not text and are never worth reading as text.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tgz',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.webm', '.sqlite', '.sqlite3',
  '.wasm', '.so', '.dylib', '.dll', '.exe'
]);

// A directory that is never part of a build context and never a source of
// credentials.
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'coverage', '.eternyx', '.ideavo']);

// The synthetic credential used by the positive controls.
//
// It is assembled at run time from parts on purpose: a scanner must find the
// value when it is written down, and the repository must not contain the
// value written down. The pieces are not a secret and are not one when they
// are joined either.
function syntheticCredential() {
  return 'Zq7mTn4p' + 'Lx2vRk9w' + 'Bv3cHs6d';
}

// The same idea for a credential inside a connection URL.
function syntheticDatabaseUrl() {
  return 'postgres://agent:' + syntheticCredential() + '@db.example.test:5432/agent';
}

function isTextFile(relativePath) {
  const dot = relativePath.lastIndexOf('.');
  if (dot < 0) return true;
  const extension = relativePath.slice(dot).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return false;
  return true;
}

// Every file under the root, as paths relative to it.
function walkFiles(root) {
  const found = [];
  const visit = directory => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        visit(absolute);
      } else if (entry.isFile()) {
        found.push(relative(root, absolute).split(sep).join('/'));
      }
    }
  };
  visit(root);
  return found;
}

// The files the repository tracks. Git is asked because it is the truth
// about what is in the repository; when it is not available the walk is the
// fallback and the report says which one was used.
function trackedFiles(root) {
  try {
    const output = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const files = output.split('\0').filter(Boolean);
    if (files.length > 0) return { files, source: 'git' };
  } catch {
    // The repository is not a git checkout. The walk is used instead.
  }
  return { files: walkFiles(root), source: 'filesystem' };
}

// The ignore policy.
//
// The patterns are the docker-style ones: a name, a path, `*` and `?`, a
// trailing `/` for a directory and a leading `!` to put a file back. The
// last pattern that matches a path decides it, which is the same rule the
// builder uses.
function ignoreRules(text) {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
    .map(line => {
      const negated = line.startsWith('!');
      const pattern = negated ? line.slice(1) : line;
      const directory = pattern.endsWith('/');
      const bare = directory ? pattern.slice(0, -1) : pattern;
      return { negated, directory, matcher: patternToRegExp(bare) };
    });
}

// A pattern becomes a regular expression without a sentinel character: `*`
// matches within one path segment, `**` matches across them, and `?` matches
// one character.
function patternToRegExp(bare) {
  let expression = '';
  for (let index = 0; index < bare.length; index += 1) {
    const character = bare[index];
    if (character === '*') {
      if (bare[index + 1] === '*') {
        expression += '.*';
        index += 1;
        if (bare[index + 1] === '/') index += 1;
      } else {
        expression += '[^/]*';
      }
    } else if (character === '?') {
      expression += '.';
    } else {
      expression += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + expression + '$');
}

function isIgnored(rules, relativePath) {
  let excluded = false;
  for (const rule of rules) {
    const basename = relativePath.split('/').pop();
    const matched = rule.matcher.test(relativePath) || rule.matcher.test(basename);
    if (!matched) continue;
    excluded = !rule.negated;
  }
  return excluded;
}

// The files a container would be built from: everything in the working tree
// that the ignore policy does not exclude.
function buildContext(root, rules) {
  const files = walkFiles(root).filter(path => !isIgnored(rules, path));
  return files;
}

const NUL = String.fromCharCode(0);

// Reading a file and scanning it. The value that matched is never returned.
function scanFile(root, relativePath) {
  const absolute = join(root, relativePath.split('/').join(sep));
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch {
    return null;
  }
  if (text.includes(NUL)) return null;
  return scanForCredentials(text, { label: relativePath });
}

function scanSet(root, files) {
  const findings = [];
  let scanned = 0;
  for (const relativePath of files) {
    if (!isTextFile(relativePath)) continue;
    const result = scanFile(root, relativePath);
    if (result === null) continue;
    scanned += 1;
    for (const finding of result.findings) findings.push(finding);
  }
  return { scanned, findings };
}

// The positive control.
//
// A synthetic credential is written to a temporary file and the scanner has
// to find it. This is what makes the rest of the scan mean something: a
// scanner that finds nothing is only meaningful when it can find something.
function scannerPositiveControl() {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-secret-control-'));
  try {
    const file = join(directory, 'fixture.mjs');
    const value = syntheticCredential();
    writeFileSync(file, 'const apiKey = "' + value + '";\n');
    const result = scanForCredentials(readFileSync(file, 'utf8'), { label: 'fixture.mjs' });
    return {
      detected: result.findings.length > 0,
      rules: result.findings.map(finding => finding.rule),
      // The finding names the place and not the value. This is checked here
      // so a future change to the scanner cannot quietly start printing
      // credentials into a report.
      carriesNoValue: result.findings.every(finding => !JSON.stringify(finding).includes(value))
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The logs.
//
// The real preview runtime is started with its real logger, and a request is
// made that carries a credential in a header and in the query string. The
// log lines have to exist and have to be free of the credential.
async function logProof() {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-secret-logs-'));
  const lines = [];
  const service = await startPreviewRuntime({
    port: 0,
    host: '127.0.0.1',
    accountsPath: join(directory, 'accounts.sqlite'),
    logger: entry => lines.push(entry)
  });
  try {
    const value = syntheticCredential();
    const response = await fetch(service.origin + '/api/health?token=' + encodeURIComponent(value), {
      headers: { authorization: 'Bearer ' + value, 'x-api-key': value }
    });
    await response.text();
    // The log line is written when the response finishes. Give the event
    // loop the turn it needs before the lines are read.
    await new Promise(resolve => setTimeout(resolve, 50));
    const serialised = lines.map(entry => JSON.stringify(entry)).join('\n');
    const scan = scanForCredentials(serialised, { label: 'preview-runtime.log' });
    const health = lines.find(entry => entry && entry.path === '/api/health');
    return {
      requestsLogged: lines.length,
      loggerRan: lines.length > 0,
      // The route was logged without its query string, so a credential in the
      // query never reached the line in the first place.
      pathCarriesNoQuery: health !== undefined && !String(health.path).includes('?'),
      requestIdPresent: lines.every(entry => typeof entry.requestId === 'string' && entry.requestId.length > 0),
      credentialAbsent: !serialised.includes(value),
      credentialRules: scan.findings.map(finding => finding.rule)
    };
  } finally {
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

// The published artifact.
//
// The build this repository publishes is built into a temporary directory and
// every file in it is read. An artifact that carries a credential is a leak
// that a scanner on the source tree would never see.
function imageArtifactProof(root) {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-secret-image-'));
  try {
    const output = join(directory, 'artifact');
    const files = buildPreview(output);
    const scan = scanSet(output, files.map(name => name.split(sep).join('/')));
    return {
      files: files.length,
      scanned: scan.scanned,
      findings: scan.findings,
      clean: scan.findings.length === 0
    };
  } catch (error) {
    return {
      files: 0,
      scanned: 0,
      findings: [],
      clean: false,
      error: error instanceof Error ? error.message : 'IMAGE_BUILD_FAILED'
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// A request with a chosen `Host` header.
//
// The `Host` header cannot be set with `fetch`, so the request is made
// directly. The answer is the status and the body, never a header echo.
function requestWithHost({ host, port, path, hostHeader }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host, port, path, method: 'GET', headers: { Host: hostHeader } },
      response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({
          status: response.statusCode,
          body: Buffer.concat(chunks).toString('utf8')
        }));
      }
    );
    request.on('error', reject);
    request.end();
  });
}

// The foreign `Host` refusal.
//
// The operator workspace is asked for a request that claims to be for
// somebody else's host, and it answers 403. The right `Host` is asked for
// too, so a refusal that is really a broken server cannot pass for a
// refusal.
async function foreignHostProof() {
  const workspace = await startLocalWeb({ port: 0 });
  try {
    const url = new URL(workspace.origin);
    const foreign = await requestWithHost({
      host: url.hostname,
      port: Number(url.port),
      path: '/',
      hostHeader: 'someone-else.example'
    });
    const own = await requestWithHost({
      host: url.hostname,
      port: Number(url.port),
      path: '/',
      hostHeader: url.host
    });
    return {
      foreignStatus: foreign.status,
      foreignRefused: foreign.status === 403 && foreign.body.includes('HOST_DENIED'),
      ownStatus: own.status,
      ownAnswered: own.status === 200
    };
  } finally {
    await workspace.close();
  }
}

// The transports refuse plaintext.
//
// Each transport is asked for a plaintext endpoint and each has to refuse
// with its own named reason. A refusal that is a generic failure is not a
// refusal of plaintext, so the code is named.
function plaintextRefusals() {
  const attempt = fn => {
    try {
      fn();
      return { refused: false, code: null };
    } catch (error) {
      return { refused: true, code: error instanceof Error ? error.message : 'UNKNOWN' };
    }
  };
  const provider = attempt(() => createHostedProviderAdapter({
    enabled: true,
    baseUrl: 'http://text.pollinations.ai/openai',
    screener: createHostedProviderScreener()
  }));
  const channel = attempt(() => createChannelTransport({
    enabled: true,
    endpoint: 'http://httpbingo.org/post',
    screener: createChannelScreener()
  }));
  const audit = attempt(() => createAuditSinkTransport({
    enabled: true,
    endpoint: 'http://httpbingo.org/post',
    screener: createAuditSinkScreener()
  }));
  return {
    hostedProvider: provider,
    channelDelivery: channel,
    auditSink: audit,
    allRefused: provider.refused && channel.refused && audit.refused,
    codes: [provider.code, channel.code, audit.code]
  };
}

// The drill.
//
// `root` is the repository. Everything it reads is read from there, and
// nothing is written there: the temporary files live in the system
// temporary directory and are removed before the drill returns.
export async function runSecretsAndTransportDrill({ root = DEFAULT_ROOT } = {}) {
  if (typeof root !== 'string' || root.trim().length === 0) deny('INVALID_DRILL_ROOT');
  if (!existsSync(root)) deny('DRILL_ROOT_NOT_FOUND');

  const control = scannerPositiveControl();
  const tracked = trackedFiles(root);
  const trackedScan = scanSet(root, tracked.files);

  // The build context. The policy is read from the repository, and a
  // repository without a policy is a finding rather than a quiet pass: a
  // container built from `COPY . .` would carry whatever is on the disk.
  const ignorePath = join(root, '.dockerignore');
  const hasPolicy = existsSync(ignorePath);
  const policyText = hasPolicy ? readFileSync(ignorePath, 'utf8') : '';
  const rules = ignoreRules(policyText);
  const contextFiles = hasPolicy ? buildContext(root, rules) : walkFiles(root);
  const contextScan = scanSet(root, contextFiles);

  // The credential-bearing files on the machine are named, so the report says
  // which files the policy keeps out of a build. Their contents are never
  // read.
  const secretBearing = ['.env', '.env.local', '.env.production', 'credentials.json', 'secrets.json'];
  const present = secretBearing.filter(name => existsSync(join(root, name)));
  const excluded = present.filter(name => hasPolicy && isIgnored(rules, name));
  const includedSecretFiles = present.filter(name => !isIgnored(rules, name));

  const artifact = imageArtifactProof(root);
  const logs = await logProof();
  const host = await foreignHostProof();
  const plaintext = plaintextRefusals();

  // The identity half is named rather than claimed. The real proofs are the
  // P2 legs in the release gate; this drill reads the gate's own source to
  // confirm those legs are there, and it does not run them.
  const acceptanceSource = (() => {
    try {
      return readFileSync(join(root, 'src', 'release-acceptance.mjs'), 'utf8');
    } catch {
      return '';
    }
  })();
  const identityLegs = [
    'the-identity-system-runs-on-a-real-database',
    'one-mission-one-identity-one-ledger'
  ];
  const identityProvedElsewhere = identityLegs.filter(id => acceptanceSource.includes(id));

  const controls = {
    scannerFindsASyntheticCredential: control.detected,
    scannerFindingsCarryNoValue: control.carriesNoValue,
    trackedFilesClean: trackedScan.findings.length === 0,
    buildContextClean: contextScan.findings.length === 0,
    secretFilesExcludedFromBuild: includedSecretFiles.length === 0,
    publishedArtifactClean: artifact.clean,
    logsAreClean: logs.credentialAbsent && logs.credentialRules.length === 0,
    loggerActuallyRan: logs.loggerRan && logs.requestIdPresent,
    plaintextRefused: plaintext.allRefused,
    foreignHostRefused: host.foreignRefused,
    ownHostAnswered: host.ownAnswered
  };

  const passed = Object.values(controls).every(value => value === true);

  return {
    schema: SECRETS_AND_TRANSPORT_DRILL_SCHEMA,
    status: passed ? 'passed' : 'failed',
    controls,
    evidence: {
      scanner: {
        positiveControl: { detected: control.detected, rules: control.rules, carriesNoValue: control.carriesNoValue },
        trackedFiles: { source: tracked.source, files: tracked.files.length, scanned: trackedScan.scanned, findings: trackedScan.findings },
        buildContext: {
          policyPresent: hasPolicy,
          policyFile: '.dockerignore',
          files: contextFiles.length,
          scanned: contextScan.scanned,
          findings: contextScan.findings,
          secretFilesOnDisk: present,
          secretFilesExcluded: excluded,
          secretFilesIncluded: includedSecretFiles
        },
        publishedArtifact: artifact
      },
      logs,
      transport: plaintext,
      inbound: host
    },
    identityKeying: {
      provedHere: false,
      reason: 'NO_HOSTED_CONNECTION_IN_THIS_DRILL',
      proofsNamedInTheReleaseGate: identityProvedElsewhere,
      note: 'The identity half of P5 is proved by the real P2 drills against a hosted database. This drill does not run them and does not claim them.'
    },
    whatThisDoesNotClose:
      'What this does not close: this drill reads the working tree, the build context, the published ' +
      'artifact and the log lines of one process on one machine. It cannot see a secret that was committed ' +
      'and later removed, a secret that was encoded before it was written down, a credential inside a ' +
      'container image that is built elsewhere, or the logs of a deployment that is not this machine. The ' +
      'preview runtime sits behind a TLS-terminating proxy, so the foreign `Host` refusal is proved on the ' +
      'operator workspace and not on the proxy edge. And the answer being keyed to a real identity is proved ' +
      'by the P2 drills, not by this one.'
  };
}
