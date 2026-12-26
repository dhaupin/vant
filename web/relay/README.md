# vant-relay: the SOLO flavor (R1, prd-relay.md 4.0)

A **PURE relay**. Anyone hosts it SOLO on its own Pages project. It carries chain hops only: no admin surfaces, no accounts, no KV, and no default profile pin. The headless runtime (pod CLI, MCP, and lib) and the dashboard (Settings -> **Run with a relay**) execute through it.

## Deploy

**Deploy lanes (vant#783).** This app deploys as a Cloudflare Pages project and nothing else: there is no container image and no npm package. The runtime IS the Pages Functions under `functions/` (workerd), and the repo ships no Wrangler config, so a container would have to re-implement that runtime with `wrangler pages dev` and would silently drop the functions it forgot to wire. Any family publish matrix that lists this app must say `docker: false`. `tests/check-web-headers.test.js` pins that no app under `web/` carries a `Dockerfile`: if one is ever added, the pin fails so this decision moves with the artifact.

Connect this repo to a Cloudflare Pages project with these settings:

| Setting | Value |
|---------|-------|
| Framework preset | Vite |
| Root directory | `web/relay` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | 22 |

The Mode R functions under `functions/` deploy automatically with the project. The repo ships no Wrangler config.

The relay posture page also links the product surfaces: [Vant home](https://vant.creadev.org), [docs](https://docs.creadev.org/vant/), [dashboard](https://brain.creadev.org), [npm vant-os](https://www.npmjs.com/package/vant-os), and [Creadev.org](https://creadev.org). The command installs with `npm install -g vant-os`.

Set these two variables in Pages settings for both Production and Preview:

```text
VANT_RELAY_ENABLED=1
VANT_RELAY_GATE_KEY=<256-bit hex>      # mint one with: vant relay gate
```

The gate key must be at least 16 characters; `vant relay gate` mints a 256-bit hex value.

- Both unset or disabled: no `/api/r` surface answers. The capability, hop, and stream routes return 404.
- Enabled without a gate key: `/api/r/relay` and `/api/r/events` refuse with 503 and the typed code `E_RELAY_GATE_REQUIRED`. `/api/r/capabilities` still answers 200 with `gateReady: false`, so operators and clients can see why relay calls are closed.
- Enabled with a gate key: the hop and stream routes verify the key.
- Any other method on an `/api/r/*` route answers 405 `E_METHOD_NOT_ALLOWED` with the allowed verbs in `Allow`.

## Surfaces

| Route | Gate | What it does |
|-------|------|--------------|
| `GET /api/r/capabilities` | Public, cross-origin readable | The posture proof: flavor `solo-relay`, caps `r/2`, gate state, event surface, and what the relay does not have. Returns 404 when the relay is disabled. This route sets a wildcard CORS header because its data is public and secret-free. |
| `POST /api/r/relay` | `X-Signature-256` over the raw body bytes, or a complete sealed payload (`ct` plus `seal.sig` and `seal.ts`) | The hop intake for `relay.hop`. Spends the per-client-IP pre-auth request budget (120/min by default, `VANT_EDGE_RATE_PER_MIN`; 429 `E_EDGE_THROTTLED` with `Retry-After`) before body read or HMAC. Checks posture and key, signature or seal, a 10-minute freshness window, https-only origin with private and metadata IP-literal refusal, dotted public host names (`localhost`, `*.localhost` and single-label hosts refused), rooted path, and AES-256-GCM ciphertext shape. A present seal with a malformed shape answers 401. Body cap is 1 MiB; a chunked body is cancelled once the cap is crossed. A client disconnect aborts the upstream fetch and frees the slot. A 3xx hop answer is refused typed `E_RELAY_UPST` and never followed; the hop answer is capped at 512 KiB while streaming and cancelled on overflow. Refusals on a valid envelope ride the 200 ack with a typed code. Forwards `{ ct }` byte-verbatim, plus only a validated complete seal when the payload carried one. |
| `GET /api/r/events?origin=...&path=...&ts=...` | `X-Signature-256` over the exact query string | The r/2 SSE stream-through. Spends the same per-client-IP pre-auth request budget before signature work. Checks posture, key, signature, an integer freshness stamp, and the same origin and path guards (including the local-name and redirect refusal), then pipes the upstream stream body byte-verbatim. Live streams are bounded per isolate: 16 at once with no queue; the next stream answers 503 typed `E_RELAY_QUEUE_FULL` with `Retry-After: 1` before any upstream fetch. A client disconnect aborts the upstream fetch and frees the slot. The relay holds no keys and does not decode. Stream content shapes stay hop-visible until an end-to-end feed wrapper exists. |

Every active capability, relay, and stream response carries `x-content-type-options: nosniff` and `referrer-policy: no-referrer`. Wrong-method 405, rate-limit 429, and live stream responses also carry `cache-control: no-store` and those headers. The relay forwards to explicit public https origins only; it has no lab escape for plain http or private addresses.

## The fallback role

When a primary relay goes dark (a shared host or an edge outage), any other `web/relay` deploy speaking r/2 can take a slot. The client owns the chain and its order, never the relay. There is nothing to migrate:

- The Functions lib holds the checksummed kit contract plus the small flow-control module. There is no account store, KV, or ledger; the vendored files are source-pinned.
- The runtime path has zero credential identifiers (`session`, `cookie`, `Bearer`, `channelKey`, `apiKey`) in its request handlers. `test/readme-truth.test.ts` measures this, so the relay cannot learn logins even if compromised.
- No data cache and no store binding exist. The only module-scope state is the forward and stream counters plus a bounded (5000-bucket) per-client-IP fixed-window request counter in `functions/lib/edge-control.cjs`, which holds an address key, minute window, and count only. The hop keeps no request body, envelope, or replay state.
- Every hop body arrives as an AES-256-GCM envelope encrypted by the client before it reaches this host. The relay forwards ciphertext byte-verbatim and holds no key. The posture page states the same rule.

Pins: `tests/relay-parity.test.js` (the kit and face parity checks, 19 pins), `web/relay/test/readme-truth.test.ts` (this deploy face), and the `vant-relay` crashtest pack.

## The contract

The kit contract lives once in `web/kit/contracts/relay-contract.js`. This app vendors a byte-identical, `.sha256`-pinned copy. Run `node scripts/vendor-relay-kit.js` after any kit change; the parity pins fail on drift.

The relay holds no channel keys and no instance profile by construction. It verifies envelope shape and forwards. The end-to-end channel key belongs to the pairing-time rung described in `prd-relay.md` section 5.

## Verify

```bash
node tests/relay-parity.test.js        # kit/face parity checks and both vendored flavors
node scripts/vendor-relay-kit.js --check
npm --prefix web/relay ci             # dependencies from package-lock.json
npm --prefix web/relay test           # posture, capabilities, hardening, and deploy-face truth suites
npm --prefix web/relay run typecheck  # tsc -b --noEmit
```

## Linting

Linting runs from the repo root:

```bash
npm run lint:web    # eslint web/dashboard/{src,test,functions} + web/relay/{src,functions}
```

The relay has no local eslint dependency, so the repo-level script owns linting (issue #473).
