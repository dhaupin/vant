# Upgrade fixtures (vant#660)

These are the brain trees `tests/upgrade-paths.test.js` upgrades. Each one is a
shape taken from real history, not a guess, and each carries a `MANIFEST.json`
that records where the shape came from and a sha256 per file.

| Fixture | Shape | Origin |
|---|---|---|
| `v0.8.2-n2` | flat single brain: `models/public/*.md`, `models/private/planning.txt`, `models/.ledger.json`, `models/public/schema/` | tag `v0.8.2`, commit `056e631b`, `git ls-tree -r --name-only v0.8.2 -- models/` |
| `v0.8.4-n1` | as above with no `models/private` at all, plus `models/latent/.resolution.vpatch` and `models/public/.resolution.json` | tag `v0.8.4`, commit `5a19b2ad`, `git ls-tree -r --name-only v0.8.4 -- models/` |
| `v0.8.4-ship` | `v0.8.4-n1` copy plus flat legacy durable data: semantic memory (clean + tainted), state value, learned doc, distrust rule, stream task and sudo escalation record | fixture v0.8.4 shape for wave v21 upgrade pin (`T1242-VANT-P07G2`) |
| `axolotl-v2-audit` | a layout v2 multibrain tree with a marker at v2 and an audit ledger of three pre-chain rows | `lib/migrations.js` STEPS ids and `lib/audit.js` ledger path |

## Content is scrubbed

The file NAMES, the directory layout and the file kinds are the real ones. The
content is written for the fixture: no personal data, no copied prose, and a
`UPGRADE-FIXTURE` marker in every file so a byte comparison says which tree a
byte came from. The audit rows in `axolotl-v2-audit` use the pre-chain digest
formula from `tests/audit-chain-truncation.test.js`, which is the
compatibility contract an upgraded trail has to keep.

## Do not edit a fixture by hand

Pin U10 in `tests/upgrade-paths.test.js` compares every file against
`MANIFEST.json`. A deliberate change means regenerating the digests, and the
reason belongs in the commit message: a fixture that drifts silently makes the
upgrade pin grade a tree nobody shipped.
