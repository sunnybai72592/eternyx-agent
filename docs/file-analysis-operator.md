# File analysis operator and verified evidence delivery

Ten integrated operator improvements: (1) bounded request and explicit absolute source root, (2) separate intake consent before source hashing, (3) metadata-only first review, (4) exact source-read review, (5) exact execution review and real native worker dispatch, (6) numerical summaries without raw source text on stdout, (7) separate full-evidence export review binding destination and bytes, (8) private atomic create-only publication, (9) independently anchored offline semantic verification, (10) bounded executable CLI, terminal-safe review and noninteractive refusal.

Use synthetic local files in a trusted POSIX directory. Request JSON example:

```json
{"eventId":"analysis","sources":[{"file":"a.txt","operation":"text-profile","query":null},{"file":"b.txt","operation":"text-profile","query":null}]}
```

```sh
node src/file-analysis-cli.mjs --local-rehearsal /absolute/source request.json
node src/file-analysis-cli.mjs --local-rehearsal /absolute/source request.json /absolute/private/evidence.json
node src/file-analysis-cli.mjs --verify RETAINED_EXECUTION_REVIEW_HASH /absolute/private/evidence.json
node --test test/file-analysis-operator.test.mjs
```

The export directory must be owned by the operator, mode 0700 or equivalently private, with a canonical path. The destination must be absent. Only the full evidence export includes source snapshots; the default completed summary contains numerical results and event identifiers, not raw source text. Source hashing reads bytes, and the exact execution review shows plaintext on the terminal. Do not use sensitive data or log the terminal. The separate execution digest must be retained independently for later verification. An internally consistent record is not proof of execution or identity, and historical snapshots are not proof of current freshness.

This interface composes the existing file-analysis engine rather than extending its allowed tools. It supports text and the strict integer CSV subset, not general documents, OCR, spreadsheets or arbitrary code. The session is volatile, exports are plaintext, and file fsync does not guarantee directory-entry crash durability. Local trusted directory only; no hostile filesystem isolation. No automatic publication, no replacement, no provider, network, hosted deployment, production or paid infrastructure. Eight regression groups cover real worker execution, denial, mutation, export and subprocess verification; actual interactive PTY acceptance remains separate.
