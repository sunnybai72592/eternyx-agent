# The audit sink

## What this is

The audit chain is the system's record of what it did, and until now that
record lived in one SQLite file on one machine. A record that only exists where
the thing it records happens cannot be used to check that machine after the
fact by somebody who does not own it, and it cannot be carried to a place where
the record survives the machine.

`src/audit-sink.mjs` carries entries out of the chain and puts them somewhere
else. `src/audit-export.mjs` decides which entries are worth carrying,
remembers what has already been carried, and refuses to lose an entry that a
sink would not take.

## The transport

The transport is deliberately narrow, for the same reasons the hosted provider
and the channel transports are:

- the destination host is allow-listed by the operator and there is no
  any-host mode;
- the scheme is https and redirects are not followed;
- the outbound batch is screened by the same guard the rest of the system
  uses, and a withheld batch is never sent;
- the batch key is derived from the entries, so the same batch always carries
  the same key and a retry cannot become a second copy;
- a batch that fails is retried within a bounded budget and then reported as
  failed, never as shipped;
- the result says what happened, including the status code the destination
  returned, and never claims a shipment that did not happen.

| Code | When |
|---|---|
| `AUDIT_SINK_DISABLED` | the sink was not explicitly enabled |
| `AUDIT_SINK_REQUIRES_HTTPS` | the endpoint is not https |
| `AUDIT_SINK_HOST_NOT_ALLOWED` | the host is not on the operator's allow-list |
| `INVALID_AUDIT_SINK_ENDPOINT` | credentials, a fragment or a traversal segment in the URL |
| `AUDIT_SINK_SCREENER_REQUIRED` | no screen was supplied, so nothing may be sent |
| `AUDIT_CONTENT_WITHHELD` | the guard withheld the batch; nothing was sent |
| `AUDIT_SINK_EXPIRED` | the deadline passed; nothing was sent |
| `AUDIT_SINK_HTTP_<status>` | the destination returned a status other than 2xx |
| `AUDIT_SINK_TIMEOUT` | the deadline passed while the request was in flight |
| `AUDIT_SINK_CONNECTION_ERROR` | the connection failed |

## The exporter

The exporter keeps a durable queue of batches beside the chain:

- a batch is cut from the chain at a sequence number, so its entries are
  exactly the entries that follow the last one shipped;
- a shipped batch is recorded, so a restart does not ship it again;
- a failed batch is retried within a bounded attempt budget and then becomes
  `failed`, which is a state a person has to look at and not one that is
  dropped;
- an expired batch is refused and not sent;
- the chain's own head is recorded with every batch, so a destination can tell
  how much of the chain it has;
- the exporter's own event chain is hash-chained and verifies closed.

The chain is never modified by any of this. The exporter reads it and keeps its
own record beside it.

## The evidence

```
node src/audit-sink-cli.mjs --live
```

The probe refuses to dispatch unless it is told to (`--live`, or
`ETERNYX_AUDIT_SINK_LIVE=1`), so a rehearsal cannot become a real request by
accident. It produces:

| | |
|---|---|
| one real shipment | HTTP 200 from the sink, the batch becomes `shipped` |
| one real failure | HTTP 503 from the sink, the batch becomes `failed` and never `shipped` |
| the identity lifecycle | issued, rotated and revoked, with a superseded token and a revoked token refused with distinct reasons |

## What this does not close

A sink that shipped a record is a sink that transferred it to a destination
this repository does not control. What the destination retains, who reads it
and whether it is authentic are outside every boundary here, and a shipment
that was accepted is not a shipment that was read. This does not close:

- the authenticity question: the signing key does not leave this process, so a
  copy that arrives elsewhere cannot be verified by the verifier's own
  signature check alone, only by recomputing the chain's digests;
- the acknowledgement question: there is no path by which the sink says it
  received a batch intact, so a `shipped` batch is not a `read` one;
- the partition question: no network partition is exercised, and the two
  stores are two files in one process;
- the ordering question: a batch is cut from one chain, so two exporters
  writing to the same destination are not coordinated here;
- the production question: the release gate still reports
  `productionReady: false`.
