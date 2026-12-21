# Secrets and transport

P5 in [the deployment gates](deployment-readiness.md) asks for three things at
once: no credential is in a file, a log or an image; the link to the outside
is TLS; and the answer is keyed to a real identity. This page describes the
first two, which this slice proves, and names the third as the place where
the real proof already lives.

It is proved by "a drill that reads the logs and the images and finds no credential, and that refuses a plaintext connection and a foreign `Host`".

## What this is

A credential is a secret that has to be attached to an outbound request and
must not appear anywhere else: not in a file in the repository, not in a log
line, not in a published artifact, not in a build context that a container
image would be built from.

Until now, nothing in this repository checked that. The redaction that existed
was the convention that a secret is never put into an artifact in the first
place — a good convention, but a convention is not a proof, and a convention
holds only as long as everyone remembers it. There was no scanner, no log
check and no image check, so "there is no credential in the repository" was a
claim and not a finding.

This slice adds the check:

- **`src/secret-scan.mjs`** — the one place that decides what a credential
  looks like. It is a pure function over text: it reads bytes and reports
  findings, and it never opens a file, a socket or a key.
- **`src/secrets-and-transport-drill.mjs`** — the drill. It runs the scanner
  over the tracked files, over the build context and over the published
  artifact, reads the log lines of a preview runtime it starts itself, asks
  the real transports for a plaintext endpoint, and asks the operator
  workspace for a request carrying somebody else's `Host`.
- **`src/secrets-and-transport-cli.mjs`** — the command line: `npm run
  secrets:drill`. It is offline, spends nothing and needs no credential.

## The pieces

### The scanner

A finding is a rule, a file, a line and a column. **The value that matched is
never part of a finding.** A scanner that printed the secret would put it
into the next log line, the next report and the next ticket — the scan would
create the very leak it was sent to look for. The rules are:

| Rule | The shape |
| --- | --- |
| `database-url-password` | a connection URL with a password in it |
| `bearer-token` | a `Bearer` credential |
| `jwt` | a JSON web token |
| `provider-api-key` | a provider key with a known prefix |
| `github-token` | a GitHub token with a known prefix |
| `aws-access-key` | an AWS access key id |
| `google-api-key` | a Google API key |
| `slack-token` | a Slack token |
| `private-key-block` | a PEM private key header |
| `assigned-secret` | a value assigned to a name that means a secret |

The rules are deliberately narrow. A value must be long enough to be a key
and must mix upper case, lower case and digits, so an ordinary identifier, a
word and a deliberately fake fixture do not match. A scanner that flagged
every fixture in the repository would be switched off on the first day, and a
scanner that is switched off proves nothing.

### The build context

`.dockerignore` is the policy that decides what a container image would be
built from. It keeps the credential-bearing files out: `.env` and `.env.*`,
private keys, `credentials*`, `secrets*`, the local databases and the logs.

The drill reads that policy, computes the context from it and reads every
file that is left in it. A credential-bearing file that is not named in the
policy is a finding, not a surprise. The report names the credential-bearing
files that are on the machine and that the policy keeps out; their contents
are never read.

### The published artifact

The static preview this repository publishes is built into a temporary
directory and every file in it is read. An artifact that carries a
credential is a leak that a scan of the source tree would never see.

## The drill

`npm run secrets:drill` writes a report and exits non-zero when a control
fails. The controls are:

| Control | What it proves |
| --- | --- |
| `scannerFindsASyntheticCredential` | the scanner is not vacuous: a synthetic credential written to a temporary file is found |
| `scannerFindingsCarryNoValue` | a finding does not carry the value it matched |
| `trackedFilesClean` | every file the repository tracks is read and holds no credential |
| `buildContextClean` | every file left in the build context holds no credential |
| `secretFilesExcludedFromBuild` | the credential-bearing files on the machine are excluded by the policy |
| `publishedArtifactClean` | the published artifact holds no credential |
| `logsAreClean` | the log lines of a live request hold no credential |
| `loggerActuallyRan` | the log lines exist: a logger that never ran proves nothing |
| `plaintextRefused` | the real transports refuse a plaintext endpoint |
| `foreignHostRefused` | a request carrying somebody else's `Host` is refused |
| `ownHostAnswered` | the right `Host` is answered, so a broken server cannot pass for a refusal |

The log control starts the **real** preview runtime with its **real** logger
and makes a request that carries a credential in a header and in the query
string. The lines have to exist and have to be free of the credential, and
the route is logged without its query string.

## The refusals

Each refusal is a named code from a real module, not a description:

| Where | The refusal |
| --- | --- |
| hosted provider | `HOSTED_TRANSPORT_REQUIRES_HTTPS` |
| channel delivery | `CHANNEL_REQUIRES_HTTPS` |
| audit sink | `AUDIT_SINK_REQUIRES_HTTPS` |
| operator workspace, foreign `Host` | `403 HOST_DENIED` |

Every outbound transport refuses a plaintext endpoint before it opens a
socket, and each refuses with its own reason rather than a generic failure.
The inbound refusal is on the loopback operator workspace: a request that
claims to be for another host is answered `403 HOST_DENIED`, and forwarding
headers are refused too.

## What this does not close

This drill reads the working tree, the build context, the published artifact
and the log lines of one process on one machine. It cannot see a secret that
was committed and later removed, a secret that was encoded before it was
written down, a credential inside a container image that is built elsewhere,
or the logs of a deployment that is not this machine. The preview runtime
sits behind a TLS-terminating proxy, so the foreign `Host` refusal is proved
on the operator workspace and not on the proxy's own edge.

The identity half of P5 — *the answer is keyed to a real identity* — is not
proved here. It is proved by the real P2 drills against a hosted database
(`the-identity-system-runs-on-a-real-database` and
`one-mission-one-identity-one-ledger` in the release gate), and this drill
names those proofs rather than claiming them.

The gate itself stays **open**: a deployment is not this repository, and the
release gate still reports `productionReady: false`.
