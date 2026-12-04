# Genesis security constitution

- Deny unknown tools, unexpected manifest fields and invalid arguments before execution.
- The model and the manifest are untrusted; neither can grant permissions. The current policy is a private, static local allowlist.
- No production access, paid inference, credential collection, external mutations, or network-enabled tools in Genesis.
- Future remote operations require authenticated identity, tenant isolation, resource-scoped grants, expiry, revocation, idempotency and auditable approvals enforced outside model control.
- Cybersecurity actions require verified authorization, target scope and isolated execution. Financial actions require independent transactional limits and approval policy.
- No external or privileged feature may be enabled simply because a user prompt requests it.
- Do not deploy this local prototype as a public service. Report suspected vulnerabilities privately to the repository owner, not with public secrets or exploit data.
