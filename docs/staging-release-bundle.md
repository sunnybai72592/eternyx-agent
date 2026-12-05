# Review an exact private staging release

From a local Git clone, use this read-only tool to record and compare source before authorizing any hosting changes. Requires Git and the repository’s normal Node version.

```sh
node src/staging-release-bundle-cli.mjs build > candidate.json
node src/staging-release-bundle-cli.mjs verify EXPECTED_SHA256 < candidate.json
node src/staging-release-bundle-cli.mjs plan BASELINE_SHA256 < baseline.json
```

For PowerShell use `Get-Content -Raw candidate.json | node src/staging-release-bundle-cli.mjs verify EXPECTED_SHA256`. Keep the expected hash independently from the JSON being verified. The plan input is the previously reviewed source manifest, not the new manifest or an export from Cloudflare. Build and plan default to the local HEAD. Pass a full commit SHA as the final argument to use an earlier locally available revision.

## Ten release controls

1. Resolves HEAD to an immutable commit, or requires a full commit SHA.
2. Reads committed Git blobs, not working-directory changes.
3. Names only the dedicated private staging worker and database.
4. Inventories contiguous numbered SQL migrations in execution order.
5. Records each committed file length and SHA-256.
6. Produces a deterministic manifest fingerprint for review.
7. Verifies against local Git and an independently retained fingerprint.
8. Rejects malformed chains, symlinks, oversized files and oversized manifest input.
9. Validates ancestry and detects any change to migrations in the baseline.
10. Lists only new migrations and reports whether the Worker changed, without applying anything.

The manifest contains no code bodies, environment values, provider credentials, or job data. An unchanged prefix proves only source history; it does not establish which migrations an actual database has applied. No SQL is executed, no network resource is changed, and no activation is authorized. Verify the real locked staging config and obtain separate approval for hosted changes.
