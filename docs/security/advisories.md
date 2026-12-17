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

Credit is opt-in and every credit carries a receipt. A published credit names
the reporter's chosen handle (or "anonymous"), the issue or advisory that
records the report, the commit that fixed it, and a link to the row in the
[Red-team log](/vant/security/red-team-log). The project publishes no external
credit until a report has a fix a reader can open; it would rather show an
empty credit list than a name without consent or a finding without a fix.
Report privately through [GitHub private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new).
The report is reproduced as a failing test, fixed with that test, and the
advisory states the affected and fixed versions. The reporter says how they
want to be named; the current policy in `.github/SECURITY.md` is credit unless
anonymity is requested, and this page asks first because a handle is the
reporter's to publish.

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

## The acknowledgement clock reads the intake ledger

The targets are graded on both halves. `scripts/ack-clock.js` reads
`labs/security-intake.json` - one row per report (`id`, `severity`, `reported`,
`acknowledged`) - and grades how long the first reply took, in the business days
the policy is written in:

```sh
node scripts/ack-clock.js          # the committed ledger
node scripts/ack-clock.js --week   # the weekly report, with counts
node scripts/ack-clock.js --json   # one machine row
```

| Verdict | Meaning |
|---------|---------|
| `ACKED` | A reply landed inside the target |
| `ACKED-LATE` | A reply landed, but after the target. Late is still late |
| `ACK-PENDING` | Open, inside the target, with the business days remaining |
| `ACK-OVERDUE` | Open, past the target |
| `UNSTATED-SEVERITY` | A severity the policy does not define. Refused, never defaulted |
| `UNREADABLE-DATE` | A date that cannot be read. Refused, never treated as today |
| `BAD-ROW` | A row with no report date, or a severity the policy table has no target for |

| Exit | Meaning |
|------|---------|
| 0 | Every recorded report is inside its target |
| 1 | A late reply, an overdue open report, or a row that cannot be graded |
| 2 | Nothing was measured: a missing ledger or policy. Never reported as a pass |

The ledger is empty today, because no report has been recorded. An empty
ledger prints "nothing to clock" and is not a claim about responsiveness.

The tracking id is the handle every row carries: `VANT-SEC-<year>-<nnn>`, with
the `GHSA-...` id added when an advisory is published. Writing the row is part
of the acknowledgement, because a report with no row is invisible to every
clock on this page.

What this clock cannot see: a report that never got a row, and a reply that
happened outside the repository. That is why acknowledgement stays a human
habit with a machine grade attached, not a promise a file can make on its own.

## The CVE clock reads a ledger

The clock above asks GitHub. A release user also needs a record that a diff can
review, so the advisory history is committed as
`labs/security-advisories.json`. Each row is one advisory:

| Field | What it holds |
|-------|---------------|
| `id` | The GHSA or CVE identifier, as published |
| `severity` | `critical`, `high`, `medium` or `low`, the words the policy uses |
| `published` | The date the advisory was published (ISO date) |
| `fixed` | The date the fix shipped, or `null` while it is open |

```json
{
  "version": 1,
  "advisories": [
    { "id": "GHSA-xxxx-xxxx-xxxx", "severity": "high", "published": "2026-12-01", "fixed": null }
  ]
}
```

`node scripts/cve-clock.js` grades every row against the fix target in the
policy table. It **parses** `SECURITY.md`; it does not carry a copy of the
numbers, so a raised target raises the gate and a test fails until the two
agree. It reads the unit the cell states: the fix cells say "30 days" (calendar
days) and the acknowledgement cells say "3 business days".

| Verdict | Meaning |
|---------|---------|
| `FIXED` | The fix shipped inside the target |
| `FIXED-LATE` | The fix shipped, but after the target. A late fix is still late |
| `OPEN` | Open, with the days remaining shown |
| `OPEN-OVERDUE` | Open, past the target, with the days over shown |
| `OPEN-NO-DEADLINE` | Low severity: the policy states "next minor", so age alone is not a breach |
| `UNSTATED-SEVERITY` | The row names a severity the policy does not define. Refused, never defaulted |
| `UNREADABLE-DATE` | A date that cannot be read. Refused, never treated as today |

```bash
node scripts/cve-clock.js                    # the committed ledger
node scripts/cve-clock.js --json             # one machine row
node scripts/cve-clock.js --now 2026-12-31   # freeze the clock for a review
```

| Exit | Meaning |
|------|---------|
| 0 | Every row is inside its target, or states no numeric deadline |
| 1 | A row is past its target, a fix shipped late, or a row cannot be graded |
| 2 | Nothing was measured: a missing or unreadable ledger, or an incomplete policy table - never reported as a pass |

The clock runs in CI, so the ledger cannot go quietly stale. The `ci` lane in
`.github/workflows/test.yml` runs `npm run cve:clock` on every pull request,
and the weekly Sunday cron re-runs that lane, so an advisory that crosses its
target between commits still fails a job. The ledger is
`labs/security-advisories.json`, and an empty ledger is the honest state
today: nothing has been published as a GitHub security advisory yet.

### Two clocks, two halves

They measure the same policy from opposite ends, and the difference is real:

- `scripts/security-intake-clock.js` reads GitHub's advisories over the API and
  measures the fix half in **business** days.
- `scripts/cve-clock.js` reads the committed ledger and measures the unit the
  table states, which is **calendar** days for every fix target.

A fix target written as "30 days" is 30 calendar days here and 30 business days
there, which is looser. A row near the boundary can land on different sides of
the two clocks. One reading has to win; until it does, this page states the
difference instead of hiding it.

### What the ledger clock does not claim

- **Nothing writes the ledger yet.** A maintainer adds the row when an advisory
  is published, and the clock grades it from then on. A job that copies GHSAs
  into the ledger is the follow-up; the grading half already fails CI.
- **It grades the record, not the report.** The acknowledgement half stays a
  human habit, as above.
- **An empty ledger is green and quiet.** It prints "nothing to clock"; a
  missing ledger is exit 2, because an empty file and an absent file are not
  the same answer.
- **No row means no measurement of that advisory.** The clock cannot see a
  finding that never became a row.

## Related

- [Security policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - scope, targets, enforcement points
- [Red-Team Charter](/vant/security/red-team-charter) - who may test which install, the rules of engagement, the disclosure window
- [Known Gaps](/vant/security/known-gaps) - the limits we have not closed yet
- [Security overview](/vant/security/) - the four layers on every operation
- [Audit & Compliance](/vant/advanced/audit) - the audit chain that records refusals
