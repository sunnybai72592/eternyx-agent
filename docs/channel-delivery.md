# The external channel

## What this is

The escalation surface has always had a queue, a retry budget, a backoff and an
expiry. Every one of those paths was exercised against a fixture that wrote into
a local outbox and reported `contacted: false`, because it contacted nobody.

That is honest, and it is also why nobody could say what the delivery path
actually does when the channel is real: slow, down, or gone.

This is the transport that actually sends. `src/channel-delivery.mjs` posts an
escalation body to an allow-listed HTTPS endpoint, and
`src/channel-delivery-cli.mjs` produces the evidence: one real delivery, one
real retry against a channel that fails, and one real expiry.

The default candidate is `https://httpbingo.org/post`, an echo endpoint that
returns what it was sent. It needs no account and no key, which is what makes it
usable from a sandbox.

## The evidence

```
node src/channel-delivery-cli.mjs --live
```

The probe refuses to dispatch unless it is told to (`--live`, or
`ETERNYX_CHANNEL_LIVE=1`), so a rehearsal can never become a real request by
accident. It produces:

| | |
|---|---|
| one real delivery | HTTP 200 from the channel, the escalation state becomes `delivered` |
| one real retry | three real attempts against a channel that returns 503, ending `undeliverable` with `CHANNEL_HTTP_503` |
| one real expiry | a deadline already passed, so nothing is sent: `CHANNEL_DELIVERY_EXPIRED`, `contacted` stays zero |
| screening | applied to the outbound body before dispatch |
| a derived key | `Idempotency-Key` is derived from the escalation and the body, never supplied |

The delivery key matters more than it looks. A retry that carries the same key
is the same delivery; a retry that carries a new one is a second message to a
human. The key is derived so that a retry cannot become a second page.

## The refusals

| Code | When |
|---|---|
| `CHANNEL_TRANSPORT_DISABLED` | the transport was not explicitly enabled |
| `CHANNEL_REQUIRES_HTTPS` | the endpoint is not https |
| `CHANNEL_HOST_NOT_ALLOWED` | the host is not on the operator's allow-list |
| `INVALID_CHANNEL_ENDPOINT` | credentials, a fragment or a traversal segment in the URL |
| `CHANNEL_SCREENER_REQUIRED` | no screen was supplied, so nothing may be sent |
| `CHANNEL_CONTENT_WITHHELD` | the guard withheld the body; nothing was sent |
| `CHANNEL_DELIVERY_EXPIRED` | the deadline passed; nothing was sent |
| `CHANNEL_HTTP_<status>` | the channel returned a status other than 2xx |
| `CHANNEL_TIMEOUT` | the deadline passed while the request was in flight |
| `CHANNEL_CONNECTION_ERROR` | the connection failed |

There is no "any host" mode and no host taken from a request. A transport that
can be pointed anywhere by its input is a transport that can be pointed at a
loopback service, a metadata service or an internal address.

## The mode cannot be misreported

The surface has two modes and the transport has to match the one it is opened
under:

- `local-rehearsal` refuses a transport that reaches another network
  (`EXTERNAL_TRANSPORT_IN_LOCAL_MODE`);
- `external-candidate` refuses to open without one (`EXTERNAL_TRANSPORT_REQUIRED`).

The transport carries `external: true`, so the mode is a property of the
transport rather than a comment about it. `evidence().externalChannelUsed` is
derived from the delivery events, not hardcoded: it is false before a delivery
and true after one, because it follows the attempts.

## The expiry is real

An expired delivery is not sent and does not report a contact. This is
different from a failed delivery, which may or may not have reached the
channel, and different again from a timeout, which is reported as `uncertain`.
The escalation stays `pending` after an expiry: an expired delivery is a
delivery that did not happen, and the escalation is still open.

## What this does not close

A delivered message is a message a channel accepted. It is not a message a
human read, and it is not a message that was acted on. This path proves that
one body left this machine, that a failing channel is retried within a bounded
budget, and that an expired delivery is refused. It does not close:

- the channel's own retention, logging and forwarding: it is not this
  repository, and what it keeps and who it forwards to are outside every
  boundary here;
- the network between this machine and the channel, which this repository does
  not control and cannot inspect;
- the difference between a delivery that was accepted and a page that was
  received: no acknowledgement path exists yet, and a delivered escalation
  stays `delivered` until a human resolves it;
- the fact that a bounded retry against a channel that is down produces an
  undeliverable escalation and not a page;
- the operator identity question: the surface still treats the host identity as
  a label rather than an authenticated principal, so "who was paged" is not
  established;
- the production question: a preview running against an echo endpoint is not a
  deployment, and the release gate still reports `productionReady: false`.
