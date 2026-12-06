# Release Detective

Given a public GitHub repository and two exact commit SHAs, see what changed, which push workflows ran on the target commit, and what GitHub recorded about its deployments. Run locally with Node 22. No account connection, API key, model, installation, deploy, or write access required.

```powershell
node src/release-detective.mjs octocat/Hello-World 762941318ee16e59dabbacb1b4049eec22f0d303 7fd1a60b01f91b314f59955a4e4d4e80d8edf11d
```

Add `--json` for a structured evidence record. Both forms link to the underlying sources. Exit codes: 0 when the queried sections were readable, 1 for unavailable evidence, 2 for invalid input. Exit 0 does not mean CI passed or a deployment happened. This does not enable any hosted integration.

- Only unauthenticated GET requests to fixed GitHub API endpoints. No arbitrary URLs, redirects, writes, source execution, or secrets. GitHub receives the repository name and commit SHAs. Public GitHub API rate limits apply.
- The file list is capped at 300, push workflow runs at 30, and deployments at five. The report labels capped evidence. GitHub uses a merge-base comparison for diverged or behind commits.
- Deployment records (including success) do not prove which version is currently serving traffic. No GitHub record does not rule out a deployment by an external provider.
- Workflow runs are exact-head push evidence, not a verdict on branch protection, external checks, or merge readiness.

Test with `node --test test/release-detective.test.mjs`.

## Local Mission Control
Opt in before starting the trusted loopback server. In PowerShell:

```powershell
$env:ETERNYX_RELEASE_DETECTIVE = '1'
npm.cmd run web
```

Open `http://127.0.0.1:4173` on the same laptop. Find **Release Detective**, enter a public repository and full base/head SHAs, and confirm the exact read-only request. Changing any input clears the confirmation. The report is transient and the server runs only one release lookup at a time. This does not use the background queue, store results, grant write access, or change the hosted preview. Restart without the flag to disable it.

## One private repository (local only)

This is a separate opt-in for Mission Control; the CLI and other public lookups
remain anonymous. In GitHub, create a **fine-grained** personal access token
with a short expiry. Select only the chosen repository and give it **Contents:
Read-only**, **Actions: Read-only**, and **Deployments: Read-only**. Metadata
read access is implicit. Do not grant any write permissions. The app limits where
it sends the token, but cannot attest how GitHub permissions were configured.

Run locally in PowerShell from the Agent repository. Never paste the token in
chat, a browser field, a startup script, or a Git commit.

```powershell
$env:ETERNYX_RELEASE_DETECTIVE = '1'
$env:ETERNYX_RELEASE_PRIVATE_REPO = 'sunnybai72592/eternyx-agent'
$secret = Read-Host 'Paste the fine-grained read-only GitHub token' -AsSecureString
try {
    $env:ETERNYX_RELEASE_GITHUB_TOKEN = [System.Net.NetworkCredential]::new('', $secret).Password
    npm.cmd run web
} finally {
    Remove-Item Env:ETERNYX_RELEASE_GITHUB_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:ETERNYX_RELEASE_PRIVATE_REPO -ErrorAction SilentlyContinue
    $secret.Dispose()
    Remove-Variable secret
}
```

Use the configured repository and two exact commit IDs. The token is sent only
to the fixed GitHub API origin on the configured repository's release evidence
routes, with redirects denied. Repository input changes still require fresh
confirmation. Restart the local workspace without private configuration, or
revoke the token in GitHub, to stop authorized access. A section returning
401, 403, or 404 is unavailable evidence, not evidence of no activity.
Do not expose the loopback server or enable this in a hosted environment.
