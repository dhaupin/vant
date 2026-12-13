---
version: 0.8.6
permalink: /security/advisories
layout: default
title: Security Advisories
description: How a report becomes an advisory - the private route, the severity ladder, the response clock, and the changelog row every fix must carry.
nav_order: 77
---

# Security Advisories

> How a report becomes an advisory, where it is published, and what every
> security fix must carry before it ships.

## Where advisories live

Vant publishes security advisories as **GitHub security advisories** on the
repository:

- Report privately at
  [github.com/dhaupin/vant/security/advisories/new](https://github.com/dhaupin/vant/security/advisories/new).
- Published advisories are listed at
  [github.com/dhaupin/vant/security/advisories](https://github.com/dhaupin/vant/security/advisories).

There is no separate mailing list and no second feed to watch. The advisory
page is the record, and the repository changelog is the history: every
security fix also lands in `CHANGELOG.md` with the test that pins it, so a
reader can follow the fix without an account.

## How a report becomes an advisory

1. **Report.** A private report arrives with a surface, a posture and a
   reproduction. Do not use a public issue for anything exploitable.
2. **Acknowledge.** A maintainer acknowledges within the target for the
   severity in the table below.
3. **Reproduce.** The reproduction is turned into a failing test in this
   tree. A report that cannot be reproduced is still answered, but it cannot
   be pinned.
4. **Fix and pin.** The fix ships with a test that **fails without it**
   (rotate, then scrub, then announce, if a secret leaked).
5. **Publish.** The advisory states the affected versions, the impact, the
   posture that is exposed, the fixed version and any workaround. When the
   finding maps to a known identifier, the advisory carries it.
6. **Record.** `CHANGELOG.md` gets the row described below, and a gap row on
   [Known Gaps](/vant/security/known-gaps) is deleted if the fix closes one.

## The severity ladder

Severity follows impact, not effort:

| Severity | Examples | Acknowledgement | Triage | Fix target |
|----------|----------|-----------------|--------|------------|
| Critical | Remote code execution, auth bypass, secret disclosure | 3 business days | 7 days | 30 days |
| High | Privilege escalation, sandbox escape, SSRF to an internal target | 3 business days | 10 days | 60 days |
| Medium | Low-cost denial of service, disclosure of non-secret state | 5 business days | 15 days | 90 days |
| Low | Hardening, defense in depth, a documented posture that is bypassable | 10 business days | Best effort | Next minor release |

These are targets for a small maintainer team, not a commercial service
level. The policy that sets them is
[SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md).

## The changelog row

Every security fix carries the same shape, so a reader can grade it without
trusting the prose:

| Field | What it must say |
|-------|------------------|
| Surface | The file or door where the limit lived (`lib/mcp.js`, the webhook intake, the CLI verb) |
| Impact | What an attacker gained, honestly, including the posture that had to be true |
| Fix | What changed, in one sentence, without adjectives |
| Pin | The test file and the count that fails without the fix |
| Rotation | For a leaked credential: what was rotated, and when |
| Credit | The reporter, unless they asked for anonymity |

A changelog row without a pin is a rumour. A security change whose test
passes without the fix is not finished, and the project treats it as open.

## What is not an advisory

The scope list is short and deliberate:

- Social engineering of maintainers or users.
- Volumetric denial of service against a self-hosted instance.
- Anything that needs physical access to the host.
- A third-party dependency flaw with no Vant-specific exploitation path.
  Report it upstream; tell us if Vant's usage makes it worse.
- A documented posture used as designed. The postures are listed in the
  security policy, and a **bypass** of one is still in scope.

## Credit and safe harbor

Researchers who act in good faith get safe harbor: we will not pursue legal
action, and we will credit the finding unless anonymity is requested. In
return: do not touch data you do not own, do not degrade service, and give
us reasonable time to fix and coordinate before publication.

## The clock is measured

The targets above are graded, not remembered. `scripts/security-intake-clock.js`
reads the repository's security advisories and holds each open one against the
fix target its severity carries, in business days:

```bash
GITHUB_TOKEN=… node scripts/security-intake-clock.js          # human table
GITHUB_TOKEN=… node scripts/security-intake-clock.js --json   # one machine row
```

| Exit | Meaning |
|------|---------|
| 0 | Every open advisory is inside its target |
| 1 | At least one advisory is past its fix target |
| 2 | Nothing was measured (no token, or the API refused) - never reported as a pass |

One limit, stated rather than hidden: GitHub timestamps an advisory when a
maintainer triages it, not when the report arrived, so this measures the fix
half of the clock. The acknowledgement half is a human habit, recorded in the
advisory body.

## Related

- [Security policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - scope, targets, enforcement points
- [Red-Team Charter](/vant/security/red-team-charter) - who may test which install, the rules of engagement, the disclosure window
- [Known Gaps](/vant/security/known-gaps) - the limits we have not closed yet
- [Security overview](/vant/security/) - the four layers on every operation
- [Audit & Compliance](/vant/advanced/audit) - the audit chain that records refusals
