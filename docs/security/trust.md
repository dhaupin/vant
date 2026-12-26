---
version: 0.8.6
permalink: /security/trust
layout: default
title: Trust page
description: Every trust claim with the mechanism that enforces it, the test that grades it, the gate command that checks it, and the record that proves it.
nav_order: 132
---

# Trust page

> Every claim here resolves to a mechanism in this tree, a test that
> grades it, and the gate command that checks it. A claim that stops
> resolving fails the build.

This page is generated from `scripts/trust-claims.json` by
`scripts/gen-trust.js`. Do not edit it by hand: edit the registry and run
`node scripts/gen-trust.js`. `node scripts/gen-trust.js --check` fails when
the committed page no longer matches the registry, which is how a renamed
test or a deleted pin turns into a red build instead of a claim that
nothing grades.

| # | Claim | Mechanism | Test (and the pins it declares) | Gate | Record |
|---|---|---|---|---|---|
| T1 | A documentation sentence that binds a pin to a test file is graded, so a renamed pin fails the build. | [scripts/check-claims-tests.js](../../scripts/check-claims-tests.js) | [tests/claims-tests.test.js](../../tests/claims-tests.test.js) (G1, G2) | `npm run lint:claimtests` | [the page](/vant/security/claims) |
| T2 | A sandbox that is explicitly configured to deny a capability is enforced, and the refusal is not swallowed by an empty catch. | [lib/gate.js](../../lib/gate.js) | [tests/audit-round10.test.js](../../tests/audit-round10.test.js) (R10-1, R10-2) | `npm run lint:swallow` | [the page](/vant/security/sandbox) |
| T3 | Every workflow names its token scope, and each write scope is allowed only for a named job. | [.github/workflows/test.yml](../../.github/workflows/test.yml) | [tests/workflow-permissions.test.js](../../tests/workflow-permissions.test.js) (F1, F2) | `npm run lint:workflow-permissions` | [the live run](https://github.com/dhaupin/vant/actions/workflows/test.yml) |
| T4 | A torn ledger snapshot is refused by merge and named by verify, rather than adopted. | [lib/ledger.js](../../lib/ledger.js) | [tests/ledger-chain.test.js](../../tests/ledger-chain.test.js) (C1, C2) | `node tests/ledger-chain.test.js` | [the page](/vant/security/events) |
| T5 | A memory write carries its source and trust, and a tainted write is quarantined instead of authorising. | [lib/memory.js](../../lib/memory.js) | [tests/memory-provenance.test.js](../../tests/memory-provenance.test.js) (P1, P2) | `node tests/memory-provenance.test.js` | [the page](/vant/security/taint) |
| T6 | A conformance evidence bundle is built from the real tree and verifies offline from its manifest hashes. | [lib/conformance.js](../../lib/conformance.js) | [tests/conform-bundle.test.js](../../tests/conform-bundle.test.js) (C1, C2) | `node tests/conform-bundle.test.js` | [the page](/vant/security/evidence-bundles) |
| T7 | Every pinned crew peer signs its envelope, so one compromised pinned node cannot forge a peer; the default posture is required and refuses unpinned peers, with explicit auto or legacy opt-ins warned by doctor. | [lib/crew-bus.js](../../lib/crew-bus.js) | [tests/crew-bus-identity.test.js](../../tests/crew-bus-identity.test.js) (M1, M2) | `node tests/crew-bus-identity.test.js` | [the page](/vant/security/boundaries) |
| T8 | A team roster is signed by the host, so a member acts on a roster the host issued. | [lib/team-snapshot.js](../../lib/team-snapshot.js) | [tests/mesh-team-snapshot.test.js](../../tests/mesh-team-snapshot.test.js) (S1, S2) | `node tests/mesh-team-snapshot.test.js` | [the page](/vant/security/boundaries) |

## Pin bindings

Each row binds its claim to the pins its test declares. The claims gate
reads these lines, so a pin that is renamed or removed fails
`npm run lint:claimtests` before it can sit on this page:

- **T1** `tests/claims-tests.test.js` (G1, G2)
- **T2** `tests/audit-round10.test.js` (R10-1, R10-2)
- **T3** `tests/workflow-permissions.test.js` (F1, F2)
- **T4** `tests/ledger-chain.test.js` (C1, C2)
- **T5** `tests/memory-provenance.test.js` (P1, P2)
- **T6** `tests/conform-bundle.test.js` (C1, C2)
- **T7** `tests/crew-bus-identity.test.js` (M1, M2)
- **T8** `tests/mesh-team-snapshot.test.js` (S1, S2)

## What the gate column means

The gate column names the command this repository runs. On a pull
request the same suites run in the
[CI workflow](https://github.com/dhaupin/vant/actions/workflows/test.yml),
so the live result for a row is one click away from the workflow run, not
a number copied onto this page. A committed page cannot read CI state, and
a copied result would age the moment it was written.

The pin list is not decoration: `npm run lint:claimtests` grades every
backticked test path on this page, so a row here binds the same promise
the rest of the docs bind.

## What this page does not claim

- **A green gate on this tree is not a proof of your install.** The
  mechanism links point at the code; which code your install runs is
  answered by its version and its release record.
- **A test that grades a refusal does not prove nothing else is
  bypassable.** The [Known Gaps](/vant/security/known-gaps) page states
  the limits honestly, and the [Red-team log](/vant/security/red-team-log)
  publishes the rounds.
- **The registry is self-assessed.** An outside review is tracked as
  issue #576; until it lands, every row here was chosen by the people who
  wrote the code.
