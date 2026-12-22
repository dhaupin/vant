# compliance-packs/ - declarative evidence packs for the Vant dashboard

This directory holds **declarative compliance and evidence packs**. They are separate from the crashtest attack packs in `packs/`: those attack the code, while these map controls to read-only pod evidence.

A pack is data only:

- `public/<name>/pack.json` is the packstruct manifest (`schemaVersion: 1`, `name`, `description`, `version`, `entry`).
- `public/<name>/evidence.mjs` default-exports the manifest with schema `vant-compliance-pack/1`: a standard, a scope, and controls mapped to allow-listed read-only pod evidence queries.

A pack never enforces policy. The pod keeps authority for enforcement, permissions, and audit. An evidence export is self-attested, not a compliance certificate.

## Validate and sync

```bash
npx packstruct lint compliance-packs/ --deep
node compliance-packs/sync.mjs          # bundle packs into the dashboard functions
node compliance-packs/sync.mjs --check  # fail on drift
```

The sync checks every manifest with the contract validator, then writes `web/dashboard/functions/lib/compliance-packs.json` and its `.sha256` pin. The dashboard serves them through `GET /api/compliance` and the read-only `GET /api/compliance/export?pack=<id>` route. The contract lives in `web/kit/contracts/adapter-contract.js`.

## Add a pack

1. Make `public/<kebab-name>/` with `pack.json` and a data-only `evidence.mjs`.
2. Use only tools that are on the contract's read-only allowlist and allowed by the operator seat (for example, not `vant_health`), because the dashboard export runs with an operator seat. Keep at most 8 queries per pack.
3. Run the packstruct lint, the dashboard compliance tests, and the sync script. The sync refuses a manifest that fails the contract validator.
