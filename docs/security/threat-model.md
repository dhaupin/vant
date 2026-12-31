---
version: 0.8.6
permalink: /security/threat-model
layout: default
title: Threat Model
nav_order: 134
description: The assets, the adversary classes, the assumptions and the non-goals, plus the surface map that ties every enforcement point to its test and its residual risk.
---

# Threat Model

> A security review starts with two questions: what are you defending, and what
> did you decide not to defend? This page answers both, so a finding is scoped
> before it is argued.

Three artifacts answer three different questions. Read them in this order:

| Artifact | Question it answers | Graded by |
|---|---|---|
| This page | What do we protect, against whom, under which assumptions, and what is out of scope? | `tests/threat-model.test.js` |
| [Trust Boundaries](/vant/security/boundaries) | Where is each line, what crosses it, and which control checks it? | `tests/boundaries.test.js` |
| [Abuse-case catalog](/vant/security/abuse-cases) | For each surface, what is the actual attack under each STRIDE letter, and is there a test or an accepted gap? | `scripts/abuse-catalog.js` |

This page does not repeat those two tables. Where a surface already has a catalog section, the row below points at it; where it does not, the row says so and the analysis lives in [Surfaces the catalog does not cover](#surfaces-the-catalog-does-not-cover).

## Assets

| Asset | Where it lives | Why it matters | Worst outcome |
|---|---|---|---|
| Brain content | `models/private/<brain>/`, `models/state.json` | The user's context: work, decisions, personal notes | Disclosure, or silent alteration that changes a later decision |
| Brain and token keys | `VANT_TOKEN_SECRET`, the env file, the release identity | Every signature, receipt and encrypted envelope | Forged authority or unreadable data (the loss runbook) |
| Audit chain | `models/private/<brain>/.audit.json`, `.audit-head.json` | The evidence that a refusal, a spend or a change happened | A trail that cannot prove what it recorded |
| Provider spend | `lib/escrow.js` rows and the provider account | Real money and a rate limit shared with the operator | Silent overspend, or an agent locked out by its own loop |
| Operator terminal | The TTY the CLI prints to | The operator's trust in what the tool says | A forged verdict printed by agent text |
| Published artifacts | The tarball, SBOM, provenance, the image | What a consumer runs | A release that cannot be traced to a commit |
| CI and release credentials | Repository secrets, the `docker-release` environment | The ability to publish as this project | A supply-chain release nobody reviewed |

## Adversary classes

| Class | Capability | What it can reach | What stops it |
|---|---|---|---|
| Curious operator | Full local control, honest intent | Everything on the host | Nothing. The operator is the root of trust; this is a non-goal, stated below |
| Malicious dependency | Runs at install or at require time | The build, the process, the environment | Exact pins and a ledger (`scripts/audit-deps.js`), `--ignore-scripts` where measured, the harness control pack |
| Compromised peer | Holds one node's key and the shared mesh key | Crew-bus envelopes, synced state | Signed envelopes (`alg` + `kid`), HMAC as a second factor, revocation epochs, and scope isolation on merge. A peer with no pinned key is still accepted in `auto` mode |
| Hostile inbound payload | Can send bytes to any open door | REST, MCP, webhook intake, relay | Body caps, VAF, HMAC over the raw body, the guest policy |
| Rogue agent with sudo | Runs inside the process, holds a granted scope | Tools, brain writes, shell, compute | The capability gate, authority verbs refused to guests, escrow, the per-agent budget |
| Supply-chain attacker | Can change a dependency, an action or a release | The artifact consumers install | Action pins, the ledger, the reproduction digest, and provenance, SBOM, and cosign bundles on current releases; older cuts predate this lane |
| Insider with repository write | Can push, change a workflow, edit docs | CI, the release lane | Branch protection (vant#677), CODEOWNERS review, the posture gates, review |

## Assumptions

Each assumption is a place this model would break. The third column is what would notice first.

| # | Assumption | Would be noticed by |
|---|---|---|
| A1 | The operator host is trusted: an attacker with local root has already won. | Nothing. It is a non-goal, restated below. |
| A2 | `models/` is protected by the repository's own permissions, not by Vant. | `scripts/scan-leaks.js` in CI, and the `pre-commit` hook |
| A3 | Keys arrive through the environment or a config key, never a CLI argument. | `vant secret set` refuses to persist a value; the env inventory gate |
| A4 | The Node major is on the supported line, so the crypto and the `vm` behaviour are the tested ones. | `tests/version.test.js`, `tests/runner.js` stamping the major |
| A5 | A door on loopback is the default; a widened bind is a deliberate operator act. | `docs/security/defaults.md` and its pin |
| A6 | One process serves one install's brain stack; multi-tenant hosting is not a posture this code claims. | The RLS layer is opt-in; `vant habitat` states the boundary |

## Surface map

One row per surface. The enforcement point is the function that answers the question "may this cross?"; the test is the pin in `tests/` that grades it; the STRIDE letters are the ones that have a row in the catalog or below; the residual risk is what remains true after the control runs.

| Surface | Module | Enforcement point | Test | STRIDE | Catalog section | Residual risk |
|---|---|---|---|---|---|---|
| CLI | `bin/vant.js` | `bin/vant.js:80` (the command table) | `tests/cli-smoke.test.js` | S T E | none | The operator is the principal, so the CLI cannot be a second wall: a mistyped verb refuses rather than guesses, and every value still passes VAF and the capability gate. |
| MCP door | `lib/mcp.js` | `lib/mcp.js:7313` (`_executeTool`), then `lib/guests.js:842`, `lib/tool-payload.js:422` | `tests/guests.test.js` | S T R I D E | [mcp-door](/vant/security/abuse-cases#mcp-door) | The default surface is the core tier (vant#684), which includes four write-class tools; an extended or admin tool needs an explicit, audited opt-in. |
| REST door | `lib/server.js` | `lib/server.js:1104` (key check) | `tests/auth.test.js` | S T R I D E | [rest-door](/vant/security/abuse-cases#rest-door) | A route the operator never keyed is reachable on loopback; the bind is the exposure control. |
| Webhook intake | `lib/webhooks.js` | `lib/webhooks.js:639` (HMAC over the raw body) | `tests/webhook-hardening.test.js` | S T R I D E | [webhooks](/vant/security/abuse-cases#webhooks) | Route creation, rotation and filter widening ask `canWrite` (vant#685), so a configured sandbox without it refuses; an untouched stub stays allow-with-advisory, per the house gate posture. |
| Brain write | `lib/brain.js` | `lib/brain.js:4745` (`write`) | `tests/audit-round61-braingate.test.js`, `tests/brain-import-quarantine.test.js` | S T R I D E | [brain-write](/vant/security/abuse-cases#brain-write) | A foreign brain stages inert in `<name>-import` with a provenance manifest and needs a confirmed, audited adopt. A human can still adopt hostile content after reading the report. |
| Storage paths | `lib/storage/file.js`, `lib/agent-isolation.js` | `lib/storage/file.js:534` (`_assertAgentScope`), `lib/agent-isolation.js:266` (`checkPath`) | `tests/agent-isolation.test.js` | S T I E | none | Containment is checked per call; a symlink created between the check and the open is the classic race, and nothing pins that window. Agent isolation (below) applies to crew agents only. |
| Traveler | `lib/traveler.js` | `lib/traveler.js:411` (`contentAddress`) | `tests/traveler-transport-address.test.js`, `tests/traveler-route-binding.test.js` | S T R I D E | [traveler](/vant/security/abuse-cases#traveler) | A privileged hop approval is bound to one traveler and station and burned on use (`E_APPROVAL_SPENT`). A compromised operator approval key can still authorize a hop. |
| Mesh peer | `lib/crew-bus.js` | `lib/crew-bus.js:453` (`_verifyInbound`), `lib/crew-bus.js:595` (envelope HMAC) | `tests/messaging-envelope.test.js`, `tests/crew-bus-identity.test.js` | S T R I D E | [mesh-peer](/vant/security/abuse-cases#mesh-peer) | The default posture is `required` and refuses a peer with no pinned identity key. An explicit `VANT_CREW_SIGNATURES=auto` opt-in still accepts an unpinned peer with the shared HMAC secret and `vant doctor --security` warns on that posture. |
| Relay | `lib/api.js` | `lib/api.js:1962` (`relaySend`) | `tests/relay.test.js`, `tests/edge-contract.test.js` | S T I D E | none | The relay edge and sidecar queues are bounded per isolate, not globally. The channel key is the operator's to keep. |
| Model provider | `lib/network.js` | `lib/network.js:349` (SSRF wall) | `tests/audit-lib-net.test.js` | S T I D | none | Metering is not reconciled to provider usage, so an over-spend is visible only on the bill (vant#634). |
| Crypto | `lib/encrypt.js` | `lib/encrypt.js:458` (`verifyToken`) | `tests/encrypt.test.js`, `tests/crypto-agility.test.js` | S T R I D E | [crypto](/vant/security/abuse-cases#crypto) | Records name their cipher and signed records name `alg` and `kid`. Only one AEAD ships, and legacy records keep their read path inside the documented window. |
| Horcrux | `lib/transform.js` | `lib/transform.js:2786` (`restore`) | `tests/audit-round57-horcruxpath.test.js`, `tests/horcrux-census.test.js`, `tests/horcrux-create-guard.test.js` | S T R I D E | [horcrux](/vant/security/abuse-cases#horcrux) | Shards carry content hashes and a quorum, and create refuses an existing target unless forced. A restore still depends on the archive digest checks. |
| Search context | `lib/search.js` | `lib/search.js:673` (`queryBrain`) | `tests/audit-round54-querybrain.test.js`, `tests/search-trust.test.js` | S T R I D E | [search-context](/vant/security/abuse-cases#search-context) | Retrieval grades hits from recorded provenance and labels unknown content as quoted evidence. A model can still obey a quoted payload; the gate blocks authority, not persuasion. |
| Agent exec | `lib/connectors/node.js` | `lib/connectors/node.js:133` (`_runBounded`), `lib/connectors/sandbox-worker.js:30` (worker entry) | `tests/audit-round4.test.js`, `tests/compute-sandbox-ceiling.test.js` | S T R I D E | [agent-exec](/vant/security/abuse-cases#agent-exec) | A thread is a resource boundary, not a jail: code that reaches native objects can still use the process's privilege. Memory and wall clock are bounded and every run leaves an audit row. |
| Escrow and authority | `lib/escrow.js` | `lib/pipeline.js:917` (escrow consult) | `tests/escrow.test.js` | S T R I D E | [escrow-authority](/vant/security/abuse-cases#escrow-authority) | Escrow budget reads remain caller-addressed. vant#587 landed per-brain storage isolation, not per-agent escrow views. |
| Islands | `lib/islands.js` | `lib/islands.js:335` (frozen tables) | `tests/island-source-allowlist.test.js` | S T R I D E | [islands](/vant/security/abuse-cases#islands) | The manifest is still a hand-editable file. The frozen source and runtime tables bound what an island may load, not what an approved definition declares. |
| Secrets and config | `lib/config.js` | `lib/config.js:1275` (`tokenSecret`) | `tests/init-token-secret.test.js` | S T R I D E | [secrets-config](/vant/security/abuse-cases#secrets-config) | A token secret generated per process makes every old receipt unverifiable; the loss runbook names the trade. |
| Web frontends | `web/dashboard/src/api.ts` | `web/dashboard/src/api.ts:131` (`token`) | `tests/check-web-headers.test.js` | S T I | none | Each frontend's `_headers` file is checked for CSP, framing, and referrer policy. Pages does not apply `_headers` to Functions responses, so those routes set their own headers, and a Pages setting can override the file. |
| Operator terminal | `lib/term.js` | `lib/term.js:49` (`sanitize`) | `tests/terminal-hygiene.test.js` | S T I | none | Sanitising the value protects printed output; a tool that writes to a file the operator later `cat`s is outside this control. |
| CI workflows | `.github/workflows` | `scripts/ci-workflow-posture.js:527` (`RULES`) | `tests/ci-workflow-posture.test.js`, `tests/branch-protection.test.js` | S T R I D E | [ci-workflows](/vant/security/abuse-cases#ci-workflows) | Branch protection is measured by `scripts/branch-protection.js`, but reading it needs an admin token, so it is an operator or scheduled check rather than part of the ordinary CI job. |

## Surfaces the catalog does not cover

Six surfaces below have a row above and no `###` section in the [abuse-case catalog](/vant/security/abuse-cases) yet: CLI, Storage paths, Relay, Model provider, Web frontends, and Operator terminal. The analysis lives here until it moves there; the catalog stays the canonical home because `scripts/abuse-catalog.js` keeps its cells honest. A cell names either a control or a finding id (`F1`-`F4`) defined under [Open findings](#open-findings).

Two further headings are limit notes, not catalog surfaces: **Agent isolation** explains the storage seam, and **Agent exec** explains the worker behind the catalogued `agent-exec` surface.

### CLI (`bin/vant.js`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | A script or an alias runs a different verb than the operator reads. | The command table refuses an unknown verb; there is no fuzzy match (`bin/vant.js:80`). |
| T | A path or a value from the shell is taken as trusted because it came from the CLI. | Every value still passes VAF and the capability gate (`lib/vaf.js:1200`, `lib/gate.js:227`). |
| R | A destructive verb leaves no record. | Audit rows carry the action and the caller; `vant validate --check` grades the chain. |
| I | A command prints a secret it read from config. | Secrets print as `<set>`; the env inventory gate names every variable a module reads. |
| D | A command reads a whole corpus into memory with no cap. | F1 |
| E | The CLI runs with the operator's full authority and no narrowing. | By design: the operator is the root of trust (non-goal N1). |

### Storage paths (`lib/storage/file.js`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | A caller reaches another brain's root under this brain's identity. | Per-brain roots plus containment. **Agent isolation** (vant#587): a caller that names another agent's brain is refused `E_AGENT_ISOLATED` and audited, unless an explicit, dated `agents.share` grant authorises it (`lib/agent-isolation.js`). The operator seat (no `VANT_AGENT_ID`) owns every brain. |
| T | A path suffix walks out of its root with `..` or an absolute path. | `checkPathTraversal` refuses before the open (`lib/vaf.js:604`). |
| R | A write lands with no trail. | The brain write path anchors every append (catalog: brain-write). |
| I | A read returns a file outside the requested category. | Containment is per call; agent isolation refuses another agent's private brain; the RLS layer narrows it further when configured. |
| D | A directory read walks an unbounded tree. | The listing takes a cap; a tree larger than the census is a known gap (F2). |
| E | A write creates a file with an elevated mode. | Writes go through `atomicWriteFile` with an explicit mode; `tests/atomic-writes.test.js` refuses a raw writer. |

### Agent isolation - the limit, stated

The rule is a storage-seam control, not a sandbox: a process that can set `VANT_AGENT_ID` to another principal, or that calls `fs` directly, is outside it. What it stops is the NAMED hole - a tool that reads `models/private/<other>/` through `lib/storage` - and it stops it with a typed refusal and an audit row. Three limits are deliberate and named here:

- The install's **active brain** is shared by every agent on that install (a crew boots on it). Isolation is between per-agent brains.
- The **operator seat** (no agent id) owns every brain. A crew member must carry `VANT_AGENT_ID` to be treated as a member.
- A share is a **grant, not a capability**: it is checked at read/write/delete time, audited on grant and revoke, and expires when it carries a TTL.

### Agent exec - why a worker is not a jail

The compute connector runs untrusted snippets in a worker thread with `resourceLimits` and a deadline, inside the same null-prototype `vm` context as round 4. Two things are bounded (memory, wall clock) and one thing is recorded (a `{codeHash, principal, durationMs, exit}` audit row, never the source). What is NOT bounded is privilege: the thread shares the process's filesystem and network identity, so `vm` remains defence in depth against honest mistakes and confused-deputy code, not a prison for a determined attacker. The worker also refuses an `execArgv` inherited from the parent, so a debugger or a test flag cannot ride in.

### Relay (`lib/api.js`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | A peer claims a channel it does not hold the key for. | The payload is AES-256-GCM; a wrong key fails the tag (`lib/api.js:1403`). |
| T | An envelope is altered in flight. | The GCM tag covers the ciphertext. |
| R | A relayed send is denied by the peer and looks delivered. | The response is recorded; a 5xx is not a delivery. |
| I | A relay send reaches an internal origin. | HTTPS-only by default, private origins are explicit opt-in, metadata is refused. |
| D | The edge queues without a bound. | Queue bounds at the relay edge (16 in flight, 64 waiting) and sidecar (1 running, 64 waiting); no global cross-isolate cap (`tests/edge-contract.test.js`). |
| E | A relayed envelope carries authority the peer never granted. | The peer verifies with its own key and applies its own policy. |

### Model provider (`lib/network.js`, `lib/escrow.js`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | A call reaches a look-alike host. | The domain allowlist and the SSRF wall (`lib/network.js:349`). |
| T | A prompt is changed between the budget check and the send. | Same process, same call; the escrow decision and the send are one dispatch. |
| R | A spend is not attributed to an identity. | Escrow rows carry the identity (`lib/pipeline.js:917`). |
| I | A prompt carries a secret to a provider. | `lib/egress-filter.js` redacts matched values by default on the way out; block mode refuses known credential shapes. |
| D | A provider outage becomes an unbounded retry storm. | The circuit breaker opens after the threshold. |
| E | A provider answer is treated as an instruction. | The [Model Output Law](/vant/security/model-output-law): model text is never a principal. |

### Web frontends (`web/`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | A browser tab calls a door with a token it was not given. | A Bearer token from a pasted guest token or a server-bound session, never baked into the bundle (`web/dashboard/src/api.ts:162`). |
| T | A frontend build ships a secret into the bundle. | The one-way boundary plus the Pages-setting rule; a leak scan reads the tree. |
| R | A frontend action cannot be traced to a person. | The door records the request; the token identifies the guest, not the human. |
| I | A dashboard shows another habitat's data. | The door's own habitat scoping, not the page. |
| D | A page keeps polling a door that refused it. | The client stops on a refusal code; a polling loop is still the page's choice (F3). |
| E | A CORS wildcard lets any origin read a door. | CORS is opt-in per origin (`VANT_WEBHOOK_CORS_ORIGINS`, `VANT_SERVER_CORS_ORIGINS`, `VANT_MCP_CORS_ORIGINS`); a wildcard is refused by review and tests. |

### Operator terminal (`lib/term.js`)

| STRIDE | Threat | Answer |
|---|---|---|
| S | Agent text prints a forged verdict line. | Control sequences are stripped at the print site (`lib/term.js:49`). |
| T | A printed value is altered by a bare carriage return. | C0, C1, CSI, OSC, DCS, PM and APC are removed; no CLI flag or environment variable disables stripping (read the stored file directly for exact bytes). |
| R | A sanitised print is not recorded. | The audit row carries the event, not the sanitised text. |
| I | A note from another brain is printed as this brain's. | The print site names the source it read. |
| D | A very long value floods the terminal. | The value is capped by the caller; a stream cap is not in this control (F4). |
| E | A terminal escape raises the operator's session. | The escapes that matter (clipboard, title, hyperlink, line erase) are stripped, never executed. |

## Non-goals

These are decisions, not omissions. Each names what would change it.

| # | Non-goal | Why | What would change it |
|---|---|---|---|
| N1 | A malicious operator | The operator holds the host; no in-process control survives that | Nothing inside this process. A managed deploy with a separate principal would make it a goal. |
| N2 | Volumetric denial of service | A self-hosted single node cannot absorb it | A hosted offering with an edge |
| N3 | Physical access to the host | Disk access defeats file modes | Disk encryption plus an attestation story (vant#591) |
| N4 | Social engineering | Outside the software | Nothing in this tree |
| N5 | A dependency zero-day with no Vant-specific path | Reported upstream | A Vant usage that makes it worse, which is in scope |
| N6 | Multi-tenant isolation inside one process | One install serves one brain stack (A6) | A hosted posture with a per-tenant process |
| N7 | Timing and side-channel resistance | Node and the OS own that layer | A stated threat from a reviewer, with a measured probe |

## Open findings

Threats on the surfaces above with no control today and no issue tracking them. Each has a stable id so a row can cite it; file it before you fix it.

| Id | Finding | Proposed fix |
|---|---|---|
| F1 | A CLI verb that reads a corpus has no byte cap of its own; it relies on the caller passing a limit. | Name the cap per verb in `bin/`, and pin the largest read. |
| F2 | A recursive directory listing in the storage layer has no depth or entry cap. | Cap entries and depth, and refuse with a typed code when the cap is hit. |
| F3 | A web frontend that polls a door has no client-side backoff pinned; a refusal code stops it only if the code is handled. | Handle a refusal code in the shared client and pin it. |
| F4 | The terminal sanitiser caps nothing: a single very long value is printed whole. | Cap the printed length at the sanitiser, with a named truncation marker. |

## Related

- [Trust Boundaries](/vant/security/boundaries) - the picture and the control per crossing
- [Abuse-case catalog](/vant/security/abuse-cases) - the surface x STRIDE cells
- [Known Gaps](/vant/security/known-gaps) - the same posture in prose
- [Secure Defaults](/vant/security/defaults) - each default and its code path
- [Model Output Law](/vant/security/model-output-law) - the law this model leans on
- [Red-Team Charter](/vant/security/red-team-charter) - who may test which install

## Keeping this page true

`tests/threat-model.test.js` grades this page against the tree:

- every surface in the catalog's registry appears here, with its module;
- every surface in the boundary table appears here;
- every `file:line` cited resolves, and every cited `file:line` names a real line;
- every row has an enforcement point, at least one STRIDE letter and a non-empty residual risk;
- every row names a test in `tests/` that exists on disk, so an enforcement point cannot lose its proof;
- every threat row on the uncatalogued surfaces names a control or a finding id, and every finding id is defined;
- every adversary class appears in at least one row;
- the page is linked from the security index, and the boundaries page links here.

Earlier line citations such as `lib/mcp.js:6883` refer to the function `_executeTool` before later code shifts; the current line is `lib/mcp.js:7313`.

A row that loses its residual risk, or a citation that moves past the end of its file, fails the suite. A new surface is added to the registry in `scripts/abuse-catalog.js` first; the pin then refuses this page until it names the same surface.
