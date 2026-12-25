---
version: 0.8.6
permalink: /operations/web-headers
layout: default
title: Web Frontend Headers
nav_order: 92
description: The header set every Pages frontend must send and the check that keeps a new frontend from shipping without it.
---

# Web frontend headers

Three frontends ship HTML: `web/dashboard` (brain.creadev.org), `web/home` (vant.creadev.org) and `web/relay`. Each is its own Cloudflare Pages project with its own `public/_headers` file. Nothing compared them, so the set was real in one project and absent in two.

All three now ship a `public/_headers` file. Before this check, only `web/dashboard` sent a policy; `web/home` and `web/relay` sent none.

## The minimum set

`scripts/check-web-headers.js` grades every frontend that ships an `index.html`:

- `X-Content-Type-Options: nosniff`, exactly.
- `X-Frame-Options: DENY` or `SAMEORIGIN`. This is the one that enforces framing; a report-only CSP cannot.
- `Referrer-Policy`: `no-referrer`, `strict-origin` or `strict-origin-when-cross-origin`. `unsafe-url` and `origin` are refused.
- `Permissions-Policy`: present, because an unset policy leaves camera, microphone and geolocation on for every embedded frame.
- `Content-Security-Policy`, or `Content-Security-Policy-Report-Only`, with `default-src` and `frame-ancestors 'none'` or `'self'`.
- Every off-origin `<script src>` and stylesheet `<link>` carries `integrity="sha384-…"` or `sha512-…` plus `crossorigin`.

Extra headers are allowed. A stricter header is not drift; only a missing or weakened one is.

## Why report-only, not enforcing

The dashboard's file explains it: its enforcing policy would block the operator-entered pod endpoint in `connect-src`. The home page and the relay have no off-origin loads (the only `fetch()` calls in `web/home/src` are `/api/status/summary` and `/api/status/admin`, both same-origin), so their report-only policies are already strict enough to flip. The flip is a deploy-time decision: observe one clean report, then rename the header. The check accepts either form, so the flip needs no change here.

## What the check does not cover

- **Functions responses.** Pages does not apply `_headers` to them. The relay's `/api/r/*` routes and the home status routes set `nosniff` and `no-referrer` in code, and their own tests pin that.
- **HSTS.** The Cloudflare zone owns it. Two `Strict-Transport-Security` headers on one response make browsers ignore both, so a project-level copy would break the zone rule rather than add to it.
- **A deploy.** The check reads the `_headers` files that go into a build. It does not fetch a live URL, so a Pages project whose settings override the file would still pass here.
- **A frontend outside the list.** `FRONTEND_DIRS` in the script is `dashboard`, `home`, `relay`. A new frontend must be added there, and the check will then grade it. Until it is added, it is invisible.

## Running it

```bash
node scripts/check-web-headers.js           # human report
node scripts/check-web-headers.js --check   # exit 1 on drift
node scripts/check-web-headers.js --json    # machine report
node scripts/check-web-headers.js --root <dir>   # grade another tree
```

Pins: `tests/check-web-headers.test.js`, 14. Most build a fixture that lacks one required header or rule and assert the named code, so a checker that always passed would fail them; W1 grades the shipped tree and W12 grades case-insensitive header names. The last pin checks that every app declares Pages-only and no app ships a Dockerfile. The suite header says plainly that the checker did not exist before this change, so the pins guard shipped behaviour and are not a two-way control.

Wiring `--check` into CI is the remaining step. It is not done yet.
