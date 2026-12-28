---
version: 0.8.6
permalink: /adr/0004-network-wall-per-hop
layout: default
title: "ADR 0004: A redirect hop passes the wall again"
description: A permission the caller gave for one URL does not spread into the redirect target, so every hop meets the domain check and the DNS guard.
nav_order: 145
---

# ADR 0004: A redirect hop passes the wall again

## Status

Accepted. `lib/network.js` clears the caller's domain-check exemption on every redirect.

## Context

`network.fetch` has three doors before it dials: the capability gate, the domain allowlist and the DNS rebinding guard. A caller may pass `skipDomainCheck` for a URL it named itself, such as the relay's own peer or a loopback test fixture.

The redirect branch spreads the caller's options into the next request. That spread carried `skipDomainCheck` forward, so a host the caller trusted could answer a 302 to any address and the next request skipped both the allowlist and the DNS guard. Measured: a 302 to a second loopback origin was fetched and its body came back.

The same branch had already been narrowed twice. A cross-origin hop strips every credential-shaped header by pattern, not by a three-name list, and a 301, 302 or 303 downgrades to `GET` with no body whatever the origin.

## Decision

A permission for one URL is not a permission for the next one. The hop is a new URL, so it gets the full wall:

- `skipDomainCheck` is set to `false` on the hop. An allowlisted target still passes the allowlist, so an allowlisted chain keeps working.
- The caller's `internalPolicy` travels with the hop as policy, not as a per-URL permission; an allowlisted private LAN chain keeps working under it, and it does not disable the allowlist or the DNS guard.
- The hop counter is a Symbol key, so caller JSON cannot preset it and lift the redirect bound.
- A downgrade from `https` to another scheme is refused, not followed.

## Consequences

A redirect chain that leaves the allowlist stops at the wall. That is the intent, and it is also the cost: a test or a relay that wants to follow a redirect to a loopback fixture must allowlist that host and use the documented LAN posture instead of passing `skipDomainCheck`. The round-13 credential-stripping pin was updated that way and still grades the same property.

## Alternatives rejected

- Keep the spread and document the risk. The caller's intent covers one URL, not a URL another party chose.
- Strip only the headers on the hop. The request still reaches an address the operator never named.
- Re-check only on a cross-origin hop. Origin equality is not enough: a redirect to a resolved internal address on the same host name still leaves the wall.

## Evidence

- `lib/network.js` line 933: the domain allowlist check and line 1006 the DNS rebinding guard (`_guardedLookup`), both skipped when the caller passes `skipDomainCheck`.
- `lib/network.js` line 1072: the comment that states the per-hop law, and line 1083 the `skipDomainCheck: false` it sets on the next request.
- `lib/network.js` line 292: `isDomainAllowed`, which still admits an allowlisted target on the hop.
- `tests/ssrf-redirect-hops.test.js` line 116: the H1 pin that grades the hop; H1b through H5 follow below it.
