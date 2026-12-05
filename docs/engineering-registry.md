# Persistent Engineering registry — ten integrated improvements

Adds an explicitly enabled local SQLite release registry: (1) durable storage of passing project packages and receipts, (2) project identity and ordered revision lineage, (3) restart-safe inspection, (4) exact expected-head compare-and-swap, (5) fresh real syntax replay before publication, (6) historical file comparison, (7) hash-bound portable checkpoints, (8) atomic restore into a previously absent project, (9) scope-bound private storage and bounded capacity, (10) an operator CLI. Existing workbench export remains the package source; the web workspace is not modified and does not yet browse the registry.

Use a dedicated trusted, canonical absolute directory outside the repository. On POSIX it must be owned by the current user and mode 0700; the fixed database file is created mode 0600 and cannot be a symlink or hardlink. On Windows use an appropriately ACL-protected directory yourself. No user-supplied database filename. A pre-existing foreign database is rejected before writable opening. This is a trusted local directory boundary, not protection against an OS-level attacker or concurrent filesystem substitution. SQLite is plaintext; source packages and checkpoints may contain sensitive source, so use authorized non-sensitive inputs and protect storage and stdout. No hosted storage, shared tenants, encryption, production changes or paid infrastructure.

Enable ETERNYX_ENGINEERING_REGISTRY=1 and invoke node src/engineering-registry-cli.mjs <absolute-private-directory> <actor> <tenant> followed by:

- list
- history <projectId>
- inspect <projectId> <targetRevision>
- compare <projectId> <fromRevision> <toRevision>
- publish <release-package.json> <expectedHead-or-none> "PUBLISH <packageHash>"
- checkpoint <projectId> <expectedHead> "CHECKPOINT <headHash>"
- restore <checkpoint.json> "RESTORE <checkpointHash>"

The first accepted package anchors a project at its reviewed target revision; subsequent releases must increment exactly one and their exact source snapshot must equal the previous candidate. A stale head, divergent source, repeated event or invalid package is denied. Publication checks the package, replays syntax checks and assertions, then rechecks the head inside a SQLite transaction. Reads reconstruct and verify package consistency and linkage. The registry has eight projects, eight releases per project and sixteen releases total. No deletion or overwrite operation. Checkpoints contain complete retained history and scope, and restore replays each package before atomic insertion into an absent project. Restore is not rollback of an existing head; no arbitrary code execution. Consistency digests are not signatures or historical attestation, and syntax checks are not functional builds. CLI writes JSON to stdout only; the operator chooses any output redirection. Run node --test test/engineering-registry.test.mjs.
