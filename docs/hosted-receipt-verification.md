# Portable hosted receipt verification

A local, read-only VERITAS utility checks a completed private staging inspection response saved as JSON. It independently reconstructs the allowed mission graph, review digest, deterministic outputs, dependency binding and complete result digest. The local utility requires no account, model, provider, network, or third-party dependency.

```sh
node src/hosted-receipt-cli.mjs receipt.json
node --test test/hosted-receipt-verifier.test.mjs
```

Use only a synthetic receipt you are authorized to inspect. The file must contain the complete completed inspection response, including the manifest and result; it is not a receipt identifier or copied dashboard text. The utility does not retrieve a receipt from staging or add a browser download button. It outputs a small consistency summary without echoing the input text or account binding. A malformed, incomplete, unsupported or inconsistent receipt exits nonzero. The input is limited to 64 KiB.

The fixed sample protocol is exercised against the real main-branch Worker and SQLite. Totals and text protocol fixtures cover the candidate schemas in PRs #101 and #102; actual hosted acceptance for those schemas is separate. The verifier deliberately supports only the three named version-1 schemas; future variants require reviewed code and tests.

**Trust boundary:** hash consistency is not a signature. Someone with the entire receipt can manufacture a different internally consistent receipt. The utility does not prove that a Worker actually executed, that the owner was authenticated, that approval was granted, that the result is fresh, or that the receipt came from Cloudflare. A separate trusted identity and signed execution evidence would be required. No production, staging deployment, migration, scheduler or billing change is involved.
