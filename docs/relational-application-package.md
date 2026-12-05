# Portable relational application delivery

The existing local Engineering export button now supports completed custom relational applications as well as fixed templates. Exact EXPORT plus review hash is required; selected run and scope remain enforced. Relational packages contain declarative application.json, generated entity schema.sql, final static preview.html, reviewed manifest, receipt, installed runtime/compiler source digests and package hash. No database, token, imported executable source, arbitrary output path or deployment is included. Schema SQL is the reviewed entity DDL, not a standalone production migration or complete database dump.

Use the existing CLI with a trusted matching Eternyx checkout and Node 22:
```
node src/application-package-cli.mjs verify package.json
node src/application-package-cli.mjs replay package.json "REPLAY <packageHash>"
```
The relational verifier recompiles the plan, compares artifacts and installed code digests, reconstructs expected HTTP bodies and final database/ledger digests from reviewed snapshots, and compares the complete receipt. This is deterministic evidence consistency, not a signature, historical proof, or a separately implemented HTML renderer. A fabricated but internally consistent whole package is not authenticated evidence. Replay requires fresh approval of the package hash and runs a fresh actual local HTTP/SQLite acceptance from validated data, never imported SQL or code, comparing the full receipt and cleaning up. Packages are bounded to 1 MiB; the original template verifier retains its own 128 KiB bound. Source changes cause incompatible relational packages to fail closed. No automatic retry, production or paid infrastructure. Synthetic input only.

Run node --test test/relational-application-package.test.mjs test/engineering-web.test.mjs.
