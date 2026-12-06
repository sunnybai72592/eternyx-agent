# Release Detective

Given a public GitHub repository and two exact commit SHAs, see what changed, which push workflows ran on the target commit, and what GitHub recorded about its deployments. Run locally with Node 22. No account connection, API key, model, installation, deploy, or write access required.

```powershell
node src/release-detective.mjs octocat/Hello-World 762941318ee16e59dabbacb1b4049eec22f0d303 7fd1a60b01f91b314f59955a4e4d4e80d8edf11d
```

Add `--json` for a structured evidence record. Both forms link to the underlying sources. Exit codes: 0 when the queried sections were readable, 1 for unavailable evidence, 2 for invalid input. Exit 0 does not mean CI passed or a deployment happened. This is a local CLI, not a Mission Control or hosted integration yet.

- Only unauthenticated GET requests to fixed GitHub API endpoints. No arbitrary URLs, redirects, writes, source execution, or secrets. GitHub receives the repository name and commit SHAs. Public GitHub API rate limits apply.
- The file list is capped at 300, push workflow runs at 30, and deployments at five. The report labels capped evidence. GitHub uses a merge-base comparison for diverged or behind commits.
- Deployment records (including success) do not prove which version is currently serving traffic. No GitHub record does not rule out a deployment by an external provider.
- Workflow runs are exact-head push evidence, not a verdict on branch protection, external checks, or merge readiness.

Test with `node --test test/release-detective.test.mjs`.
