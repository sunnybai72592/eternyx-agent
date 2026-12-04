# Persistent memory — local foundation

The explicit memory API stores user-provided notes, preferences, knowledge, procedures and project context in a dedicated SQLite database via Node 22.13+ built-in node:sqlite (experimental on Node 22). No network or third-party dependencies. Use the latest supported Node 22 patch. The trusted local operator supplies a private database path, outside the repo, and an actor/tenant scope. This is not authenticated tenancy. Do not accept scope labels or filesystem paths from untrusted clients.

Import openMemoryStore from src/memory.mjs. Open a dedicated local file, call scope({actor:'owner',tenant:'local'}), then save({kind:'note',title:'...',body:'...'}), get(id), list(), search(query,limit), update(id,expectedRevision,entry), remove(id,expectedRevision), export(), or clear(). Close when finished. Saves are explicit; no automatic retention or model context injection. clear removes only the selected scope. No memory content is executable policy.

Limits: 128 entries per scope, 512 total, 2 MiB aggregate title/body UTF-8 payload, max 160 bytes title and 4096 bytes body per record. These are logical payload limits, not exact physical disk size guarantees. Writes and capacity checks use SQLite transactions, optimistic revisions prevent lost updates, and parameterized statements protect against SQL injection. Reopen checks schema marker and integrity. Search is bounded literal case-insensitive substring matching, not semantic embeddings.

Local database contents are plaintext. Restrict OS permissions, use synthetic/non-sensitive data, and never commit the file or share it. Deletion is logical with SQLite secure_delete enabled; backups, filesystem snapshots, journals and prior copies may still retain information. No secure erasure claim, encryption, disaster recovery, hosted persistence, real account isolation or mission recovery. Future work: Supabase adapter with authenticated ownership/RLS, consent and retention, durable mission records, semantic indexing, safe context retrieval and independent security acceptance.

Reference: https://nodejs.org/download/release/latest-jod/docs/api/sqlite.html
