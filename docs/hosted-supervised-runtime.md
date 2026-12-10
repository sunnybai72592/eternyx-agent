# The supervised runtime, hosted

The supervised runtime is the durable backend of the Agent: reviewed
objectives, per-task checkpoints, a cancellation ledger and two fixed running
slots. It was durable only in the sense that it lived in a local SQLite file.
The hosted PostgreSQL that holds the same schema was reached by scripts and
acceptance passes, never by the Agent itself, so the runtime that the Agent
uses and the database that holds its state were two separate things that
happened to agree.

`src/hosted-supervised.mjs` closes that gap. It is the supervised runtime,
over a real connection to a real hosted PostgreSQL, and it calls the same
reviewed functions that the acceptance scripts call: `create_review`,
`approve_review`, `claim_next`, `record_checkpoint`, `settle`,
`request_cancellation`, `resume_review`, `recover_stale_claims`.

`src/postgres-client.mjs` is the connection under it: a PostgreSQL wire
protocol client written with the Node built-ins alone. It frames the startup
message, performs the SCRAM-SHA-256 exchange, and uses the extended query
protocol, so every value the runtime sends is bound by the server as a
parameter and is never spliced into a statement.

## The answer is not taken from the database

This is the part that matters. The runtime does not ask the database what the
result of a task was. It runs the task with its own local tool registry, and
then asks the database for the canonical digests of the values it computed.
The database recomputes the expected output of the reviewed task from the
reviewed graph, with its own independent implementation, and refuses the
receipt if the two implementations disagree.

So a receipt the database accepts is a receipt that two independent
implementations agree on. It is not a receipt the database wrote for itself,
and a receipt whose value the local implementation invented is refused. The
digests are the server's, because the server's canonical jsonb form and the
local JSON form are not the same bytes and must not be treated as if they
were.

## The refusals are the database's

The point of the drill is not that the calls return. It is that the refusals
carry the database's own reason codes:

- a second owner cannot approve the first owner's mission (`REVIEW_DENIED`),
  cannot claim it (nothing is returned), cannot write a checkpoint against
  the first owner's claim (`CLAIM_NOT_OWNED`) and cannot settle it
  (`OBJECTIVE_DENIED`);
- a receipt that does not match the reviewed graph is refused
  (`INVALID_CHECKPOINT`);
- an approval that does not carry the exact reviewed digest is refused
  (`REVIEW_DENIED`);
- a worker that was lost is interrupted, never completed
  (`CLAIM_EXPIRED`), and a mission with no durable checkpoint is not
  resumable (`OBJECTIVE_NOT_RESUMABLE`);
- a cancellation is acknowledged only by the terminal settlement that writes
  the cancelled state.

The drill asserts these reason codes by name. If the reviewed SQL stops
raising one of them, the drill fails rather than quietly reporting a
different outcome, and the release gate checks that the drill's assertions
and the reviewed SQL still agree.

## What was actually proven

On the canonical project `devnstkszrtftfvcunwo`, over the pooled route and a
verified TLS channel, and on the managed rehearsal database:

- two real owners existed as identities in the platform's own user table, and
  the platform's token columns were written as empty strings rather than left
  null, because the platform's authentication service scans them into plain
  strings and a null in any of them fails the scan of the whole row;
- the first owner's mission was submitted, approved against its exact
  reviewed digest, claimed into one of the two fixed slots, given two durable
  checkpoints and settled as completed;
- the slot was released by the same transaction that wrote the terminal
  state, and the database reported both slots free afterwards;
- the second owner was refused at every step, each refusal with the
  database's own reason code;
- a receipt whose value disagreed with the reviewed graph was refused;
- a claim whose lease had expired was recovered as interrupted, not
  completed, and the interrupted mission was not resumable because it held
  no checkpoint;
- a cancellation was requested durably and was acknowledged only by the
  terminal settlement;
- the missions, the checkpoints, the cancellation ledger and the identities
  the drill provisioned were removed when the run ended, in a `finally`
  block, and both databases were verified to hold no objectives, no
  checkpoints, no cancellations and both slot rows afterwards.

The release gate records the offline half of this as
`hosted-supervised-runtime-path-is-guarded-and-honest`, and
`test/hosted-supervised.test.mjs` and `test/postgres-client.test.mjs` hold
the store's mapping, the client's framing and the drill's assertions in
place.

## The client on its own

`src/postgres-client-check.mjs` checks the client itself against a real
server, separately from the drill. It asks for the server version, binds a
parameter instead of splicing one into a statement and gets the bound value
back, provokes a server error and reads its own SQLSTATE, runs a transaction
and rolls it back, and then uses the same connection again. The last one
matters: a client that leaves a connection unusable after an error is not a
client a runtime can hold.

Both hosts answered: the canonical project `devnstkszrtftfvcunwo` over the
pooled route with a verified TLS channel, and the managed rehearsal
database, both PostgreSQL 17.12, with the provoked error carrying `42P01`.

## What this does not close

- The runtime is now able to talk to a hosted database, and the drill proves
  it. The Agent's own mission runner still runs against the local SQLite
  store. Switching the running system over to the hosted runtime is a
  separate change, with its own failure modes, and it has not been done.
- The claim token identifies a worker process and a lease. It is not proof of
  who ran the work, and the receipt is recomputed for correctness rather
  than for worker identity. A second process holding the token can write a
  checkpoint while the first is still alive.
- The connection is one connection. There is no pool, so a runtime that
  holds several workers would have to open several connections, and the
  concurrency the two fixed slots were designed for has not been tested
  against a live database with two real claimants.
- The refusals are the reviewed functions' refusals, and the functions are
  `SECURITY INVOKER` with row level security forced. The drill connects as
  the owner of the schema, which bypasses row level security. A connection
  that assumed a tenant's role and was refused by policy rather than by the
  function's own logic has not been demonstrated here.
- The connection credential is the operator's own, held in the process
  memory for the life of the connection. There is no key management, no
  rotation and no separation between the identity that provisions the
  fixture and the identity that uses it.
- The release gate runs offline and cannot reach a hosted database. The gate
  proves the shape of the path and its refusals; the evidence that a hosted
  database was exercised lives in the release record. A future run of the
  gate must not be read as a claim that a database was exercised.
