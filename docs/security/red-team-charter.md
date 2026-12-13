---
version: 0.8.6
permalink: /security/red-team-charter
layout: default
title: Red-Team Charter
description: The contract for ongoing adversarial work against Vant - who may test which install, what a researcher must not do, the disclosure window, and what happens to a finding after it is reported.
nav_order: 131
---

# Red-Team Charter

> [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md)
> covers one report. This page covers the work around it: sustained adversarial
> testing, who is allowed to do it against what, and the path a finding takes
> from report to pin.

## Why this page exists

A policy that only describes a single report leaves two questions open: may I keep testing after the first finding, and may I test an install that is not mine? Without an answer, adversarial work is ad hoc, a shared mesh is a grey area, and a researcher cannot tell whether their next probe is welcome or a breach. This charter converts goodwill into a repeatable program.

It does not replace the security policy. Scope, the trust model, the enforcement points and safe harbor live in [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md). Where the two differ, the policy wins.

## Who may test what

| Install | Who may test it |
|---------|-----------------|
| Your own local install | Anyone, freely, including denial of service against your own process |
| A self-hosted instance you operate | Its operator, under the rules below |
| An install you were given written permission to test | You, within the permission you were given |
| A shared mesh, relay or federation peer | Only with the permission of **every** operator on it - your node's permission does not extend to its peers |
| Vant's CI, release pipeline or published packages | The maintainers, plus anyone testing a fork they control |

The mesh row is the one that matters. A crew-bus peer receives your envelopes and stores its own state; a cross-node finding is a finding about *their* install as much as yours.

## Rules of engagement

1. **Prove the finding, do not exploit it.** Take the minimum that demonstrates the issue - one record, one file listing, one forged envelope. Do not persist, do not move laterally, do not read past the proof.
2. **Never modify another operator's brain.** `models/` is the crown jewels; writing to a peer's brain to demonstrate a write primitive is out of bounds even when the primitive is real. A refusal that proves the write path is enough.
3. **No denial of service against shared infrastructure.** Floods, resource exhaustion and volume fuzzing of a live public endpoint are out of scope. A local DoS against your own install is in scope, and worth reporting.
4. **Stop and report if you meet real user data.** If a probe reaches personal data, stop, do not copy it, and tell a maintainer what you saw and where. Do not paste credentials or personal data into a report; redact.
5. **Do not test third-party providers through Vant**, and do not social engineer maintainers or users. A provider's behaviour is that provider's scope.
6. **Keep it private until the window closes.** No public issue, no blog post, no paste, until the disclosure window below has passed or a fix has shipped.

## The disclosure window

- **Report privately** through [GitHub private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new). It is private to maintainers, keeps a paper trail, and is the channel the response targets are measured against.
- **We acknowledge and triage** inside the targets published on [Security Advisories](/vant/security/advisories): 3 business days for a critical or high report, 5 for medium, 10 for low.
- **The window is 90 days from acknowledgement, or the release that fixes it, whichever comes first.** If a fix is genuinely hard, we will say so and ask for an extension rather than go quiet; an extension is agreed, never assumed.
- **We publish an advisory at fix time**, with credit unless you prefer anonymity ([Hall of Fame](/vant/security/hall-of-fame)). If we miss the window without agreement, publishing after it is fair.

## What happens to a finding

A finding is not closed by a fix. Vant's law is that a security change ships with the test that would have caught it:

1. **Reproduce** - the report becomes a failing test in this tree. A report that cannot be reproduced is still answered, but it cannot be pinned.
2. **Fix**, and refuse the input rather than sanitise it where the surface allows.
3. **Pin** - a test that **fails without the fix**. Stash the fix and it must go red; a change that cannot demonstrate that is not finished.
4. **A crashtest row** when the surface has a pack, so the refusal is graded from the outside as well as from inside the suite.
5. **A changelog row**, and a deletion from [Known Gaps](/vant/security/known-gaps) when the fix closes one.
6. **A red-team log entry**, with the commit and the pin, so the next round starts from the record rather than from memory.

## How we run our own rounds

The maintainers are the first adversary. The program is public so that it can be audited and joined:

| Artifact | What it holds |
|----------|---------------|
| [Abuse-Case Catalog](/vant/security/abuse-cases) | Every surface against all six STRIDE letters, each cell a test that exists or an accepted gap with an issue - checked by `node scripts/abuse-catalog.js` |
| `scripts/adversarial-row-gate.js` (`npm run adversarial:gate`) | A changed sensitive module must carry an adversarial row, or an audited `noRow` annotation |
| [Injection Corpus](/vant/security/injection-corpus) | A versioned payload set scored against the real context and terminal surfaces |
| [Red-team log](/vant/security/red-team-log) | Every finding of the last two rounds, with its fix commit and its pin |
| [Known Gaps](/vant/security/known-gaps) | What Vant does not protect against, and what would close each gap |

A new sensitive module - authz, crypto, parsing, transport or storage - does not land without a row. That is the rule that keeps coverage from decaying between rounds.

## The clock, measured

The response targets are not a promise kept by memory. `scripts/security-intake-clock.js` reads the repository's security advisories and grades each open one against the fix target its severity carries, in the business days the policy is written in:

```bash
GITHUB_TOKEN=… node scripts/security-intake-clock.js        # human table
GITHUB_TOKEN=… node scripts/security-intake-clock.js --json # one machine row
```

It exits 0 when every open advisory is inside its target, 1 when one is past it, and 2 when it could not measure at all - an unmeasured clock is never reported as a pass.

The limit is stated rather than hidden: GitHub timestamps an advisory when a maintainer triages it, not when the report arrived, so this measures the fix half of the clock. The acknowledgement half is a human habit, recorded in the advisory body.

## Contact

Security contact: the repository maintainers, through [GitHub private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new). For a question that is not a vulnerability, open a public issue; for anything exploitable, never do that.
