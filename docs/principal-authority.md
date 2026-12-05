# Principal authority — Blueprint phases 02 and 14

Authenticated identity for the Agent. Before this module, every scope in the runtime was a caller-supplied label: `src/sentinel.mjs` stated plainly that actor and tenant were not authenticated identities, and every tenant reference was self-asserted. This module replaces self-assertion with a signed principal that an operator issues and the runtime verifies.

A principal token is `v1.<body>.<signature>`. The body is base64url JSON with exactly seven fields (`v`, `sub`, `tenant`, `role`, `iat`, `exp`, `jti`); the signature is HMAC-SHA256 over the body with a key of at least 32 bytes that is supplied by a trusted operator, never persisted in the token and never derived from it. Any change to the body invalidates the signature. Verification is constant-time over the digest. An unknown field, a missing field, a bad role, an inverted validity window or a malformed token id is rejected before any signature comparison.

Roles carry capability sets; autonomy levels carry limits. The two are separate on purpose. A higher autonomy level never widens the capability set: `observer` through `executive` map to L0–L5 and carry increasing limits for parallel workers, production access, external transactions and preauthorization, but the capabilities a principal can exercise come from its role alone. Missing capability is `CAPABILITY_DENIED` and no approval substitutes for it.

Side-effecting capabilities always require an explicit approval until the level permits preauthorization, and only the preauthorizable set (`mission.execute`, `tool.network`, `connect.write`, `workforce.spawn`) can ever be preauthorized. Shell, financial and cyber capabilities always require approval at every level, including L5.

Expiry is enforced on every verification. A principal that has expired cannot be revived by a new signature. The authority can be closed, after which it neither issues nor verifies.

This module proves who a caller is and what that caller may attempt. It does not by itself enforce money, leases or history: those are `cost-ledger.mjs`, `sentinel.mjs` and `audit-chain.mjs` respectively. It is also not an authorization server: the key must be distributed and rotated outside this repository, and there is no revocation list beyond expiry and closing the authority.

Run node --test test/principal.test.mjs and test/governed-runtime.test.mjs. The denial cases covered are forged signature, foreign key, expired principal, tampered claims, wrong tenant, missing capability and a closed authority.
