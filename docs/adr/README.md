---
version: 0.8.6
permalink: /adr
layout: default
title: Architecture decision records
description: The security decisions this tree already made, each with the code that proves it, the cost it carries and the alternatives it rejected.
nav_order: 141
---

# Architecture decision records

A decision that lives only in a code comment is a decision the next person re-reads from scratch. A record keeps the reason beside the code. It also keeps the cost, so a reader knows what the choice gave up.

These records cover security choices that `lib/` already enforces. Each one cites the file and the line that makes it true. A record that describes code which does not exist is a defect in the record, and `tests/adr-index.test.js` fails on it.

## The index

| Number | Title | Status | Decision in one line |
|---|---|---|---|
| 0001 | [A capability gate that cannot answer refuses](/vant/adr/0001-fail-closed-capability-gate) | accepted | A sandbox that is absent allows with a warning, and a sandbox that is present but unusable refuses. |
| 0002 | [A delegated capability set never exceeds its parent](/vant/adr/0002-delegation-attenuation) | accepted | A capability request is the intersection with the parent set, or a refusal when the parent cannot be named. |
| 0003 | [Untrusted content informs and never authorises](/vant/adr/0003-taint-authority) | accepted | Ingested content carries a taint record, and a tainted value cannot authorise a privileged call. |
| 0004 | [A redirect hop passes the wall again](/vant/adr/0004-network-wall-per-hop) | accepted | A permission for one URL is not a permission for the next one. |
| 0005 | [The audit head is chained, signed and anchored](/vant/adr/0005-audit-head-mac-and-anchor) | accepted | Rows chain by `seq` and `prev`, the head carries a MAC, and an offsite sink holds the head. |
| 0006 | [One version number, and claims derive from it](/vant/adr/0006-one-version-truth) | accepted | `package.json` is the only hand-written version, and every living claim is checked against it. |
| 0007 | [Key material is separated by purpose](/vant/adr/0007-key-separation-by-purpose) | accepted | Encryption derives a fresh key per message, envelopes sign with the node secret, ballots use Ed25519, and the audit head has a dedicated key with a legacy shared fallback named. |
| 0008 | [Ingested content crosses a door as an explicit carrier](/vant/adr/0008-taint-carrier-at-the-door) | accepted | Outside content carries its provenance in a shape that survives JSON, and a tainted value cannot authorise. |
| 0009 | [A freshness decision that cannot be trusted refuses](/vant/adr/0009-fail-closed-clock) | accepted | The guard samples wall against monotonic time before it answers, and a jump or a future stamp refuses. |
| 0010 | [A skipped test carries a name, a reason and a clock](/vant/adr/0010-quarantine-with-a-clock) | accepted | A quarantine needs an owner, a reason and an expiry, and the gate that checks them runs in CI. |
| 0011 | [The dashboard stays a viewer and adapters export evidence from the pod](/vant/adr/0011-dashboard-viewer-server-adapters) | accepted | Server-side read-only adapters and declarative evidence packs sit behind a versioned contract, and the pod keeps authority. |

## How to add a record

1. Start from `docs/adr/TEMPLATE.md`, or copy the shape of an existing record. Frontmatter needs `version`, `permalink` (start it with `/adr/`), `layout`, `title`, `description` and `nav_order`.
2. Number it with the next free four digits and name the file `NNNN-short-slug.md`. Two records may not share a number.
3. Keep the headings: `Status`, `Context`, `Decision`, `Consequences`, `Alternatives rejected`, `Evidence`.
4. In `Evidence`, start each bullet with a backticked path that exists on disk, then say what it proves. The pin checks that every path resolves, so a record cannot cite code that was renamed or deleted.
5. Add the row to the table above. The pin fails when a record has no row.
6. Write English prose with a hyphen, not an em dash or an en dash.

## What a record is not

A record is not a roadmap and not a design document for code that does not exist. An open gap belongs in an issue. If a decision changes, add a new record and set the old one to `superseded by NNNN`. Do not edit history to match the new code.
