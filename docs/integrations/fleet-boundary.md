---
version: 0.8.6
permalink: /integrations/fleet-boundary
layout: default
title: Fleet Boundary
nav_order: 90
description: Why Vant is not a coreforge site, what it consumes from the struct family, and how a connector adapts to railyard's contract instead of forking it.
---

# Fleet Boundary

Vant is the agent OS and the connector model. It consumes the family's tools. It is not a site that the family's site generator owns.

That distinction is a decision, not an accident of layout. The fleet migration PRD keeps Vant out of the automatic site migration. The reason: `web/` here is the product, not a shell around it.

## What the boundary means in this tree

- No `site.config.js`. The public pages are built by `web/home` and `web/dashboard` from their own sources.
- No `.coreforge/stamp.json`, and no `coreforge update` lane. Nothing re-stamps this repo.
- No shell templates shared with a coreforge site. A change to a page here is a change to Vant's product.
- If a future decision reverses this, it is a PRD change with its own review. It is not a local edit that slips in beside a docs fix.

## What Vant consumes from the family

The family packages are development dependencies. Each one grades a real lane in CI, so a version bump is a checked change, not a promise.

| Package | Holds | Where Vant uses it |
|---------|-------|--------------------|
| `eyestruct` ^1.5.0 | visual ledger and capture verbs | `npx eyestruct gate` in the "Eyes gate" CI step; `npm run test:eyes` |
| `govstruct` 1.2.0 | adopter identity and conformance manifest | `npx govstruct lint`, `check`, `surface --verify`, `doctor` in the identity gate |
| `memstruct` ^1.0.0 | the `memstruct@1` record format | `lib/adapters/memstruct.js`, exported as `connectors.memstruct()` |
| `packstruct` ^1.1.5 | pack authoring and the §7 conformance corpus | the packs deep lint and packs conformance steps (`npm run packs:audit`) |
| `poststruct` ^1.5.0 | the baked-HTML shipped contract | `npx poststruct audit web/home/dist` after `npm run build:home` |
| `monoforge` ^1.2.1 | the workspace tool that runs those gates | the family scripts in `package.json` |

The struct feeds under `web/*/src/generated/` are stamped from these gates. `npm run struct:check` fails when a feed is older than the gate that made it.

## How Vant speaks a fleet verb

There is one door: `lib/connectors/index.js`. Every connector is a lazy factory that returns an object with the verbs the rest of Vant calls.

```javascript
const connectors = require('./lib/connectors');

const pinecone = connectors.pinecone({ apiKey, index });
const storage = connectors.s3({ provider: 'r2', bucket });
```

The shape rule is already proven inside this repo. `lib/connectors/SRV-CONTRACT.md` is the supported wire interface for the language sidecars. A new language port mirrors that wire shape and rides `lib/sidecar.js`. It does not fork a bespoke server. That is the same rule the fleet asks for at a larger scale.

## Accepting a pack from another install

A battery pack travels between installs. The receiving install must be able to say yes or no to a
pack it did not write, without importing it first.

```bash
node scripts/accept-foreign-pack.js <pack-dir|packs-root>            # lint only
node scripts/accept-foreign-pack.js <path> --json                    # machine verdict
node scripts/accept-foreign-pack.js <path> --deep --allow-code       # also PROBE the entry
```

The gate accepts a single pack directory (the shape another repo hands you) or a packs root, and
answers `ACCEPTED` or `REFUSED` with a typed code:

- `E_PACK_SPEC` - the pack declares a spec this install does not speak. A pack with no `implements`
  field is treated as `packstruct@1`: absence is unstated, not foreign.
- `E_PACK_PROBE_NEEDS_CONSENT` - `--deep` probes the entry module, which imports it, which runs its
  top-level code. That needs `--allow-code`, given deliberately.

The default is shallow: structure and the spec version, no execution of foreign code.

## The contract a new connector adapts to

The contract lives in the railyard repo, not in this one:

- `railyard/lib/connectors/CONTRACT.md` - the verbs, the payload shapes, the error shape.
- `railyard/lib/api.js` - the reference implementation those verbs describe.

A connector in Vant is a shape adapter over that contract. It translates Vant's call shape to the contract and back. It does not copy railyard's implementation, and it does not re-implement the verbs from prose.

To add one:

1. Write `lib/connectors/<name>.js` against the contract. Keep the transport inside `lib/network` or `lib/sidecar.js` where the existing modules do.
2. Register a lazy factory in `lib/connectors/index.js`, so a missing module throws a typed refusal instead of breaking boot.
3. List it on the [Integrations](/vant/integrations/) page, in the config-only table or with its own guide.
4. Pin it with a test that names the module, so a factory that cannot load fails the wall.

## Out of bounds

- Re-stamping Vant as a coreforge site.
- Copying a sibling's connector code into `lib/connectors/` instead of adapting the contract.
- Adding `site.config.js`, `.coreforge/`, or a `coreforge update` lane here.

## Related

- [Integrations](/vant/integrations/) - the full list of doors, config-only or with a guide
- [Compute API](/vant/reference/compute) - the sidecar runtimes and the language connectors
