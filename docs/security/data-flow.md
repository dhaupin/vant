---
version: 0.8.6
permalink: /security/data-flow
layout: default
title: Data Flow
description: Every outbound call site in the pod, its destination, the data class it can carry and the way to turn it off. A census test fails when a call site is missing from this page.
nav_order: 128
---

# Data Flow

> What leaves this machine, from where, and how to stop it.

Every outbound request in `lib/` and `bin/` starts at one of four primitives: `network.fetch`, `network.fetchJson`, a bare `fetch`, or `http.request`. This page lists all of them. `tests/data-flow-map.test.js` reads this table and the code, and fails when a call site is not listed or a row has no call site behind it.

Regenerate the measured list with `node tests/data-flow-map.test.js --list`.

## The walls

A call through `lib/network.js` passes these checks in order:

| Check | What it refuses | Where |
|---|---|---|
| Capability gate | `canNetwork` is false in the default sandbox. A `system: true` caller skips this and authorizes at its own entry point | `lib/network.js` |
| Domain allowlist | A host the operator did not allow. The allowlist is empty by default, so public hosts pass and internal addresses do not | `lib/network.js` `isDomainAllowed` |
| SSRF wall | An internal, link-local or metadata address, before the socket opens | `lib/network.js` `resolveAndCheckIP` |
| DNS rebinding | A public name that resolves to an internal address at connect time | `lib/network.js` `_guardedLookup` |
| Redirect hop | A downgrade, a credential on a new origin, a method or body replayed on a 301/302/303, more than the hop ceiling | `lib/network.js` |
| Body ceiling | A response larger than the caller's cap or the transport cap | `lib/network.js` |

A bare `fetch` call gets none of these. The rows below mark that difference, because it is the point of the map.

## The call sites

| site | primitive | destination | data class | opt-out |
|---|---|---|---|---|
| `lib/remote.js` | `network.fetch` | `api.github.com`, a GitLab or Gitea host, a Bitbucket API host, from provider config | brain, secret | No provider token and no repo configured. The token rides a header, the brain files ride the body on a push |
| `lib/webhooks.js` | `network.fetch` | The URL an operator registered as a webhook route | payload | Register no route. The body is the event payload the subscriber built |
| `lib/webhooks.js` | `network.fetch` | The URL the caller passed to `sendWebhook` | payload | Do not call it. The body is the caller's own object |
| `lib/api.js` | `network.fetch` | The relay origin named in the envelope, path appended | payload | Relay disabled. The body is an AES-256-GCM envelope, so the peer reads ciphertext only |
| `lib/api.js` | `network.fetch` | The relay URL from relay config (`relaySend`) | payload, metadata | No relay client configured. The envelope carries ciphertext plus event name, sender and nonce |
| `lib/api.js` | `http.request` | This pod's own MCP door on loopback, `/mcp/exec` | payload | Loopback only. The door's own auth chain runs |
| `lib/adapters/synmergia.js` | `network.fetch` | The door URL from adapter config, a remote host or loopback | payload, secret | No adapter configured. The door token is the credential |
| `lib/crew-bus.js` | `network.fetch` | The node URL from the crew node registry, `/<node>` | payload | Register no node. The body is a signed, canonical envelope |
| `lib/connectors/entropy.js` | `network.fetchJson` | `services.swpc.noaa.gov`, `api.nasa.gov` | none | `entropy.cosmic` is off by default. A GET with a demo key, no brain content |
| `lib/embedders/openai.js` | `fetch` | `api.openai.com`, `/embeddings` (single and batch ride the one call site) | prompt, brain | No `OPENAI_API_KEY`. The body runs through `lib/egress-filter.js` first (redact is the default). Bare `fetch`: the network walls do not run |
| `lib/connectors/pinecone.js` | `fetch` | `<index>.pinecone.io` from connector config | vector, metadata | No Pinecone config. Bare `fetch`: the host label is charset metered |
| `lib/connectors/s3.js` | `fetch` | The S3 endpoint and bucket from connector config | brain, secret | No S3 credentials. The signature rides the headers, the object rides the body |
| `lib/connectors/s3.js` | `fetch` | The S3 endpoint, a bucket HEAD | secret | Same as the row above. A status probe carries no object |
| `lib/connectors/mycelium.js` | `fetch` | `MYCELIUM_URL`, loopback `127.0.0.1:8765` by default | prompt, vector | No Mycelium config. A local sidecar unless the operator points it elsewhere |
| `lib/sidecar.js` | `http.request` | The sidecar process this pod spawned, on loopback | payload | Do not request the sidecar. Loopback only, with a per-run token |
| `lib/telegram.js` | `network.fetchJson` | `api.telegram.org`, the bot API | payload, metadata | `TELEGRAM_BOT_TOKEN` unset. The chat text is the payload |
| `lib/update.js` | `network.fetchJson` | `api.github.com`, the latest release | none | Do not run an update check. A GET with no body |
| `lib/health.js` | `network.fetchJson` | `api.github.com`, the connectivity probe | none | Do not run the live probe (`options.probes` replaces it). A GET with no body |
| `lib/mcp.js` | `network.fetch` | The URL a caller passed to the MCP tool `vant_network_fetch` | payload | Close the door, or deny the tool. `skipDomainCheck`, `system` and the LAN policy are pinned off for this door |
| `lib/mcp.js` | `network.fetchJson` | The URL a caller passed to `vant_network_fetchJson` | none | Same as the row above |
| `lib/mcp.js` | `network.fetchJson` | The pod host and port a caller named, `/mcp/exec`, from the `vant_remote_call` tool | payload | A loopback pod by default. Still a caller-chosen address; the sandbox network capability, domain allowlist and SSRF wall apply |
| `lib/brain.js` | `network.fetchJson` | The remote brain URL from config, `/brain/<name>.json` | none | No remote URL. A GET with no body. **Fixed (vant#814):** it rides `lib/network.fetchJson`, so the deadline, the internal-IP wall and the circuit breaker all apply, and a non-404/410 failure is emitted before the read answers `null` |
| `bin/boot.js` | `fetch` | The image URL passed to boot | none | Do not pass a remote image URL. A GET with no body. Bare `fetch` |
| `lib/network.js` | `fetch` | The URL the caller named (the transport itself) | payload | This is the wall, not a caller. `measureLatency` probes a configured target with no body |
| `lib/network.js` | `fetch` | The `Location` of a redirect, after the hop rules | payload | Internal to the transport. A hop is re-checked, never inherited, so the class is whatever the first call carried |
| `lib/network.js` | `fetch` | The URL a caller named, through `fetchJson` | payload | Internal to the transport. The JSON wrapper adds a content type and taints the parsed answer |

## What the map cannot see

- A git remote. `lib/connectors/selfhosted.js` pushes and pulls through the `git` binary, so the traffic is the git client's, not this library's.
- A vendor SDK inside `node_modules`. No pod module requires one for network I/O today, and this census would not see one if it did.
- The DNS query a name lookup makes, and a reverse proxy an operator puts in front of the pod. Both belong to the deployment, not to this tree.
- A model provider that a connector declares but this tree does not call. The embedder above is the only model endpoint in `lib/`.

## What to add when you add a request

1. Make the call through `lib/network.js` unless the destination is loopback or you can say why not.
2. Add one row to the table above: the file, the primitive, the destination, the data class and the opt-out.
3. Run `node tests/data-flow-map.test.js`. An unlisted call site fails the census and names the file.
