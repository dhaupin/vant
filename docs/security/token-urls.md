---
version: 0.8.6
permalink: /security/token-urls
layout: default
title: Credentials and URLs
description: A credential must never ride a URL, and the doors refuse one that does - a URL reaches Referer headers and every log on the path
nav_order: 125
---

# Credentials and URLs

A URL is not a private channel. A browser sends the address of the page it came
from in the `Referer` header, so a token in a query string reaches the next
origin. Every proxy on the path keeps the full address. Access logs keep it too,
and a pod that logs its own requests copies it into its own event stream.

The rule for the HTTP doors is one sentence: **a credential is sent in a header,
never in a URL.**

## What the doors do

`lib/server.js` reads the transport key from the `x-api-key` request header
only. It never read a query parameter. The leak that remained was upstream of
the auth check: the request URL went into the `server:request` event whole, so
any query value, credential or not, was copied into the event stream and the
logs that consume it.

Two changes close that seam.

### The event holds no query value

`server:request` now carries the path and the query parameter NAMES only:

```json
{ "method": "GET", "url": "/health", "queryKeys": ["token"], "clientIp": "127.0.0.1" }
```

The path is the routing fact and stays. A query value is caller data, and caller
data may be a credential whatever the parameter is called, so no value is
logged at all. This holds for a parameter name no list could know.

### A credential in the query is refused

A request with a credential-shaped query parameter answers `401` with the code
`AUTH_DENIED` before it is routed:

```json
{
  "error": "Unauthorized - a credential in the URL query string is refused: a URL travels in Referer headers, access logs and proxies. Send the key in the x-api-key header",
  "code": "AUTH_DENIED",
  "params": ["token"]
}
```

The body names the parameter NAMES, never a value, so the refusal cannot echo
the secret back. The refused request does not reach a route handler, the rate
limiter or the security chain.

The refused names are `token`, `access_token`, `api_key`, `apikey`, `api-key`,
`key`, `auth`, `secret`, `password`, `passwd`, `sig`, `signature` and `bearer`.
No shipped REST route reads one of these names from `req.query`, so a working
caller is not affected.

### The refusal does not hand the URL on

The refusal answers with `Referrer-Policy: no-referrer`, from one map in
`lib/url-credential.js` that both doors ask. Measured before this line: the REST
refusal sent `strict-origin-when-cross-origin`, which still sends the full path
and query for a same-origin request, so the refusing page handed the leaked
secret to the pod's own assets; the MCP refusal sent no policy at all, so the
browser default applied. Every other answer keeps its own door policy - a
normal page permission is not this refusal's problem.

### The MCP door answers the same way

The MCP door (`lib/mcp.js`) parsed its own request and never read a key from a
query string, so no caller worked through one. It also never refused one: a
caller that appended `?token=` got the honest 404, after the secret had already
travelled in the URL.

The door now refuses that request before it routes, with the same `401`,
the same `AUTH_DENIED` code, the same message and the same `params` list as the
REST door. The vocabulary, the message and the log rule live in one module,
`lib/url-credential.js`, and both doors ask it, so the list cannot drift. The
door also emits one `mcp:auth:failed` row with `method: 'url_credential_refused'`
and the parameter NAMES only.

A parameter that is not credential-shaped is left alone. `?beat=<ms>` on the
event tap and `?p=<property>` in a frontend call are routing data, not
credentials, and both still work.

## What a caller should do

Send the key in the header:

```bash
curl -H "x-api-key: $VANT_AUTH_KEY" http://127.0.0.1:3456/health
```

Use a header on every door, and keep the key out of a shell history line and out
of a shared URL.

## Named gaps

- There is no one-time code exchange, and none is needed. No shipped flow takes
a credential in a URL, so a caller that sends one is misconfigured: the door
refuses it and names the header to use. Build the exchange only when a real
browser flow cannot set a header.
- An outbound `fetch` to a third party with a key in the query string is a
  different seam. `lib/egress-filter.js` governs where a request may go, and the
  provider contract decides the credential shape. This page does not claim it.

## Pins

`tests/token-url-leak.test.js` (7 pins) starts the real REST listener on port
0. It measures the refusal, the absence of the secret in the body and the
headers, the `Referer` path, and the event payload. Against the pre-fix tree the
refusal is the generic `VAF_REQUIRED_FIELD`, and the event carries the secret
whole.

`tests/url-token-refusal.test.js` (3 pins) does the same for the MCP door. V1
and V2 fail against the pre-fix tree, where the request answers 404 and the
secret is never mentioned; V3 is the control and holds on both trees.

`tests/url-credential-headers.test.js` (7 pins) grades the refusal headers on
both doors. H1 (REST) and H4 (MCP) fail on the pre-fix tree with the measured
values above; H2, H3 and H5 are controls that hold on both trees, so a blanket
`no-referrer` on every answer would fail them.
