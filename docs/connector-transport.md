# Connector transport — Blueprint phase 11

`src/connector-transport.mjs` performs the outbound call that the earlier connector modules only described. `src/connector-sdk.mjs` registered operations and produced receipts, but a search of `src/` showed no `fetch(` and no `node:http` usage anywhere: the connectors were metadata with no transport behind them. This module is that transport.

Egress is denied by default. The module is locked unless the caller passes `mode:'loopback-rehearsal'`, and even then only loopback origins are accepted: a public origin is refused at configuration time with `CONNECTOR_ORIGIN_DENIED` rather than downgraded to a warning. A connector exists only because an operator registered its origin and its path allowlist, and a request exists only because it matched one of those paths.

Identity is required. There is no anonymous mode: the transport takes a principal authority and refuses to start without one, and every request and every execution verifies the token again. A caller needs `connect.read` for a read and `connect.write` for a write. Another tenant cannot execute a prepared request, and a request prepared by one principal cannot be executed by another.

A write is never self-authorized. The manifest states the method and the capability; the approval must carry the review hash and the exact confirmation string. The transport does not consult the principal's preauthorization flag for a write, because an external mutation is precisely the case where an explicit human confirmation is the point.

The request identity is derived, not supplied. The idempotency key is a digest of the scope, connector, method, path and body digest, so a retry of the same call cannot become a second write. The same key with a different manifest is refused with `CONNECTOR_EVENT_CONFLICT`, and a completed run replays its receipt instead of issuing the call again.

Responses are bounded. The declared content length and the received body are both checked against a byte limit, a body that is not JSON is refused, a non-2xx status is refused, and a transport failure is contained as `CONNECTOR_TRANSPORT_FAILED`. Redirects are not followed. A timeout bounds the call.

Every request and every completion is appended to the audit chain when one is supplied, so an outbound call is recorded exactly like a local execution.

What this does not establish: it is not a hosted integration. Origins are loopback only, there is no credential store, no authentication to a remote service, no proxy configuration, no certificate policy and no rate limiting beyond the call budget of the transport itself. Public egress, which the blueprint's CONNECT engine ultimately needs, is a separate decision with separate evidence.

Run node --test test/connector-transport.test.mjs and test/governed-runtime.test.mjs.
