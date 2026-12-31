---
version: 0.8.6
permalink: /security/
layout: default
title: Security
nav_order: 66
description: The Vant security chain, controls, evidence, and operating guides - input validation, capabilities, budgets, encryption, doors, and known limits.
---

# Security

> Four gates run on every operation: gate the capability, validate the input, bound the request rate, and track the budget. Wire protection is separate: TLS where configured, HMAC for signed traffic, and encryption for sealed envelopes.

## Get started

| Page | Job |
|------|-----|
| [Best Practices](/vant/security/best-practices) | Hardening checklist for a self-hosted or multi-agent install |
| [Environment & Limits](/vant/security/environment) | Platform requirements, ports, proxy behavior, and key environment variables |
| [Known Gaps](/vant/security/known-gaps) | What Vant does not protect against, and what would close each gap |
| [Threat Model](/vant/security/threat-model) | Assets, adversary classes, assumptions, non-goals, and the surface map |
| [Trust Boundaries](/vant/security/boundaries) | The boxes, the lines between them, and the control on every crossing |
| [Trust page](/vant/security/trust) | Every claim with the mechanism, test, gate, and record behind it |

## Core controls

| Page | Job |
|------|-----|
| [VAF](/vant/security/vaf) | Input validation firewall: types, lengths, traversal, shell and script patterns |
| [Tool Payloads](/vant/security/tool-payloads) | Tool calls are untrusted documents: size, duplicate keys, depth, and undeclared arguments are refused |
| [Model Output Law](/vant/security/model-output-law) | Model text is untrusted input and never chooses a path, command, or module without a gate |
| [Sandbox](/vant/security/sandbox) | Capability gating: what an agent process may do |
| [Escrow](/vant/security/escrow) | Operation budgets, holds, approvals, quotas, and workspace pools |
| [Multi-Guest Auth](/vant/security/multi-guest-auth) | Per-identity guest tokens, roles, budgets, operator seats, and pairing |
| [Streams and Upgrades](/vant/security/streams) | Upgrade authentication, stream caps, and why the live board uses SSE instead |
| [Edge Contract](/vant/security/edge-contract) | Relay edge and language sidecar inputs, bounds, credentials, and drop policy |
| [Prompt Templates](/vant/security/prompt-templates) | Shipped system prompts are hashed and brain copies cannot silently shadow them |
| [Token URLs](/vant/security/token-urls) | Credentials in URL query strings are refused before routing |
| [Taint](/vant/security/taint) | Content provenance, quarantine at rest, and the authority rule |
| [Delegation](/vant/security/delegation) | Delegated agents never hold more capability than their delegator |
| [Egress Filter](/vant/security/egress) | Model-provider redaction, header grammar, TLS policy, and proxy support |
| [Data Flow](/vant/security/data-flow) | Every outbound call site, its destination, data class, and opt-out |
| [Privacy](/vant/security/privacy) | What Vant stores locally and what can leave your machine |
| [Ethics](/vant/security/ethics) | How Vant influences, and what it refuses to do |
| [Airgap Propagation](/vant/security/airgap-propagation) | Moving a brain across an air gap with images or carrier lanes |

## Crypto and records

| Page | Job |
|------|-----|
| [Encryption](/vant/security/encryption) | AES-256-GCM, scrypt and legacy KDF reads, HMAC tokens, RSA, at-rest encryption |
| [Crypto Agility](/vant/security/crypto-agility) | How encrypted and signed records name their algorithm and refuse unknown ones |
| [Cryptography and export control](/vant/security/crypto-export) | Algorithm inventory, measured parameters, limits, and export posture |
| [Horcrux Shards](/vant/security/horcrux) | Split backups with content hashes, quorum, and typed reconstruction refusals |
| [Right to Erasure](/vant/security/erasure) | Deleting personal data while preserving the audit chain |
| [Verify a Release](/vant/security/verify) | Verify a tarball against provenance, SBOM, and cosign identity |
| [Data subject access](/vant/legal/subject-access) | Export or delete data about one person and verify the receipt offline |

## Evidence and assurance

| Page | Job |
|------|-----|
| [Abuse-Case Catalog](/vant/security/abuse-cases) | Every surface against all six STRIDE letters, with a test or an accepted gap |
| [Claims Bind to Tests](/vant/security/claims) | A documented test path and pin must resolve |
| [Clause Registry](/vant/security/clause-registry) | ISO 27001 and ISO 9001 mappings with named mechanisms, evidence, and gaps |
| [Secure Defaults](/vant/security/defaults) | Every security-relevant default, its code path, and how to change it |
| [Structural Scans](/vant/security/structural-scans) | Raw runtime imports, dispatch outside the pipeline, and swallowed refusals |
| [Fuzzing](/vant/security/fuzzing) | Seeded fuzz sweep over the parsers that accept outside input |
| [Injection Corpus](/vant/security/injection-corpus) | Versioned prompt-injection payloads scored against context and terminal surfaces |
| [Security Events](/vant/security/events) | One bounded event schema and projections for the audit ledger and SIEM lines |
| [Anomaly Signals](/vant/security/anomaly-signals) | Event-bus detector for grant escalation, write bursts, new egress hosts, and auth failures |
| [Evidence Bundles](/vant/security/evidence-bundles) | Hash manifests, audit-chain anchors, and strict verification |
| [Nonconformity Workflow](/vant/security/nonconformity) | The durable register and closure states for a failed control |
| [History Paths](/vant/security/history-paths) | Private paths that remain in git history and the ratchet that stops growth |
| [Clock Windows](/vant/security/clock) | Clock-guard decisions, future stamps, and the sites that still read wall time directly |

## Operations and process

| Page | Job |
|------|-----|
| [Advisories](/vant/security/advisories) | How a report becomes an advisory, the severity ladder, and the response clocks |
| [Red-Team Charter](/vant/security/red-team-charter) | Who may test which install, rules of engagement, and disclosure window |
| [Red-team log](/vant/security/red-team-log) | The last two rounds, with fix commits and pins |
| [Adversarial rounds](/vant/security/rounds) | Quarterly round schedule, receipt template, and open gaps |
| [Workflow Injection](/vant/security/workflow-injection) | Why PR text never reaches a `run:` block, and the safe pattern |
| [Workflow Permissions](/vant/security/workflow-permissions) | Every workflow declares its token scope; write scopes are named |
| [Dependency Admission](/vant/security/dependency-admission) | What a new dependency must prove, the ledger row template, and size budgets |
| [Traveler Policy Profiles](/vant/security/traveler-policy) | Frozen per-version bounds for traveler packets |

## The terminal is a trust boundary

The CLI prints text written by agents, guests, and remote peers: message bodies, brain notes, forum titles, canvas renders, and search snippets. Terminals interpret control sequences, so those bytes are executable in the operator's session.

| Sequence | What it can do |
|----------|----------------|
| `ESC [ 2 K` or `\r` | Erase the line above, then overwrite it with a forged verdict |
| `ESC ] 52 ; ...` | Write to the operator's clipboard (OSC 52) |
| `ESC ] 0 ; ...` | Retitle the window or tab |
| `ESC ] 8 ; ...` | Render a clickable hyperlink (OSC 8) |

`lib/term.js` strips these in the CLI paths that show untrusted text: `msg read`, `forum list`, `search`, `onboard read`, `canvas`, the content preview in `rerank --verbose`, and the `brain` import, imports, adopt, and merge output. It sanitizes the **value**, never the output stream, because Vant's own color comes from `lib/theme` and stripping the pipe would strip that too. MCP refusal text uses the same sanitizer.

`lib/term.js:82` checks for a raw-output flag in `process.argv`, but routed commands reject that flag and no environment variable disables the sanitizer. The sanitizer therefore always runs; to inspect the exact stored bytes, read the file directly. An unterminated escape sequence consumes the rest of the string rather than being emitted: fail closed.

## The chain in one example

```bash
export GITHUB_TOKEN=<value>      # durable secret route; the value never prints to stdout
vant sandbox status              # check what this process may do
vant sudo status                 # check elevation state
```

`vant secret set` cannot persist a value: the secret store is per-process memory, so it refuses with rc 1 and names the env key for the type. Durable routes are the environment and `vant config set` for token-shaped keys.

Write paths gate capabilities (sandbox and gate), validate input (VAF), pass the rate limiter (QoS), and honor budgets (escrow) before touching disk. The same chain guards the MCP surface and the headless server.

## Where to start

Hardening a self-hosted or multi-agent deployment: [Best Practices](/vant/security/best-practices) first, then [Environment & Limits](/vant/security/environment) for the limits and environment variables. Understanding a specific refusal or block: find the layer above and read its page. Issuing scoped door credentials to a second dashboard, an operator's browser, or a working peer agent: [Multi-Guest Auth](/vant/security/multi-guest-auth). Reviewing what is still open: [Known Gaps](/vant/security/known-gaps) and [Threat Model](/vant/security/threat-model).

## Related

- [Configuration](/vant/reference/config) - config keys including MCP auth
- [CLI Reference](/vant/reference/cli) - `secret`, `sandbox`, `sudo`, `encrypt`, `guest`
- [Operations](/vant/operations/) - runbooks, release, backups, and incident response
