# Audit chain — Blueprint phase 02

`src/audit-chain.mjs` is the append-only record of what the Agent did and who told it to. Before this module the `audit_events` table existed in the PostgreSQL schema but no runtime code wrote to it, and receipts were protected by unkeyed SHA-256 digests that anyone able to rewrite the file could recompute.

Each entry commits to its predecessor. The digest of an entry covers the sequence number, the timestamp, the actor, the tenant, the event name, the digest of the payload and the digest of the previous entry. The first entry commits to the genesis digest. The last entry is committed to by the stored head, so removing the final entry is as detectable as rewriting one in the middle. Each entry is additionally signed with HMAC-SHA256 under a key that never leaves the process, so an edit made with file access alone is visible as an invalid signature.

The storage path is append-only as well: SQLite triggers abort any UPDATE or DELETE on the entry table with `AUDIT_APPEND_ONLY`. A process that reaches the database through the normal API cannot rewrite history. An attacker who has the file can drop the triggers, and the hash chain and the signatures still expose the edit.

Verification fails closed and reports the exact sequence number where the chain broke, with the reason: `PAYLOAD_HASH_MISMATCH`, `PREV_HASH_MISMATCH`, `ENTRY_HASH_MISMATCH`, `SIGNATURE_INVALID` or `HEAD_HASH_MISMATCH`. Verification never throws on a broken chain and never reports a valid chain it did not fully recompute.

Scope isolation is by tenant and actor. Reading entries for one tenant returns nothing for another.

What the chain does not prove: the identity behind an actor label comes from the principal authority, not from this log, and this log alone cannot establish that a tenant label was legitimate. The database is plaintext and has no independent trust anchor, so a wholesale replacement of the file with a self-consistent forged chain, under a key the attacker does not hold, will not verify but cannot be distinguished from a truncated chain without an external anchor. There is no external anchoring, timestamping or export in this implementation.

Run node --test test/audit-chain.test.mjs. The tamper tests drop the append-only triggers deliberately, to prove that the cryptographic chain, not the trigger, is the real guarantee.
