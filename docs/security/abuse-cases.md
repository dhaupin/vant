---
version: 0.8.6
permalink: /security/abuse-cases
layout: default
title: Abuse-case catalog
nav_order: 72
description: Every attack surface against its six STRIDE letters, each cell answered by a test that exists or an accepted gap with an issue.
---

# Abuse-case catalog

> Bottom-up testing finds what someone thought of. This catalog is top-down: for
> each surface, every STRIDE letter has a cell, and no cell may be blank. A cell
> is either a test that exists or an accepted gap with an issue and a reason.

The catalog is checked by `scripts/abuse-catalog.js` and pinned by
`tests/abuse-catalog.test.js`. The gate fails on four things:

- a surface in the registry with no section (a surface nobody catalogued),
- a surface with a missing or duplicated STRIDE letter,
- a cited test path that does not exist,
- a gap that does not carry an issue number and a reason.

The surface registry and the module each surface names live in
`scripts/abuse-catalog.js`, so a surface cannot be retired from the code while
the catalog still describes it.

## How to read a row

`test:` names the suite that exercises the abuse case. The suite does not have
to use that sentence as a title; it must be the surface's evidence for that
abuse class.

`gap:` is an accepted gap. The issue is where the fix is tracked. The reason
says what is missing today, so the cell is a decision, not a blank.

### mcp-door

Surface: `lib/mcp.js` - the JSON-RPC tool door, its guest policy and the
security chain every call passes.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A caller presents a guest token, or a role, that was issued to another principal. | `test: tests/guests.test.js` |
| T | A mutating tool is classified as a read and skips the stricter chain. | `test: tests/audit-round3.test.js` |
| R | A tool call runs with no chain-witness row that names the path it took. | `test: tests/chain-witness.test.js` |
| I | A refused tool call answers HTTP 200 with the raw internal message. | `test: tests/door-error-honesty.test.js` |
| D | A body or a guest response is unbounded, so one caller can exhaust the door. | `test: tests/door-size-caps.test.js` |
| E | A guest calls a sudo or habitat authority tool and widens its own scope. | `test: tests/audit-round4.test.js` |

### rest-door

Surface: `lib/server.js` - the headless HTTP door and its route table.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A request is served with no API key while the install requires one. | `test: tests/auth.test.js` |
| T | A route registered under a read verb writes state. | `test: tests/rest-route-table.test.js` |
| R | A 500 cannot be traced to one request and one server-side record. | `test: tests/audit-round38-servertruth.test.js` |
| I | A 500 body echoes the error text, an errno or an absolute path. | `test: tests/audit-round38-servertruth.test.js` |
| D | A declared body over the cap is read to the end before refusal. | `test: tests/door-size-caps.test.js` |
| E | A route carries a capability the caller was never granted. | `test: tests/rest-route-table.test.js` |

### webhooks

Surface: `lib/webhooks.js` - the inbound receiver, its filters, its reply path
and its rotation.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A captured signed request is replayed as a fresh event. | `test: tests/webhook-hardening.test.js` |
| T | A filter expression fails open and dispatches an event the route excludes. | `test: tests/audit-round4.test.js` |
| R | A remote 5xx answer is recorded as a delivered webhook. | `test: tests/audit-round65-webhookguest.test.js` |
| I | GET /info on a route returns its HMAC secret. | `test: tests/audit-round4.test.js` |
| D | A client's bad bytes are answered as a 500 server fault, and the parser text is echoed. | `test: tests/webhook-body-verdict.test.js` |
| E | A webhook route can be created or widened by a principal with no capability to do it. | `pin: tests/webhook-hardening.test.js H9-H9c` - `register`, `rotate` and `addFilter` ask `canWrite` through `lib/webhooks.js` `_checkWrite`, so an explicitly configured sandbox without that capability refuses with `CAPABILITY_NOT_ALLOWED` (vant#685). |

### brain-write

Surface: `lib/brain.js` - the write path, the storage gate and the growth
policy.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A writer reaches another brain's root under this brain's identity. | `test: tests/audit-round64-storagerls.test.js` |
| T | A write lands without VAF, QoS and escrow on the path. | `test: tests/audit-round27-braingate.test.js` |
| R | A write lands with no anchor, so the trail cannot prove it happened. | `test: tests/audit-round42-learnanchor.test.js` |
| I | A secret-shaped value is stored group-readable or read back silently. | `test: tests/secrets-on-disk.test.js` |
| D | Appends grow the brain with no ceiling. | `test: tests/brain-quota.test.js` |
| E | A caller without canWrite writes through a door that skips the gate. | `test: tests/audit-round61-braingate.test.js` |

### traveler

Surface: `lib/traveler.js` - packet signing, addressing, policy and landing.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A forger signs a packet as a peer that did not send it. | `test: tests/traveler-signatures.test.js` |
| T | A packet is altered or re-addressed in flight and still lands. | `test: tests/traveler-transport-address.test.js` |
| R | A landing row claims a packet it did not carry, or hides one it did. | `test: tests/audit-round71-travelerlanding.test.js` |
| I | A packet exposes state slots to a recipient its policy excludes. | `test: tests/traveler-policy.test.js` |
| D | A packet's state slots are unbounded, so one packet exhausts the node. | `test: tests/door-size-caps.test.js` |
| E | A traveler lands with ring authority it was never granted. | `test: tests/traveler-mesh.test.js` |

### mesh-peer

Surface: `lib/crew-bus.js` - peer messages between installs.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A compromised peer forges a message under the one shared key. | `gap: #531 - crew-bus authenticates with one shared HMAC key; any compromised node can forge any peer.` |
| T | An envelope is re-serialized and still verifies. | `test: tests/messaging-envelope.test.js` |
| R | A peer denies a message and nothing proves which node sent it. | `gap: #537 - mesh status cannot say whether a peer is stale, revoked or lying.` |
| I | A team-scoped payload reaches a member of another team. | `gap: #535 - team-scoped payloads do not cross installs; a member receives only unscoped broadcasts.` |
| D | A peer floods the bus or the relay queue with no bound. | `gap: #605 - the relay and sidecar edge queues without bound.` |
| E | A revoked node keeps its seat and keeps admitting peers. | `gap: #532 - per-node key rotation and revocation do not propagate.` |

### crypto

Surface: `lib/encrypt.js` - AES-256-GCM, HMAC tokens and the KDF.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A token signed with an empty or missing secret is accepted. | `test: tests/audit-round4.test.js` |
| T | A tampered ciphertext still decrypts or returns plaintext. | `test: tests/encrypt.test.js` |
| R | A signature cannot be tied to the key that produced it. | `test: tests/crypto-keys.test.js` |
| I | One secret serves two purposes, so a leak in one lane opens the other. | `test: tests/key-separation-boot.test.js` |
| D | A pinned salt mints nonces under one key past the safe bound. | `gap: #699 - a deterministic GCM counter nonce needs a durable single-writer sequence first.` |
| E | A key derived for one purpose decrypts another purpose's data. | `test: tests/encrypt-kdf.test.js` |

### horcrux

Surface: `lib/transform.js` - the horcrux archive and restore path.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A restore reads a payload from an attacker-chosen path. | `test: tests/audit-round57-horcruxpath.test.js` |
| T | A tampered archive or shard restores with no digest check. | `test: tests/audit-round41-restoreverdict.test.js` |
| R | A restore replaces a live brain with no record of what landed. | `gap: #716 - horcrux create overwrites a live brain in a tree that has no brain.` |
| I | A restore copies content outside the tree the caller named. | `test: tests/audit-round57-horcruxpath.test.js` |
| D | A corrupt or partial archive blocks every later restore. | `test: tests/audit-round42-restoreconsumers.test.js` |
| E | A restored payload carries state that runs with the loader's authority. | `test: tests/audit-round63-transformgate.test.js` |

### search-context

Surface: `lib/search.js` - retrieval and the context assembled from it.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A document claims a trusted provenance in its text and is graded trusted. | `test: tests/search-answer-truth.test.js` |
| T | The index is edited and the hit is served as unchanged truth. | `test: tests/audit-round39-searchtruth.test.js` |
| R | A hit does not name the file or source that produced it. | `test: tests/search.test.js` |
| I | A hit from another brain or another stack leaks into the answer. | `test: tests/audit-round56-stacksearch.test.js` |
| D | A missing corpus answers as "no results" instead of a typed refusal. | `test: tests/search-empty-corpus.test.js` |
| E | A retrieved snippet is treated as instruction or authority. | `gap: #582 - memory poisoning: retrieved text is not yet pinned as evidence rather than instruction.` |

### agent-exec

Surface: `lib/connectors/node.js` and `lib/shell.js` - sandboxed code and shell
execution.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | Eval'd code reaches a host object and the real process. | `test: tests/audit-round4.test.js` |
| T | A validator accepts a command it then runs altered or untrimmed. | `test: tests/shell.test.js` |
| R | An exec call leaves no audit row naming the caller and the command. | `gap: #588 - the code-execution sandbox has no resource ceiling or audit trail.` |
| I | Sandboxed code reads a host file or env it was never given. | `test: tests/audit-round4.test.js` |
| D | A computation or child runs with no time or memory bound. | `gap: #588 - the same issue's resource-ceiling half is unbuilt.` |
| E | compute_eval runs with no sudo grant. | `test: tests/compute.test.js` |

### ci-workflows

Surface: `.github/workflows` - the CI and release lanes.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A workflow uses an action by a moving tag, so the code can change under it. | `test: tests/action-pin-audit.test.js` |
| T | PR or dispatch text reaches a `run:` block. | `test: tests/ci-workflow-posture.test.js` |
| R | A release artefact cannot be traced to the commit and job that built it. | `gap: #539 - releases are unsigned and carry no provenance.` |
| I | A workflow exposes a stored secret to a fork or to the log. | `test: tests/ci-workflow-posture.test.js` |
| D | An update lane stalls because dependabot targets a base the mirror cannot accept. | `gap: #715 - dependabot targets staging, which the ff-mirror cannot accept.` |
| E | A job runs with a token scope wider than its step needs. | `test: tests/ci-workflow-posture.test.js` |

### escrow-authority

Surface: `lib/escrow.js` - budgets, holds, approvals and the authority verbs.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | An agent spends from another identity's budget. | `test: tests/escrow.test.js` |
| T | A hand-edited budget row stops enforcing its own cap. | `test: tests/audit-round47-escrowcorrupt.test.js` |
| R | A spend is recorded in escrow but never reconciled to provider usage. | `gap: #634 - metering is unverified; escrow debits are not reconciled against provider usage.` |
| I | One identity reads another identity's spend or limit. | `gap: #587 - agent-to-agent isolation: one agent must not read another's private state.` |
| D | A default budget of zero reads as unlimited. | `test: tests/escrow-zero-budget.test.js` |
| E | A guest grants itself sudo or habitat scope through an authority verb. | `test: tests/audit-round4.test.js` |

### islands

Surface: `lib/islands.js` - brain-supplied modules and their triggers.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A brain-supplied island claims a built-in id or a policy it was not given. | `test: tests/island-boundaries.test.js` |
| T | A corrupt manifest falls back to defaults silently and is then overwritten. | `test: tests/islands-truth.test.js` |
| R | An enable or disable is not recorded with the principal that did it. | `gap: #625 - island definitions are brain data that can change runtime behaviour; pin the source taxonomy.` |
| I | Island loading reads outside the brain's manifest or scope. | `test: tests/audit-round36-islandsscope.test.js` |
| D | A manifest with unbounded triggers is walked on every boot. | `gap: #625 - the same taxonomy gap: no declared bound on what an island may add.` |
| E | An island's load path runs with the host's capability without a gate. | `test: tests/audit-round27-islandgate.test.js` |

### secrets-config

Surface: `lib/config.js` - env and config keys, the token secret and the
purpose-key audit.

| STRIDE | Abuse case | Evidence |
|---|---|---|
| S | A token secret is generated or accepted without verification. | `test: tests/init-token-secret.test.js` |
| T | `vant.config.js` is loaded as code and escapes its vm. | `test: tests/audit-round4.test.js` |
| R | A key rotation leaves no record of the algorithm or version it replaced. | `gap: #595 - records do not carry an algorithm id, so migration is a big bang.` |
| I | A secret on disk is world-readable or printed in clear. | `test: tests/secrets-on-disk.test.js` |
| D | A junk ceiling value silently becomes zero or unlimited. | `test: tests/brain-quota.test.js` |
| E | A low-privilege purpose key unlocks a higher purpose's data. | `test: tests/key-separation-boot.test.js` |

## Accepted gaps

An accepted gap is a decision with an owner. It is not a blank cell and it is
not a promise that nothing happens: the issue says what is built and what is
missing. Read the list as the catalog's honest edge, and read
[Known Gaps](/vant/security/known-gaps) for the same posture in prose.

## Related

- [Security](/vant/security/) - the layer map this catalog measures
- [Known Gaps](/vant/security/known-gaps) - what Vant does not protect against
- [Secure Defaults](/vant/security/defaults) - each default and its code path
