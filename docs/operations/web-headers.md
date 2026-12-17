---
version: 0.8.6
permalink: /operations/web-headers
layout: default
title: Web Frontend Headers
nav_order: 92
description: The header set every Pages frontend must send, what each one sent before this was written down, and the check that keeps a new frontend from shipping without it.
---

# Web frontend headers

Three frontends ship HTML: `web/dashboard` (brain.creadev.org), `web/home` (vant.creadev.org) and `web/relay`. Each is its own Cloudflare Pages project with its own `public/_headers` file. Nothing compared them, so the set was real in one project and absent in two.

## What each one sent before

Measured from the tree on 2026-12-13:

| Header | dashboard | home | relay |
|---|---|---|---|
| `public/_headers` file | yes | **no** | **no** |
| `X-Frame-Options` | `DENY` | **none** | **none** |
| `X-Content-Type-Options` | `nosniff` | **none** | **none** |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | **none** | **none** |
| `Permissions-Policy` | set | **none** | **none** |
| `Cross-Origin-Opener-Policy` | `same-origin` | **none** | **none** |
| CSP | report-only, full | **none** | **none** |
| Off-origin script or stylesheet | 0 | 0 | 0 |

So the dashboard was the only frontend with a policy, and a fourth frontend could have shipped with nothing and no check would have noticed.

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

Pins: `tests/check-web-headers.test.js`, 13. Twelve of them build a fixture that lacks exactly one thing and assert the named code, so a checker that always passed would fail them. The suite header says plainly that the checker did not exist before this change, so the pins guard shipped behaviour and are not a two-way control.

Wiring `--check` into CI is the remaining step. It is not done yet.
