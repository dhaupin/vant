# Dashboard and home experience review - measured at `febff2fb`

Read-only walk of a packed tarball install, following only the shipped files. Nothing was changed in this report's scope except the two README claims listed at the end.

## What a newcomer gets

```
npm i vant-os-0.8.6.tgz      # /workspace/exp/app
./node_modules/.bin/vant --version   -> 0.8.6
./node_modules/.bin/vant headless
```

`vant headless` prints:

```
[MCP] Server on 127.0.0.1:3457- 355 tools, 15 exposed (tier core)
[INFO] [Server] HTTP listening on 127.0.0.1:3456
[vant] pairing code (share with YOUR dashboard only): vhpair-…
  Ports: { mcp: 3457, api: 3456 }
  Health: http://localhost:3456/health
```

Measured on those ports: `GET /health` -> 200; `GET /` on 3456 -> **404**; `GET /` on 3457 -> **404**. There is no web surface at either port, and the 404 carries no sentence saying so.

## The dashboard, as the package ships it

- `package.json` `files` ships `web/dashboard/` **sources** and explicitly excludes the built app: `!web/*/dist`, `!web/*/node_modules`, `!web/*/.*`.
- Asking the pod to serve it, the way `config.example.ini:227` documents (`VANT_MCP_SERVE_WEB`, "frontend dir whose dist/ the MCP …"), answers:
  `[MCP] Mode B serve requested ("web/dashboard") but its dist/index.html is missing`.
- The shipped `docs/` never mentions the dashboard at all (`grep -rl -i dashboard docs` -> nothing), so "follow the shipped docs" gives no command and no port.

Net: **the dashboard cannot be opened from the package.** A newcomer needs a checkout, `npm i` and `npm run build` inside `web/dashboard`, then `VANT_MCP_SERVE_WEB=web/dashboard` against `vant headless`.

## Signed out / token

`vant headless` starts with `[auth] OPEN - no auth key resolvable`, so `GET /tools` answers **200 with no credential** (355 tools listed). `vant guest issue --name dashboard` mints a `vguest_` token and the same route answers 200 again - on a fresh install a token unlocks nothing that was locked. That is the documented local dev posture, but the README's "the MCP door IS the headless API" reads as protected.

## Empty states

There is no UI, so there are no empty states to read. The nearest thing a newcomer sees is the bare 404.

## Home page and docs lander

- `web/home` is **not in `files`** at all, so the public home page is not reachable from the package.
- `docs/` ships, but `vant docs build` prints eight `Skipping: docs/reference/….md not found` lines and ends `Updated 0 files / Done.` - it looks in the caller's cwd, not the package. `vant docs serve` says "must be installed" (docsify is not shipped).

## Ranked findings

| # | Class | Finding | Where |
|---|---|---|---|
| 1 | **wrong claim** | "A React dashboard … ships under `web/dashboard`" - the package ships sources only, and `VANT_MCP_SERVE_WEB` then refuses for a missing `dist/index.html` | `README.md:176` |
| 2 | **wrong claim** | "The other shipped frontends are `web/home` … and `web/relay`" - `web/home` is not in `package.json` `files` | `README.md:178` |
| 3 | dead end | No shipped doc names a dashboard command or port; the only instruction is the README's, which lands on finding 1 | `docs/**` (absent) |
| 4 | dead end | `VANT_MCP_SERVE_WEB` documented as "frontend dir whose dist/ the MCP serves", but the package never contains a `dist/` | `config.example.ini:227` |
| 5 | dead end | `vant docs build` in a package install updates 0 files and still says `Done.` | `bin/docs-build.js` (cwd-relative) |
| 6 | unclear | `GET /` on 3456 and 3457 is a bare 404; nothing says "there is no web UI at these ports" | `lib/server.js`, `lib/mcp.js` |
| 7 | unclear | A fresh pod is `[auth] OPEN` and `/tools` answers 200 unauthenticated; the README calls the door the API without saying it is unprotected by default | `README.md:110` |
| 8 | nice-to-have | `vant docs serve` needs docsify, which is not shipped and not mentioned in the quick start | `bin/docs.js` |

## Changed in this pass

Only the two false claims: `README.md:176` and `README.md:178` now say the package ships the frontend **sources**, name the build step, and drop `web/home` from the shipped list. No feature work, no redesign, no version change.
