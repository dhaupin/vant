---
version: 0.8.6
permalink: /security/hall-of-fame
layout: default
title: Hall of fame
nav_order: 130
description: The opt-in credit list for external security reports, with the receipt every credit must carry.
---

# Hall of fame

> Credit is opt-in, and every credit carries a receipt. A name appears here only after the reporter agrees, and only when the report has a fix a reader can open.

## Credits

No external credit is published yet. The repository has zero published security advisories (checked on 2026-12-13), so there is no external report to credit and no name is invented to fill the page.

## What a credit will carry

A credit row will carry the reporter's chosen handle (or "anonymous"), the issue or advisory that records the report, the commit that fixed it, and a link to the row in the [Red-team log](/vant/security/red-team-log). The gate that grades the log (`scripts/red-team-log.js`) refuses a credit row that cites no page or issue, and refuses a cited page that does not exist, so a placeholder credit cannot land.

## How a name gets here

1. Report privately through the [security policy](https://github.com/dhaupin/vant/security/policy) or a GitHub security advisory. Do not open a public issue for anything exploitable.
2. The report is reproduced as a failing test in this tree. A report that cannot be reproduced is still answered, but it cannot be pinned.
3. The fix ships with that test, and the advisory states the affected versions and the fixed version.
4. The reporter says how they want to be named. The current policy in `.github/SECURITY.md` is credit unless anonymity is requested; this page applies the stricter reading and asks first, because a handle is the reporter's to publish.

## Why the list is short

The project would rather publish an empty page than a name without consent or a finding without a fix. The [Red-team log](/vant/security/red-team-log) shows the rounds that were run against this tree; a report from outside joins the same record when it lands, and the advisory is the durable half.
