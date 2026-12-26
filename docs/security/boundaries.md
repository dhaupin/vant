---
version: 0.8.6
permalink: /security/boundaries
layout: default
title: Trust Boundaries
nav_order: 133
description: The boxes, the lines between them, and the named control on every crossing - so a missing check shows up as an empty cell instead of a surprise.
---

# Trust Boundaries

> A boundary is a line one component cannot cross without proving something.
> This page draws every line, then names the control that guards it.

A threat model in prose makes the reader assemble the picture. This page is the picture, plus the half a test can grade: one row per crossing, the control, and the `file:line` where the control runs. A crossing with no control is left visible in the table and named in [Gaps](#gaps) rather than drawn as if it were guarded.

## The picture

```mermaid
flowchart LR
    op["Operator"]
    cli["CLI (bin/)"]
    web["Web frontends (web/)"]
    rest["REST door :3456"]
    mcp["MCP door :3457"]
    wh["Webhook intake :3467"]
    pod["Pod (lib/)"]
    brain["Brain (models/)"]
    mesh["Mesh peers"]
    relay["Relay"]
    prov["Model provider"]
    term["Terminal"]
    src["Webhook source"]

    op -->|"command line"| cli
    cli -->|"in-process call"| pod
    web -->|"HTTP + x-api-key"| rest
    web -->|"HTTP + x-api-key or Bearer"| mcp
    rest -->|"validated call"| pod
    mcp -->|"tool + arguments"| pod
    src -->|"HMAC-signed event"| wh
    wh -->|"verified event"| pod
    mesh -->|"signed envelope"| pod
    pod -->|"files"| brain
    pod -->|"prompt, payload"| prov
    pod -->|"ciphertext envelope"| relay
    pod -->|"printed value"| term
```

## Every crossing

| Crossing | Direction | What crosses | Control | Enforced at |
|---|---|---|---|---|
| Operator to CLI | local process | a command line, env and file paths | The operator is the principal; a write still passes VAF and the capability gate | `lib/vaf.js:958`, `lib/gate.js:169` |
| Browser tab to REST door | inbound HTTP | a JSON body and a query string | `x-api-key` on a keyed door, then QoS, then escrow on a mutating verb | `lib/server.js:909` |
| Browser tab to MCP door | inbound HTTP | a tool name and its arguments | `mcp.requireKey` accepts `x-api-key` or `Bearer`, then the guest classifier, then the payload gate | `lib/mcp.js:7745`, `lib/guests.js:684`, `lib/tool-payload.js:422` |
| Guest to tool surface | in-process, after door auth | a role, a tool and a payload | Per-guest tool allow-list, write budget and response cap | `lib/guests.js:684`, `lib/guests.js:864`, `lib/guests.js:977` |
| Model text to tool dispatch | in-process | a tool name and arguments chosen by a model | The model is never a principal: an undeclared argument is refused before a handler reads it | `lib/tool-payload.js:422` |
| Agent to brain and storage | in-process | a path suffix and a value | Path containment refuses an escape, then the capability gate answers | `lib/storage/file.js:348`, `lib/gate.js:169` |
| Webhook source to intake | inbound HTTP | an event body | HMAC over the raw body against that route's secret, then the event filter | `lib/webhooks.js:538` |
| Mesh peer to crew bus | inbound HTTP | a signed envelope | Ed25519 envelope signature with `alg` and `kid` for a pinned peer, HMAC as a second factor, and a revocation epoch that refuses a revoked key | `lib/crew-bus.js:594`, `lib/crew-bus.js:452` |
| Pod to provider and public web | outbound | a prompt or a payload | `canNetwork`, the domain allowlist, the SSRF wall and the rebinding re-check | `lib/network.js:193`, `lib/network.js:223` |
| Pod to relay | outbound | an AES-256-GCM envelope | The payload is ciphertext; the peer decrypts with the channel key | `lib/api.js:1708` |
| Agent output to terminal | into the operator's session | message bodies, notes, titles | Control sequences are stripped at the print site, not in the stream | `lib/term.js:49` |
| Brain content to runtime | in-process | an island definition | The frozen source list and runtime-name table refuse an unknown one | `lib/islands.js:335` |

The data classes on each outbound row are enumerated in [Data Flow](/vant/security/data-flow). The attack side of these same surfaces is in the [Abuse-Case Catalog](/vant/security/abuse-cases).

## Gaps

These are crossings this page draws and cannot yet guard. They stay here so the empty cell is visible:

- **Pod to model provider** is gated at spend time, but escrow debits are not reconciled to provider usage, so an overspend is visible only on the bill (vant#634).
- **Brain content to runtime** is bounded by the frozen island source list and runtime-name table, but an approved island definition is still hand-editable data with no quarantine for what it declares (vant#625).
- **A new component** is not detected. The pull request checklist line is the thing that asks for this page and the [threat model](/vant/security/threat-model) to change with the code.

## Keeping this page true

`tests/boundaries.test.js` grades the table: every row needs a control, every `file:line` must resolve, and the page must stay linked from the [Security index](/vant/security). A control cell emptied by a future edit fails the suite. A new component or a new crossing moves the same table in the pull request - the checklist in `.github/pull_request_template.md` says so.

Known limits of the pin, stated: it proves a cited line exists, not that the line still enforces the control. A function renamed in place passes the line check and fails review, which is why the table names the mechanism as well as the location.
