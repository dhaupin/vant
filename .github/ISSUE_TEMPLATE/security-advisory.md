---
name: Security advisory publication
about: The maintainer record for a privately reported vulnerability that becomes an advisory
title: '[ADVISORY] '
labels: security
assignees: ''

---

**Do not use this template to report a vulnerability.** A public issue tells
the world before a fix exists. Report privately through
[GitHub private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new).
This template is the record a maintainer fills when a private report becomes a
published advisory.

## Intake

- Tracking id: VANT-SEC-<year>-<nnn>
- Reported: YYYY-MM-DD
- Acknowledged: YYYY-MM-DD (target from the table in `.github/SECURITY.md`)
- Severity: critical | high | medium | low

## The finding

- Surface: the module, door, CLI verb or docs claim
- Impact: what an attacker gains, with the posture that had to be true
- Reproduction: the probe, request sequence or failing test

## The fix

- Fixed version:
- Fix commit:
- Pin: the test file and the pin id that fails without the fix
- Crashtest row:
- Changelog row: the surface, impact, fix and pin

## Publication

- Advisory id: GHSA-...
- Published: YYYY-MM-DD
- Affected versions:
- Workaround:
- Credit: the reporter's handle, or "anonymous" when they asked for it

## Checklist

- [ ] The intake row is in `labs/security-intake.json` with the real reported date
- [ ] The pin fails without the fix (measured, not assumed)
- [ ] The advisory is published with affected and fixed versions
- [ ] `CHANGELOG.md` carries the security row and the pin
- [ ] The known-gaps page lost its row, when the fix closes one
- [ ] Credit was agreed with the reporter before publication
