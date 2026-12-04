# ENGINEERING — reproducible application source delivery

The opt-in local Engineering workspace can export a completed reviewed CRUD acceptance as a deterministic JSON package. Export requires the selected completed record, matching review hash and exact EXPORT confirmation. The package contains the two exact reviewed files (server.mjs, spec.json), the review manifest, acceptance receipt and SHA-256 package digest. It contains synthetic seed records and operations; do not include sensitive data. It excludes the ephemeral access token file, temporary database, database sidecars and process environment. No arbitrary output path or server-side file publication is introduced. Browser export is a user-initiated local JSON download.

Verify the package with the trusted matching Eternyx repository (Node 22.13+):
```sh
node src/application-package-cli.mjs verify ./eternyx-app-EXAMPLE.json
```
The verifier is non-executing. It reconstructs the exact bounded CRUD plan, compares the source with the installed fixed template, checks file/manifest/receipt hashes and expected observation sequence, and reports source consistency, not authenticated historical execution. Packages are limited to 128 KiB; incompatible template versions fail closed. There are no signatures or external trust anchors.

To independently reproduce the result in a fresh disposable application, explicitly authorize the verified package hash:
```sh
node src/application-package-cli.mjs replay ./eternyx-app-EXAMPLE.json "REPLAY <packageHash>"
```
The runner never executes imported source. It creates a fresh reviewed run using the currently installed trusted fixed source, confirms the same review hash, runs actual local HTTP/SQLite acceptance, compares the full receipt and cleans up. Reproduction is a new synthetic run, not reuse of the original grant or resumption of a live application. It does not prove the original execution occurred; rehashed fabricated observation digests may pass consistency checks but fail reproduction. No production, hosting, external credentials, paid infrastructure, arbitrary code or remote actions. No standalone deployment bundle or arbitrary application installation is claimed.

Run node --test test/application-package.test.mjs test/engineering-web.test.mjs.
