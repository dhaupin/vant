---
version: 0.8.6
permalink: /security/environment
layout: default
title: Environment & Limits
description: Platform requirements, ports, outbound behavior, and the environment variables that tune Vant.
nav_order: 70
---

# Environment & Limits

> Platform requirements, network behavior, and the main environment variables. For the full config registry, see [Configuration](/vant/reference/config).

## Platform requirements

| Requirement | Value |
|-------------|-------|
| Node.js | `>=20.19.0 <27.0.0` per `package.json`; `.nvmrc` pins 22 |
| npm | A version that supports the committed lockfile |
| Git | 2.x for brain sync and branch features |
| Database | None. State is files in the repository and brain tree |

Runtime dependencies are small and declared in `package.json`: `yaml`, `gamestruct`, `jsqr`, and `qrcode-generator`. There is no Express, Redis, chalk, or `js-yaml` dependency. The HTTP and MCP servers use Node's built-in `http` module, and CLI color comes from `lib/theme.js`.

## Ports and binds

All listeners bind to `127.0.0.1` by default. The Docker image overrides the bind to `0.0.0.0` inside the container; keep published ports on host loopback or put TLS in front.

| Port | Service | Command or module | Override |
|------|---------|-------------------|----------|
| 3456 | REST sidecar | `vant server` | `VANT_SERVER_PORT`, `VANT_SERVER_BIND` |
| 3457 | MCP door | `vant mcp` | `VANT_MCP_PORT`, `VANT_MCP_BIND` |
| 3467 | Webhook receiver and relay face | `lib/webhooks.js` | `VANT_WEBHOOK_PORT`, `VANT_WEBHOOK_BIND` |
| 3468 | Health and metrics HTTP | `lib/health.js start()` | `VANT_HEALTH_PORT`, `VANT_HEALTH_BIND` |
| 4890 | Mesh crew bus default | `lib/genesis.js` | Per-call `port` option |

Plaintext HTTP is allowed on loopback binds. The REST sidecar refuses a non-loopback bind without TLS unless `--insecure` or `VANT_SERVER_INSECURE=1` is set on purpose; provide `VANT_SERVER_CERT` and `VANT_SERVER_KEY` for native TLS. The MCP door has no TLS listener and does not refuse a non-loopback bind: it serves plaintext and relaxes only the Host check; the Origin check, rate limiter, and auth gate still apply. For a remote host, keep the doors on loopback and use a TLS reverse proxy (or bind only the REST sidecar with TLS).

Firewall example for a local-only install:

```bash
ufw default deny incoming
ufw allow from 127.0.0.1 to any port 3456 proto tcp
ufw allow from 127.0.0.1 to any port 3457 proto tcp
```

If you intentionally expose a door to a LAN, allow the exact port and source range you need. Do not open 3456 for the MCP door; MCP uses 3457.

## GitHub and sync providers

Vant syncs through git providers. GitHub is the default; GitLab, Bitbucket, Gitea, and self-hosted Git are also supported through the provider registry in `lib/remote.js`.

GitHub API limits apply to sync and update checks:

| Token type | Requests per hour |
|------------|-------------------|
| Unauthenticated | 60 |
| Authenticated personal token | 5,000 |
| `GITHUB_TOKEN` in GitHub Actions | 1,000 per repository |

Use a fine-grained token with only the repository access you need. For a private brain repository, `Contents: read/write` is the core permission. Add pull request permissions only if your workflow opens pull requests. Keep the token in the environment or `.env`, never in `config.ini`, a commit, or a log.

Vant does not poll GitHub by default. `vant sync` is manual. `vant node` polling requires explicit opt-in with `--enable-polling` plus `VANT_AGREE_AUTO_SYNC=true` or the typed `AGREE` prompt, and prints a warning about automated use. Prefer a scheduled sync job when you need periodic updates.

## What is stored and what is sent

The brain lives in `models/public/<brain>/` and `models/private/<brain>/`. The private tree is gitignored by default. Configuration and tokens stay local; `.env` is never synced. The audit ledger at `models/private/<brain>/.audit.json` records actions locally and masks known credential shapes, secret-named keys, and home paths. Other personal data can still appear in a row; see [Erasure](/vant/security/erasure) and [Privacy](/vant/security/privacy).

Vant makes no analytics or telemetry calls. Outbound requests happen only through configured features: git sync, webhooks, relay, mesh peers, optional model embeddings, optional connectors, Telegram, update checks, and health probes. The complete call-site map is [Data Flow](/vant/security/data-flow). The model-provider filter is [Egress Filter](/vant/security/egress).

## Proxy and TLS

Vant implements no proxy tunnel of its own. On Node 24, start the process with `NODE_USE_ENV_PROXY=1` and set `HTTPS_PROXY`; without that flag Node ignores `HTTPS_PROXY`. Global `fetch()` is not covered by the proxy flag, so calls that use `fetch` go direct.

```bash
export NODE_USE_ENV_PROXY=1
export HTTPS_PROXY=http://proxy:8080
export VANT_CA_BUNDLE=/etc/vant/proxy-ca.pem
```

`VANT_CA_BUNDLE` adds a private CA to the default trust roots. It cannot remove roots. TLS verification stays on; there is no switch to disable it. See [Egress Filter](/vant/security/egress) for the measured proxy and TLS behavior.

## Environment variables

This table lists the variables operators use most. The full declared registry is in [Configuration](/vant/reference/config) and `config.example.ini`.

`vant`, `vant start`, and `vant health` load simple `KEY=VALUE` pairs from the cwd `.env` before config and storage hydrate. The loader accepts only a regular non-symlink file, requires mode `0600` or `0400` on POSIX, ignores comments and blank lines, requires exact variable names and never prints values; variables already set in the process environment always win. Fresh `vant init --yes` installs mint distinct `VANT_TOKEN_SECRET`, `VANT_AUDIT_HEAD_SECRET` and `VANT_STORAGE_KEY` values plus `VANT_STORAGE_ENCRYPT=required` into `.env`; legacy installs with existing `models/` content and installs without `.env` keep plaintext unless the operator opts in, and an install without `VANT_AUDIT_HEAD_SECRET` keeps the legacy `VANT_TOKEN_SECRET` fallback for audit anchors.

### Core and runtime

| Variable | Purpose |
|----------|---------|
| `VANT_BRAIN` | Select the active brain for this process |
| `VANT_MODE` | Force mode: `cli`, `mcp`, or `headless` |
| `VANT_LOG_LEVEL` | Log level |
| `VANT_TOOL_TIER` | Expose `core`, `extended`, or `all` on the MCP tool surface |
| `VANT_AGENT_ID` | Agent identity for isolation and lease checks |
| `VANT_AGENTS_MAX` | Agent roster quota (default 10) |

### Git sync

| Variable | Purpose |
|----------|---------|
| `GITHUB_TOKEN` | GitHub token for sync (canonical) |
| `GITHUB_REPO` | Repository in `config.ini` |
| `GITHUB_BRANCH` | Branch in `config.ini` |
| `VANT_GITHUB_TOKEN` | Fallback token name read by `lib/config.js` |
| `VANT_GITHUB_REPO` | Fallback repository name read by `lib/config.js` |
| `VANT_AGREE_AUTO_SYNC` | Explicit opt-in for `vant node` polling |
| `GITLAB_TOKEN`, `GITLAB_URL` | GitLab provider |
| `GITEA_TOKEN`, `GITEA_URL` | Gitea provider |
| `BITBUCKET_TOKEN` | Bitbucket provider |

### Doors and auth

| Variable | Purpose |
|----------|---------|
| `VANT_AUTH_KEY` | Canonical shared auth key for the HTTP REST and MCP doors |
| `VANT_API_KEY`, `VANT_MCP_API_KEY` | Deprecated aliases for `VANT_AUTH_KEY` |
| `VANT_MCP_PORT`, `VANT_MCP_BIND` | MCP door port and bind address |
| `VANT_MCP_REQUIRE_KEY` | Require a credential (`1` or `true`) on `/mcp/exec` and `/mcp/events` |
| `VANT_MCP_RATE_LIMIT` | Per-client MCP request budget: requests per 30-second window (default 240; `0` disables) |
| `VANT_MCP_TRUST_PROXY` | Trust the first `X-Forwarded-For` hop for the limiter when set to `1`, `true`, `yes`, or `on` |
| `VANT_MCP_SERVE_WEB` | Frontend directory that contains `dist/index.html`; the MCP door serves that `dist/` directory at `/` |
| `VANT_SERVER_PORT`, `VANT_SERVER_BIND` | REST sidecar port and bind address |
| `VANT_SERVER_CERT`, `VANT_SERVER_KEY` | TLS certificate and key for the REST sidecar |
| `VANT_SERVER_INSECURE` | Allow plaintext HTTP on a non-loopback bind |
| `VANT_SERVER_AUTH_REQUIRED` | Require the shared key on the REST sidecar |
| `VANT_GATE_STRICT` | Standalone sandbox posture, strict by default: unset, `1`, or `true` denies untouched or missing library sandboxes with `GATE_SANDBOX_NOT_CONFIGURED` (Vant's own `bin/` operator entrypoints keep the advisory unless set to `1`/`true`); explicit `0` or `false` opts into the legacy allow-with-one-time-advisory posture for all callers; a malformed value fails closed with `GATE_STRICT_INVALID`. Fresh init leaves it unset; `vant doctor --security` reports the `gate-strict` row |
| `VANT_WEBHOOK_PORT`, `VANT_WEBHOOK_BIND` | Webhook and relay listener |
| `VANT_MCP_CORS_ORIGINS` | Comma-separated exact origins allowed to call the pod door from a browser; unset or empty means no browser origin may call the door |
| `VANT_WEBHOOK_CORS_ORIGINS` | Explicit CORS origin allowlist for webhook routes |
| `VANT_HEALTH_PORT`, `VANT_HEALTH_BIND` | Health and metrics listener |
| `VANT_SIDECAR_HOST` | Language sidecar host (default loopback) |

### Crypto, storage, and guests

| Variable | Purpose |
|----------|---------|
| `VANT_TOKEN_SECRET` | Secret for signing auth tokens; also the legacy fallback for audit head MACs when `VANT_AUDIT_HEAD_SECRET` is unset |
| `VANT_AUDIT_HEAD_SECRET` | Dedicated HMAC-SHA-256 key (minimum 16 characters) for the local audit head and offsite anchor; an explicit malformed or short value fails closed with `ENCRYPT_KEY_INVALID`, while unset keeps the legacy `VANT_TOKEN_SECRET` fallback reported by doctor as shared; use `vant init --reanchor-audit-head` when adding it to a legacy install |
| `VANT_AUDIT_HEAD_REQUIRE_DEDICATED` | Strict audit-head policy: `1` or `true` refuses the shared `VANT_TOKEN_SECRET` fallback with `ENCRYPT_KEY_INVALID` on writes, reads and offsite publication; `0`, `false`, or unset keeps the warned legacy fallback; malformed values fail closed. Fresh `vant init` writes `1` when the dedicated key is distinct; legacy reruns keep their posture, and `vant doctor --security` reports the `audit-head-strict` row |
| `VANT_STORAGE_KEY` | Key for at-rest storage and brain encryption |
| `VANT_STORAGE_ENCRYPT` | At-rest encryption for storage and brain files: `1` or `true` enables the lazy posture, `required` enables encryption and refuses boot without `VANT_STORAGE_KEY`, `0`/`false`/unset keeps plaintext. Fresh `vant init` writes `required` to `.env`; legacy/no-`.env` installs stay plaintext; malformed values fail closed with `CONFIG_INVALID` |
| `VANT_MSG_ENCRYPTED` | Message encryption (default on) |
| `VANT_KEYCHAIN` | Set to `1` or `true` to read the auth key from the OS keychain after `VANT_AUTH_KEY` |
| `VANT_CA_BUNDLE` | Extra CA bundle for TLS verification |
| `VANT_GCM_NONCE_BUDGET` | Pinned-salt GCM nonce budget (default 1,048,576) |
| `VANT_GUESTS_READ_BUDGET` | Guest read requests per window (default 120; 0 disables) |
| `VANT_GUESTS_WRITE_BUDGET` | Guest write requests per window (default 60; 0 disables) |
| `VANT_GUESTS_READ_WINDOW_MS` | Fixed window in milliseconds for guest read and write budgets (default 60000) |
| `VANT_GUESTS_MAX_RESPONSE_BYTES` | Guest response cap in bytes (default 262144; 0 disables) |
| `VANT_GUESTS_MAX` | Maximum guest identities in the ledger (default 100) |
| `VANT_CREW_SIGNATURES` | Mesh envelope signature posture: `required` (default), `auto`, or `legacy` |
| `VANT_MEMORY_REQUIRE_EXPECT_REV` | Opt-in strict memory write policy: `1` or `true` refuses unchecked `learn()`, `state()` and `forget()` writes without `expectRev` with `MEMORY_INPUT_INVALID`; `0`, `false`, or unset keeps last-wins writes; malformed values fail closed. Fresh init leaves it unset; `vant doctor --security` reports the `memory-strict` row |

### Model provenance

A caller or `VANT_MODEL_*` declaration on an audit row is self-attested, and default strict provenance refuses it. A gateway that terminates the model call can stamp the resolved version into the row (`source: "gateway"`): Vant verifies an HMAC-SHA256 attestation (shared-secret key ring) or an Ed25519 attestation (pinned public keys) before it stores the row or the pin. A gateway can also bind the exact response bytes by including `responseSha256` from `model-provenance.responseDigest()` in the signed object; under default strict both gateway and provider attestations must bind `responseSha256`, and explicit `VANT_MODEL_GATEWAY_REQUIRED=0`/`false` restores legacy untied gateway attestations and keeps the response hash out of the model pin identity. For key rotation, `VANT_MODEL_GATEWAY_KEYS` maps key ids to shared secrets and `VANT_MODEL_GATEWAY_PUBLIC_KEYS` maps key ids to Ed25519 public keys. A provider that signs its own response can stamp `source: "provider"` with a mandatory `responseSha256` and an Ed25519 attestation over the canonical provider bytes; Vant verifies it against pinned public keys in `VANT_MODEL_PROVIDER_PUBLIC_KEYS` (with optional `VANT_MODEL_PROVIDER_KID` pinning). `model-provenance.signProviderResponse()` and `model-provenance.signGatewayResponse()` build response-bound Ed25519/HMAC attestations from a caller-supplied key, and `vant model sign` exposes the same flow over key files. `vant model verify --response-file <path> --attestation-file <path> [--json]` verifies a signed response offline against pinned provider/gateway keys or the gateway secret, requires `responseSha256` to match the exact response bytes, and exits 0 verified / 1 refused / 2 usage or unreadable input. Stock providers must call the helper or sit behind a signing gateway; under default strict an unpinned caller/declared row is refused unless the operator explicitly opts out, and Vant verifies only an attestation that is supplied and still calls no model itself. `vant doctor --security` reports the `model-gateway` row.

```bash
vant model verify --response-file response.txt --attestation-file attestation.json --json
```

| Variable | Purpose |
|----------|---------|
| `VANT_MODEL_PROVIDER`, `VANT_MODEL`, `VANT_MODEL_VERSION`, `VANT_PROMPT_TEMPLATE_ID` | The declared model read by `vant model verify` and carried by an export bundle (self-attested) |
| `VANT_MODEL_GATEWAY_KEY` | Shared HMAC-SHA256 key that verifies a gateway-stamped provenance when `VANT_MODEL_GATEWAY_KEYS` is unset; without a key, a `gateway` provenance refuses `E_MODEL_PROVENANCE_INVALID` |
| `VANT_MODEL_GATEWAY_KID` | Optional key id: when set, a gateway attestation must name the same `kid` in any key mode |
| `VANT_MODEL_GATEWAY_KEYS` | Optional JSON object mapping `kid` to shared secret for gateway key rotation (for example `{"gw-1":"old-secret","gw-2":"new-secret"}`). When set it takes precedence over `VANT_MODEL_GATEWAY_KEY`; an attestation must name a configured `kid`, and malformed JSON or an invalid entry refuses `E_MODEL_PROVENANCE_INVALID` |
| `VANT_MODEL_GATEWAY_PUBLIC_KEYS` | Optional JSON object mapping `kid` to a base64 raw 32-byte Ed25519 public key or PEM SPKI public key for `alg: "ed25519"` gateway attestations; malformed JSON, an invalid entry or an unknown `kid` refuses `E_MODEL_PROVENANCE_INVALID` |
| `VANT_MODEL_PROVIDER_PUBLIC_KEYS` | Optional JSON object mapping `kid` to a base64 raw 32-byte Ed25519 public key or PEM SPKI public key for `source: "provider"` Ed25519 response attestations; malformed JSON, an invalid entry or an unknown `kid` refuses `E_MODEL_PROVENANCE_INVALID` |
| `VANT_MODEL_PROVIDER_KID` | Optional key id pin for provider-signed responses: when set, a provider attestation must name the same `kid` |
| `VANT_MODEL_GATEWAY_REQUIRED` | Provenance policy, strict by default: unset, `1`, or `true` refuses caller/declared self-attested provenance and requires a verified response-bound attestation from either a gateway or a provider-signed response (both must bind `responseSha256`); explicit `0` or `false` opts into legacy self-attestation and untied gateway attestations; a malformed value fails closed with `E_MODEL_PROVENANCE_INVALID`. Fresh init leaves it unset; `vant doctor --security` reports the `model-gateway` row |

### Dependency provenance

`npm run audit-deps` and `--provenance-check` verify new dependencies against named review pins. Optional trust pins:

| Variable | Purpose |
|----------|---------|
| `VANT_DEPSTRUCT_TRUST_ROOT` | Path to a pinned Sigstore `trusted_root.json`-shaped file for Fulcio chain verification, Rekor inclusion and signed checkpoints, optional `validFor` windows and pinned registry keys |
| `VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS` | Path to the previous pinned trust root during staged rollover; both files must parse strictly and both pin sets apply until removed |
| `VANT_DEPSTRUCT_REGISTRY_KEYS` | JSON object (or array of `{keyid, key}` entries) mapping npm registry key ids to PEM or base64 DER SPKI public keys for ECDSA P-256 SHA-256 verification of `dist.signatures` |
| `VANT_DEPSTRUCT_TUF_ROOT` | Path to pinned TUF root metadata JSON; verifies Ed25519 threshold signatures over canonical `signed` metadata and expiry during `--provenance-check`, and validates any `timestamp`/`snapshot`/`targets` roles the update metadata uses; malformed input exits `2`, verification failure exits `1` |
| `VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS` | Optional path to the previous pinned TUF root metadata for staged rollover; requires strictly increasing version and both old and new root thresholds |
| `VANT_DEPSTRUCT_TUF_TIMESTAMP`, `VANT_DEPSTRUCT_TUF_SNAPSHOT`, `VANT_DEPSTRUCT_TUF_TARGETS` | Paths to pinned local TUF timestamp/snapshot/targets metadata JSON (all three required together with `VANT_DEPSTRUCT_TUF_ROOT`); each verifies its root role threshold and expiry and the chain binds exact version, hash and length; malformed input exits `2`, verification failure exits `1` |
| `VANT_DEPSTRUCT_TUF_STATE` | Path to a persisted TUF version-floor JSON state file (`vant.depstruct.tuf-state/2`; legacy v1 accepted) updated atomically only after verification passes; a root/timestamp/snapshot/targets or delegated-role version below the stored floor refuses with exit `1`, malformed state exits `2` |
| `VANT_DEPSTRUCT_TUF_MIRROR` | Explicit HTTPS base URL (HTTP only on loopback for local tests) from which `--provenance-check` fetches a bounded root rotation chain (`2.root.json` then sequential `<n>.root.json`, or one-time `root.json`), `timestamp.json`, `snapshot.json`, `targets.json`, delegated `<role>.json` and signed-snapshot `succinct_roles` bin files under the pinned root; every root revision must satisfy old and new thresholds, expiry, strictly increasing version and key continuity rules before it is trusted, and rollback is refused by `VANT_DEPSTRUCT_TUF_STATE`; mutually exclusive with the local metadata paths; redirects, credentials, query strings, fragments, non-loopback HTTP, private/link-local IP literals, responses over 1 MiB and timeouts refuse with exit `2` |
| `VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS` | Per-request timeout in milliseconds for remote TUF metadata fetches (default 10000; accepted range 100-60000); malformed or out-of-range values exit `2` |
| `VANT_DEPSTRUCT_TUF_CACHE` | Optional path to a JSON conditional-request cache (`vant.depstruct.tuf-http-cache/1`) for the mirror lane; requires `VANT_DEPSTRUCT_TUF_MIRROR`; sends `If-None-Match` / `If-Modified-Since`, accepts `304` only with a cached body that passes all normal verification, is capped (256 entries, 8 MiB total, 1 MiB per body), is written atomically only after a clean pass, and malformed/unreadable/oversized input exits `2` without overwriting |
| `VANT_DEPSTRUCT_TUF_TARGETS_DIR` | Optional directory where a verified mirror target set is fetched and length/hash-verified (top-level and delegated targets, up to 64 files, 16 MiB each, 64 MiB total declared, safe relative paths, symlink refusal, atomic `0600` writes); requires `VANT_DEPSTRUCT_TUF_MIRROR`; mismatch exits `1` with `provenance:tuf-target`, fetch/path/write faults exit `2` |
| `VANT_DEPSTRUCT_PUBLISHER_IDENTITIES` | Optional JSON object mapping package names to expected bundle-certificate SAN URI/email identities (a string or array of up to 16); when set, every new dependency needs a pin and the verified leaf certificate `subjectAltName` must match one pinned identity exactly (`provenance:publisher`); malformed or empty values exit `2` |

### Signed brain history

`lib/brain-history.js` adds an opt-in second write gate between git and the runtime: it verifies that commits touching `models/` carry a git signature from a signer in a pinned SSH `allowed_signers` file. When `VANT_BRAIN_HISTORY_REQUIRED=1`, both boot doors verify history before state moves and refuse an unsigned, forged or untrusted commit. `vant doctor --security` reports a `brain-history` row (`ok` verified, `warn` unconfigured, `fail` failed or malformed). The gate is off by default; branch protection still controls who can push or rewrite history.

| Variable | Purpose |
|----------|---------|
| `VANT_BRAIN_HISTORY_REQUIRED` | Opt-in strict history gate: `1` or `true` refuses boot before state moves unless every commit in range touching `models/` is signed by a pinned signer; `0`, `false`, or unset leaves the gate off; malformed values fail closed |
| `VANT_BRAIN_TRUSTED_SIGNERS` | Path to a regular non-symlink SSH `allowed_signers` file naming trusted commit signers; required when the strict gate is enabled |
| `VANT_BRAIN_HISTORY_BASE` | Optional git revision for the verified range (`base..HEAD`); unset verifies all commits on `HEAD` touching `models/`, up to the 500-commit cap which fails closed when exceeded |

## Limitations

- The CLI has no multi-user login. The operator shell is the trusted principal. Use guest tokens and operator seat tokens on the MCP door.
- Multi-brain installs exist, but one process runs one crew runtime.
- External providers and connectors are optional. Each has its own credentials and data handling.
- The MCP door has no built-in TLS listener. Use a TLS reverse proxy; the REST sidecar's `--cert` and `--key` options protect only the REST sidecar.
- `vant secret set` does not persist values. Use environment variables or `vant config set` for token-shaped keys.

## Related

- [Configuration](/vant/reference/config) - full config registry and keys
- [Privacy](/vant/security/privacy) - what stays local and what can leave
- [Data Flow](/vant/security/data-flow) - every outbound call site
- [Egress Filter](/vant/security/egress) - model-provider redaction and TLS policy
- [Best Practices](/vant/security/best-practices) - hardening checklist
