# The hosted provider

## What this is

Until now the only inference in ETERNYX ran on IPv4 loopback against a local
Ollama server. That is a real model call, but it is not a hosted path. Nothing
in it proves that a request can leave this machine, be answered by a provider on
another network, and come back as a failure the operator can see.

This is that path. `src/hosted-provider.mjs` speaks the OpenAI
chat-completions wire shape to an explicitly named provider over HTTPS, and
`src/hosted-provider-cli.mjs` produces the evidence: one real call and one real
provider failure.

The default candidate is the free, anonymous tier of Pollinations
(`https://text.pollinations.ai/openai`, model `openai-fast`). It needs no
account, no card and no key, which is what makes it usable from a sandbox.
Baseten was examined first and is recorded as pending manual approval, so it
cannot be exercised yet.

## The evidence

```
node src/hosted-provider-cli.mjs --live
```

The probe refuses to dispatch unless it is told to (`--live`, or
`ETERNYX_HOSTED_LIVE=1`), so a rehearsal can never become a real request by
accident. It produces:

| | |
|---|---|
| one real call | HTTP 200, the provider's own answer, served model `gpt-6-luna-classic` |
| one real failure | HTTP 404 from the provider on an unknown model identifier, mapped to `HOSTED_PROVIDER_HTTP_ERROR` |
| screening | applied to the outbound record before dispatch |
| no retry | no retry, no fallback, no provider switch, no second attempt |

The failure is the provider's failure. The probe asks for a model that does
not exist, and the provider decides what that means. The client records the
status code and does not repair it.

## The refusals

| Code | When |
|---|---|
| `HOSTED_PROVIDER_DISABLED` | the provider was not explicitly enabled |
| `HOSTED_TRANSPORT_REQUIRES_HTTPS` | the base URL is not https |
| `HOSTED_PROVIDER_HOST_NOT_ALLOWED` | the host is not on the operator's allow-list |
| `INVALID_HOSTED_BASE_URL` | credentials, a fragment or a traversal segment in the URL |
| `HOSTED_PROVIDER_SCREENER_REQUIRED` | no screen was supplied, so nothing may be sent |
| `HOSTED_CONTENT_WITHHELD` | the guard withheld the record; nothing was dispatched |
| `HOSTED_PROVIDER_HTTP_ERROR` | the provider returned a status other than 200 |
| `HOSTED_PROVIDER_INVALID_RESPONSE` | the answer was malformed, empty or not JSON |
| `HOSTED_PROVIDER_TRUNCATED` | the answer was cut off at the token limit |
| `HOSTED_PROVIDER_REFUSED` | the provider returned a refusal |
| `HOSTED_PROVIDER_TIMEOUT` | the deadline passed |
| `HOSTED_PROVIDER_CONNECTION_ERROR` | the connection failed |

There is no "any host" mode and no host taken from a request. A transport that
can be pointed anywhere by its input is a transport that can be pointed at a
loopback service, a metadata service or an internal address.

## The locality cannot be misreported

The model router has two modes and the provider has to match the one it is
registered under:

- `local-rehearsal` refuses a provider that declares `locality: 'remote'`
  (`REMOTE_PROVIDER_IN_LOCAL_MODE`);
- `hosted-candidate` refuses a provider that does not declare it
  (`LOCAL_PROVIDER_IN_HOSTED_MODE`).

The router's status reports the mode and the locality of every provider, so
the honest answer to "where did this run" is in the status rather than in a
comment.

## In the preview

Chat can be served by the hosted provider. Planning stays on the local model:
planning is the step that proposes what the machine will do, and that proposal
is read and reviewed by a person, so it is computed where the operator can see
it.

```
ETERNYX_PREVIEW_HOSTED_CHAT=1 node src/preview-runtime-cli.mjs
```

| Variable | Meaning |
|---|---|
| `ETERNYX_PREVIEW_HOSTED_CHAT` | `1` enables the hosted chat path |
| `ETERNYX_HOSTED_BASE_URL` | the provider endpoint (default: the free Pollinations tier) |
| `ETERNYX_HOSTED_MODEL` | the model identifier |
| `ETERNYX_HOSTED_ALLOWED_HOSTS` | comma-separated allow-list of provider hosts |
| `ETERNYX_HOSTED_API_KEY` | optional bearer token, for providers that want one |

When it is on, the session reports `chatLocality: 'remote'` and the interface
says that the messages leave the machine. The model is told the same thing in
its own prompt, because an answer means something different when a third party
has seen the message and may keep it.

## What this does not close

Reaching a provider is not the same as trusting it. This path proves that one
request left this machine, one answer came back and one provider failure was
handled. It does not close:

- the provider's retention, logging, training or data handling, none of which
  this client can attest;
- the provider's terms, its jurisdiction or its availability;
- the authentication question: the free tier is anonymous, so the quota and
  the identity behind it are not verified;
- the network between this machine and the provider, which this repository
  does not control and cannot inspect;
- the fact that the free tier is best-effort: the provider may refuse, rate
  limit or change the model behind an identifier at any time;
- the production question: a preview running a free anonymous tier is not a
  deployment, and the release gate still reports `productionReady: false`.

The hosted path also opens a surface the local path never had: content that
leaves the trust root. The screen is the last gate before dispatch, and a
withheld record is never sent, but a screen proves that content was inspected,
not that the recipient is trustworthy.
