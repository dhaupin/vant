---
version: 0.8.6
permalink: /security/
layout: default
title: Security
nav_order: 66
description: The Vant security chain - VAF input validation, sandbox capabilities, escrow budgets, encryption, and safe operation guides.
---

# Security

> Four layers run on every operation: validate the input, gate the
> capability, track the budget, encrypt the wire.

| Page | Job |
|------|-----|
| [VAF](/vant/security/vaf) | Input validation firewall (types, lengths, traversal, shell chars) |
| [Tool Payloads](/vant/security/tool-payloads) | A tool call is an untrusted document: size, duplicate keys, depth and undeclared arguments are refused before a handler reads them |
| [Model Output Law](/vant/security/model-output-law) | A model's text is untrusted input: it never chooses a path, a command or a module name without a gate, and a scan names every raw sink |
| [Streams and Upgrades](/vant/security/streams) | A protocol upgrade authenticates with the route's own rule before any socket opens, and carries message, byte, duration and idle caps |
| [Sandbox](/vant/security/sandbox) | Capability gating: what an agent process may do |
| [Prompt Templates](/vant/security/prompt-templates) | A system prompt is policy: every shipped template is hashed, and a brain copy may not replace one silently |
| [Escrow](/vant/security/escrow) | Operation budgets and spend tracking |
| [Encryption](/vant/security/encryption) | AES-256-GCM, HMAC tokens, RSA primitives |
| [Environment & Limits](/vant/security/environment) | Env vars, quotas, and hard ceilings |
| [Airgap Propagation](/vant/security/airgap-propagation) | Moving brains across air gaps via images |
| [Best Practices](/vant/security/best-practices) | Safe setup guide for agent workflows |
| [Privacy](/vant/security/privacy) | What Vant stores, sends, and never sends |
| [Ethics](/vant/security/ethics) | How Vant influences, and what it refuses to do |
| [Abuse-Case Catalog](/vant/security/abuse-cases) | Every surface against all six STRIDE letters, each cell a test that exists or an accepted gap with an issue |
| [Known Gaps](/vant/security/known-gaps) | What Vant does NOT protect against, and what would close each gap |
| [Advisories](/vant/security/advisories) | How a report becomes an advisory, the severity ladder and the changelog row |
| [Red-Team Charter](/vant/security/red-team-charter) | Who may test which install, the rules of engagement, the disclosure window, and the path from report to pin |
| [Red-team log](/vant/security/red-team-log) | The last two rounds, every finding with its fix commit and its pin |
| [Hall of Fame](/vant/security/hall-of-fame) | Opt-in credit for external reports, with the receipt every credit carries |
| [Secure Defaults](/vant/security/defaults) | Every security default, its value, its code path and how to change it |
| [Data Flow](/vant/security/data-flow) | Every outbound call site, its destination, its data class and its opt-out |
| [Trust Boundaries](/vant/security/boundaries) | The boxes, the lines between them, and the named control on every crossing |
| [Threat Model](/vant/security/threat-model) | The assets, the adversary classes, the assumptions and the non-goals - and the surface map from enforcement point to residual risk |
| [Injection Corpus](/vant/security/injection-corpus) | A versioned payload set scored against the real context and terminal surfaces; a regression fails the score |
| [Right to Erasure](/vant/security/erasure) | Erasing personal data without destroying the audit chain |
| [Workflow Injection](/vant/security/workflow-injection) | Why PR text never reaches a `run:` block, and the safe pattern |
| [Workflow Permissions](/vant/security/workflow-permissions) | Every workflow names its token scope; only the release lane writes |
| [Trust page](/vant/security/trust) | Every claim with the mechanism, the test, the gate and the record that proves it |
| [Adversarial rounds](/vant/security/rounds) | The quarterly round, its schedule, and the receipt template |

## The terminal is a trust boundary

The CLI prints text written by agents, guests and remote peers: message bodies, brain notes, forum titles, canvas renders, search snippets. Terminals interpret control sequences, so those bytes are executable in the operator's session.

| sequence | what it does |
|---|---|
| `ESC [ 2 K` / `\r` | erase the line above, then overwrite it - a forged verdict under real output |
| `ESC ] 52 ; ...` | write the operator's clipboard (OSC 52) |
| `ESC ] 0 ; ...` | retitle the window or tab |
| `ESC [ 8 ; ...` | render a clickable hyperlink (OSC 8) |

`lib/term.js` strips these at every print site that shows untrusted text (`msg read`, `forum list`, `search`, `onboard read`, `brain list`, `rerank --verbose`, `canvas`). It sanitises the **value**, never the output stream, because Vant's own colour comes from `lib/theme` and stripping the pipe would strip that too.

`--raw` is the explicit opt-out, and it warns once on stderr - never on stdout, where a `--json` payload has to stay parseable. An unterminated escape sequence consumes the rest of the string rather than being emitted: fail closed.

## The chain in one example

```bash
export GITHUB_TOKEN=<value>      # the durable route for a secret; the value never prints to stdout
vant sandbox status              # check what this process may do
vant sudo status                 # check elevation state
```

(`vant secret set` cannot persist a value: the secret store is per-process memory, so it refuses with rc 1 and names the env key for the type. Durable routes are the environment and `vant config set` for token-shaped keys.)

Write paths validate input (VAF), check capabilities (sandbox), and honor budgets (escrow) before touching disk. The same chain guards the MCP surface and the headless server.

## Where to start

Hardening a self-hosted or multi-agent deployment: [Best Practices](/vant/security/best-practices) first, then [Environment & Limits](/vant/security/environment) for the env vars that tune each layer. Understanding a specific refusal or block: find the layer above and read its page. Issuing scoped door credentials to a second dashboard, an operator's browser, or a working peer agent: [Multi-Guest Auth](/vant/security/multi-guest-auth) (H1 of #185).

## Related

- [Configuration](/vant/reference/config) - Config keys including MCP auth
- [CLI Reference](/vant/reference/cli) - `secret`, `sandbox`, `sudo`, `encrypt`, `guest`
