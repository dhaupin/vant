# Security Policy

Vant is security-first software: fail-closed gates, HMAC-signed wire traffic, capability sandboxes, and adversarial live-fire passes are part of how it is built — and logged in the public build record. When you find a hole, you've found something we genuinely want.

This page states what is supported, how to report a problem, what the project commits to, and where each trust boundary is enforced. It is a working contract, not marketing.

## Supported versions

Security fixes land on the active development branch and ship in the next release. Vant moves fast; the best mitigation is staying current.

| Version | Status | Notes |
|---------|--------|-------|
| `0.8.x` | **Supported** | Current line. Fixes ship in the next `0.8.x` release. |
| `< 0.8` | Unsupported | Upgrade. Pre-0.8 trees predate the multi-brain layout and several security walls. |
| Node.js `>= 20.19 < 27` | Supported | Declared in `engines.node`. The floor is real: `zlib.crc32` needs 20.15 and ESM pack detection needs 20.19. Node 22 is the supported line; 26 is the tested ceiling. 20.19 is below the supported LTS and gets a warning, not a refusal. See `docs/getting-started/install.md` for the policy. |
| Linux | Tested platform | CI runs Linux. Other POSIX systems are expected to work but are not part of the tested matrix. |

## Cryptography

The algorithms, key sizes and parameters this project ships are inventoried in
[Cryptography and export control](https://docs.creadev.org/vant/security/crypto-export).
The page cites the code for every value, names the limits it measured, and states
the export-control posture in plain words. It is a factual inventory, not legal
advice.

## Defaults

The security-relevant defaults this project ships are inventoried in
[Secure defaults](https://docs.creadev.org/vant/security/defaults). Every row
names the value, the code path that produces it and the exact way to change it,
and a test fails when a documented value stops matching the code.

## Reporting a vulnerability

**Do not open a public issue for anything exploitable.**

Use [GitHub's private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new). It is private to maintainers, keeps a paper trail, and lets us credit you on the fix.

Please include:

- **What you found** and the impact you assess — worst case, honestly stated.
- **A reproduction** — a probe script, request sequence, or failing test. A reproduction that runs beats a paragraph.
- **The surface** — lib module, CLI verb, MCP tool, crew-bus transport, HTTP door, or a docs claim that does not match behavior. A documented endpoint that behaves differently than documented is a security bug here, by policy.
- **The posture you tested** — sandbox configured or not, guest or operator identity, loopback or network-exposed. Several defenses are deliberately conditional (see [Known, documented postures](#known-documented-postures)), so the posture decides whether a finding is a bypass or the documented default.

For mesh findings (crew-bus envelopes, genesis, sync legs), say whether the break is in **scope isolation**, **wire authenticity**, or the **merge-only invariants** — those are the trust boundaries that matter there.

Do not paste live credentials, tokens, or personal data into a report. Redact; a maintainer will ask for the minimum needed to reproduce.

## Response targets

These are targets for a small maintainer team, not a commercial SLA:

| Severity | Acknowledgement | Triage decision | Fix target |
|----------|-----------------|-----------------|------------|
| Critical (remote code execution, auth bypass, secret disclosure) | 3 business days | 7 days | 30 days |
| High (privilege escalation, sandbox escape, SSRF to internal targets) | 3 business days | 10 days | 60 days |
| Medium (low-cost denial of service, disclosure of non-secret state) | 5 business days | 15 days | 90 days |
| Low (hardening, defense-in-depth, documentation mismatch) | 10 business days | Best effort | Next minor |

The fix targets are checked by `scripts/cve-clock.js` against the advisory ledger in `labs/security-advisories.json` (it parses this table, so a loosened number loosens nothing silently). It exits 2, not 0, when there is no ledger to grade. The weekly `sla-report` job runs it on the schedule (`0 0 * * 0`), not on pull requests, so an overdue advisory fails that job; [Security Advisories](https://docs.creadev.org/vant/security/advisories) states the verdicts and the two clocks.

Every fix follows the project's law: **a reproduction first, the fix second, a pinned test third.** The pin must fail without the fix; a security change that cannot demonstrate that is not finished.

## Scope

**In scope** — everything in this repository:

- The security chain on every MCP door call (sandbox capabilities, input validation, rate limiting, escrow approval).
- Filesystem and storage boundaries: path traversal, symlink escape, prototype pollution.
- Shell execution, compute connectors, and any path that turns data into code.
- Outbound network policy, including SSRF protections and cloud-metadata refusal.
- Guest identities, token signing and verification, and every authority verb (`sudo_*`, `vant_habitat_*`, crew spawn).
- Webhook and relay intake: HMAC verification, replay handling, secret exposure, CORS.
- Mesh and federation: envelope authenticity, replay windows, cross-node scope isolation, merge invariants.
- The documentation's claims, when behavior does not match them.

**Out of scope** — by design or by definition:

- Social engineering of maintainers or users.
- Volumetric denial of service against self-hosted instances.
- Findings that require physical access to the host.
- Vulnerabilities in third-party dependencies with no Vant-specific exploitation path (report those upstream; tell us if Vant's usage makes them worse).
- Misconfiguration that contradicts the hardening guidance, unless the guidance is wrong or the default is unsafe.

## Trust model and enforcement points

Vant treats the operator as the root of trust and everything below as constrained: agents, guests, peers, and inbound wire traffic. Each boundary has one enforcement point; a bypass is a bug in that module, not a policy debate.

Two published artefacts carry this table: the [threat model](https://docs.creadev.org/vant/security/threat-model) (assets, STRIDE per surface, residual risk, open findings) and the [trust boundaries](https://docs.creadev.org/vant/security/boundaries) (each crossing with its control and the line that enforces it).

| Boundary | What is enforced | Where |
|----------|------------------|-------|
| Every MCP tool call | Sandbox capability → VAF validation → QoS rate limit → escrow approval, in that order, fail-closed | `lib/mcp.js` (`_executeTool`), `lib/pipeline.js` |
| Capabilities | Read / write / network / exec grants, sudo task scopes, durable grants; unknown operations classify as **write** | `lib/sandbox.js`, `lib/sudo.js`, `lib/persistent-grants.js` |
| Input | Types, lengths, path traversal, shell metacharacters, template injection | `lib/vaf.js` |
| Filesystem and storage | Path confinement, symlink-escape refusal, `__proto__` write refusal, per-brain scoping | `lib/storage/`, `lib/brain.js` |
| Shell | Command whitelist plus capability gate; the validated command is the one that runs | `lib/shell.js` |
| Outbound network | SSRF wall: loopback, RFC1918, link-local, and cloud-metadata targets refused, with a DNS-rebinding re-check | `lib/network.js` |
| Guest identities | Guest-issued reads and execs refused; authority verbs are admin-only and refused before the handler runs | `lib/guests.js`, `lib/mcp.js` |
| Webhooks | HMAC verified **before** replay check; `/info` exposes non-secret metadata only; browser CORS is opt-in | `lib/webhooks.js` |
| Relay | HTTPS-only by default; intranet origins are explicit opt-in; cloud metadata refused in every posture | `lib/webhooks.js` (HMAC route `POST /relay`), `lib/api.js`; edge: `web/kit/contracts/relay-contract.js` and the web function apps |
| Crew bus and mesh | HMAC envelopes, bounded replay window, scoped visibility on cross-node merges | `lib/crew-bus.js`, `lib/consensus.js`, `lib/agora-sync.js` |
| Crypto | AES-256-GCM, HMAC, token signing; a missing or empty key is a typed refusal, never a silent pass | `lib/encrypt.js` |

## Known, documented postures

These are deliberate, documented defaults. Reporting them as vulnerabilities is noise; reporting a **bypass of them** is exactly what we want.

- **An unconfigured sandbox allows operations, with an advisory.** Standalone library use has no boot to configure capabilities, so `lib/gate.js` warns and proceeds. Boot always configures an explicit posture; a *configured* deny that can be bypassed is in scope.
- **`lib/sync.js` network gating is enforced only for a host-configured sandbox.** Round 67 made the gate real: a durable `network` grant, a sudo task scope or a static capability answers `canNetwork === true`, and a sandbox the HOST configured without that capability refuses with `NETWORK_DENIED`. The remaining limit is honest: vant's own boot floor (read/write/execute, no network scope) still allows sync, because reading it as an operator deny would stop every stock install. The system-task grant path named in the original note does not exist yet, so this gate is enforced but not the only door.
- **Loopback binds are the default.** `VANT_WEBHOOK_BIND` and `VANT_MCP_BIND` widen deliberately; a network-exposed deployment without TLS and auth is a configuration error, and the docs say so.
- **`/info` on a webhook route answers metadata, never the HMAC secret.** Reading a secret from any other route is in scope.
- **Guest roles may write; they may not hold authority.** `human` guests can mutate ordinary state, but `sudo_*`, `vant_habitat_*`, and crew-spawn verbs are admin-only.

## Operator hardening checklist

For any deployment that is more than a laptop:

1. Set `mcp.requireKey` (or `VANT_MCP_REQUIRE_KEY=true`) before exposing the MCP door.
2. Keep listeners on loopback and front them with a TLS reverse proxy; never widen a bind without TLS and auth.
3. Configure sandbox capabilities explicitly; do not rely on the standalone default.
4. Set an escrow `defaultBudget` (and `maxHolds`) that matches the bill you are willing to accept. A zero budget is a freeze, not "unset".
5. Arm the relay posture deliberately: `relay.enabled`, then `vant relay gate` and `vant relay channel`; leave `relay.allowPrivateOrigins` off outside labs.
6. Treat `models/` as the crown jewels: it is plain markdown in your repository, so repository permissions are brain permissions.
7. Keep Node on a supported major and upgrade Vant within the supported line.

`DEPLOY.md` carries the full runbook; `docs/operations/` carries the per-lane playbooks, including the three disaster runbooks ([corrupted brain](../docs/operations/runbook-brain-corruption.md), [lost key](../docs/operations/runbook-key-loss.md), [mesh split](../docs/operations/runbook-mesh-split.md)).

## Security testing

The project proves security with tests, not adjectives:

- `npm run test:crashtest` — the crashtest pack matrix: adversarial scenarios run against real modules, every row expected to REFUSE.
- `npm run sweep` — the full suite, including the audit-round pins (`tests/audit-round*.test.js`).
- `npm run pilot:mesh` — real pods on one wire: presence, cross-node consensus, settlement, resilience.
- Every security fix ships with a discriminating pin: stash the fix, the pin must fail.

Contributions of new crashtest rows are welcome: a row that demonstrates a refusal becomes a regression test forever.

## Ongoing adversarial work

A report is one event; sustained adversarial work needs scope and a clock. The
[Red-Team Charter](https://docs.creadev.org/vant/security/red-team-charter)
states who may test which install (a shared mesh needs every operator's
permission, not just your own), the rules of engagement, the 90-day disclosure
window, and the path a finding takes from report to a discriminating pin. It
does not replace this policy: where the two differ, this page wins.

The fix half of the response clock is measured rather than remembered —
`node scripts/security-intake-clock.js` grades every open advisory against the
fix target for its severity and exits non-zero when one is past it.

## CI and release pipeline posture

The pipeline is a trust boundary in its own right: it holds the repository's write token, and on a release it holds the credentials that publish the artifact. `scripts/ci-workflow-posture.js` runs in the `ci` job and fails the build by rule name when a workflow widens one of these surfaces.

| Rule | What it enforces |
|------|------------------|
| `PRT-FORBIDDEN` | `pull_request_target` is refused. A workflow that truly needs it must annotate the safe pattern (`# ci-posture: allow-pull_request_target`), check out `github.event.pull_request.base.sha` in every checkout step, and never read the PR head. |
| `DISPATCH-NO-RUN-INPUT` / `DISPATCH-TYPED` | A `workflow_dispatch` input declares a `type:` and is never interpolated into a `run:` block (the safe route is `env:` then a quoted use). A free-form `string` input carries `# ci-posture: validate <name>` and a step that validates it. |
| `SECRET-INVENTORY` / `SECRET-RELEASE-ONLY` / `RELEASE-ENVIRONMENT` | Every `secrets.X` reference has a row in the table below, a publish secret is read by exactly one job of a release-class workflow, and that job declares `environment:`. |
| `DEP-BASE` / `DEP-SECURITY-GROUP` / `DEP-LIMIT` | Dependabot targets `axolotl` (the dev branch, AGENTS.md) for every ecosystem, groups security updates apart from feature updates, and keeps a bounded PR count. |

### Pipeline secret inventory

Each row is a job that can read a stored secret, and why it needs to. A job with no row reads no stored secret: the ordinary CI lanes install from the lockfile and need no credential.

<!-- ci-secrets -->
| workflow | job | secret | why it is needed |
|----------|-----|--------|------------------|
| docker.yml | build | DOCKERHUB_USERNAME | logs in to Docker Hub to push the image from a release ref |
| docker.yml | build | DOCKERHUB_TOKEN | the Docker Hub password for that same login |
<!-- /ci-secrets -->

The `github.token` context the release and staging-sync jobs use is each job's own automatic token, scoped by its workflow's `permissions:` block. It is not a stored secret and it is not readable by another repository.

**Environment approval is owner-side.** The Docker Hub credentials sit behind the `docker-release` environment: the `build` job declares it, and the protection rule is where the wait lives. Creating that environment with **required reviewers** is a repository setting (Settings → Environments → `docker-release`), not a file in this tree. The gate names the missing declaration and the doc records the requirement, but only the setting enforces the approval; until the reviewers are configured, the job starts as soon as the ref matches.

**The release credential is an OIDC token, not a stored one.** For lane-published cuts, `release.yml` publishes through npm trusted publishing: the `publish` job mints a short-lived token from its OIDC identity, and no `NPM_TOKEN` secret exists anywhere in the repository. Version 0.8.6 is the manual-first cut, hand-published once by the owner before its tag; the tag lane attests that served tarball and attaches provenance, SBOM and cosign bundle. That is narrower than a granular token - it is scoped to this repository, this workflow file and this job, it expires in minutes, and there is nothing to rotate or leak. If a fallback token is ever introduced, it must be a granular token scoped to `vant-os` alone, with 2FA on the account and a rotation date recorded here.

The publishing job also sits behind the `npm-release` environment, so a cut can wait for a named reviewer before it reaches the registry. As with `docker-release`, the wait lives in the environment's protection rule (Settings, Environments, `npm-release`, **required reviewers**), which is a repository setting and not a file here.

**A security update can merge itself when the wall is green.** `dependabot.yml` opens advisory-driven updates alone (the `security-updates` group), and `.github/workflows/dependabot-automerge.yml` enables auto-merge on one after a green `VANT CI` run. Five rules decide it, in `scripts/security-update-gate.js`: the author is Dependabot, the base is `axolotl`, the PR carries the `security` label (or an OPEN advisory state), it is not a draft and has no conflict, and the diff touches only a manifest and its lockfile. A "security bump" that edits `lib/`, a workflow or a test is refused by name and waits for a reviewer. GitHub performs the merge only after the required checks pass, so the lane cannot merge a red tree.

Owner-side, once: **Allow auto-merge** must be on (Settings, General), a required-check set must name the wall jobs, and this workflow file must exist on the **default** branch - `workflow_run` fires the default branch's copy, so the lane goes live when `axolotl` is promoted. Until then the gate reports `AUTO-MERGE-UNAVAILABLE` and leaves the PR for a maintainer; that is the documented manual step, not a silent no-op.

## Leak gate and remediation runbook

The brain is private by design (`models/private` is gitignored), so the repository has to prove it *stays* private. `scripts/scan-leaks.js` checks that, and it runs at two points — not when someone remembers:

| Point | Mode | What it grades |
|-------|------|----------------|
| `pre-commit` (`.githooks/pre-commit`) | `--fast`, staged content only | A staged private path, a secret-shaped string in the staged blob. No network, under 2 seconds, fail-closed. |
| CI (`leak scan` job) | full | The above on every tracked file, plus ignore coverage, world-readable secret files, and private paths still reachable in history. |

Install the hook once per clone:

```bash
git config core.hooksPath .githooks
```

Run either mode by hand:

```bash
node scripts/scan-leaks.js --fast    # what the next commit would carry
node scripts/scan-leaks.js --json    # full scan, machine output
```

**If a leak lands, the order is not negotiable: rotate, scrub, announce.**

1. **Rotate first.** A secret that reached a pushed commit is disclosed, even if the commit is force-pushed away within seconds. Revoke and reissue the credential, then update the environment that used it. Deleting the file is not remediation.
2. **Scrub second.** Remove the path from the current tree, then from history: `git filter-repo --path <path> --invert-paths`, and rotate any credential the history exposes. `history-private` in the full scan lists what is still fetchable.
3. **Announce third.** Record what leaked, where, for how long, and what was rotated — in the advisory or the changelog entry for the fix. Silence after a leak is a second failure.
4. **Pin it.** Add the pattern or path to `scripts/scan-leaks.js` and a case to `tests/scan-leaks.test.js` (or `tests/scan-leaks-precommit.test.js` for the hook). The scan that caught it once must catch it forever.

A private key found in a *fixture* is downgraded to `info` by the scanner; a real key block never is. If you believe a downgrade is wrong, that is a finding, not a false positive to ignore.

## When an incident happens

A leaked secret is one kind of incident. The general runbook is
[docs/operations/incident-response.md](../docs/operations/incident-response.md):
the severity ladder above, who decides, and the five phases - detect, contain,
eradicate, recover, review. Two rules in it decide the worst outcome:

1. **Copy the evidence before you repair it.** The damaged ledger is still
   readable, so the copy feels optional; it is the one step that makes the
   repair verifiable afterwards.
2. **Rotate before you scrub.** A credential that reached a pushed commit is
   disclosed, even if the commit is gone a minute later.

The review that ends the runbook is a dated nonconformity record, not a
paragraph. `vant validate --check` and `vant health` are read-only, and they are
the two commands to run before and after every change in your response.

## Safe harbor

We will not pursue legal action against researchers who act in good faith under this policy. In return: do not access, modify, or exfiltrate data you do not own; do not degrade service; do not run social engineering; and give us reasonable time to fix and coordinate disclosure. We will credit you unless you prefer anonymity.

## No warranty

Vant is MIT-licensed software provided without warranty. This policy describes the project's intentions and processes; it does not create a support obligation. See [LEGAL.md](../LEGAL.md) and [LICENSE](../LICENSE).
