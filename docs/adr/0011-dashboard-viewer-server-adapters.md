---
version: 0.8.6
permalink: /adr/0011-dashboard-viewer-server-adapters
layout: default
title: "ADR 0011: The dashboard stays a viewer and adapters export evidence from the pod"
description: Read-only adapters and declarative evidence packs sit behind a versioned contract, while the pod keeps authority for enforcement and audit.
nav_order: 152
---

# ADR 0011: The dashboard stays a viewer and adapters export evidence from the pod

## Status

Accepted. The versioned adapter contract, the declarative ISO 27001 baseline evidence pack, the read-only export routes, and the Connections card are in place. Write-side connectors, tenant settings, and a separate packs page are not built yet.

## Context

The dashboard is a browser guest over the pod bridge. Its modules present data, and the pod enforces security, QoS, permissions, and audit. Enterprises want Vant to map to their existing SIEM, GRC, WAF, gateway, and ticketing systems and to export evidence for auditors. They do not want a second policy engine in the browser.

The repository already carries three related pieces. The `connections` module is a read-only view of providers and connectors. The `packs/` directory holds crashtest attack packs whose manifests are validated by `packstruct`. The pod ships `vant export bundle` for a self-verifying compliance bundle. What was missing was a clear boundary for adapter and compliance-pack work that keeps the dashboard a viewer.

## Decision

- **The pod stays the authority.** The dashboard never enforces policy and never executes third-party code in the browser. Adapters and connectors run server-side in the bridge Worker or the pod. Secrets and pod origins stay in Pages project settings.
- **One versioned bridge contract.** `web/kit/contracts/adapter-contract.js` defines `vant-adapters/1`, the export schema `vant-evidence-export/1`, the pack schema `vant-compliance-pack/1`, typed refusal codes, and the egress limits for one export (8 queries, 64 KiB response cap, 8 second timeout, 0 retries). The dashboard functions hold a byte-identical, hash-pinned vendored copy. The contract allows one upstream endpoint, `/mcp/exec`, and a fixed read-only tool allowlist.
- **Compliance packs are declarative data.** Packs live in `compliance-packs/`, not in the crashtest `packs/` directory. Each pack has a `pack.json` manifest and a data-only `evidence.mjs` entry that maps controls and standards to allow-listed read-only evidence queries. `packstruct lint --deep` checks the manifest shape and the contract validator refuses functions, unknown fields, write tools, duplicate ids, and excess queries with `E_PACK_SHAPE`.
- **The first proof is read-only and bounded.** `GET /api/compliance` lists installed packs and adapter capabilities with no secrets or origins. `GET /api/compliance/export?pack=<id>&p=<property>` resolves the pod token and origin server-side, enforces the edge rate limit, the per-property breaker, the read-only allowlist, and the response cap, and returns a self-attested export with a sha256 digest over canonical JSON. Every refusal is a typed code. Audit rows record `adapter.export` or `adapter.refused` without tokens or personal data.
- **The dashboard only presents.** The existing Connections module shows the installed packs, their controls, and the export control for an operator seat. A future packs page must use a distinct route and remain read-only for enforcement.
- **Shared libraries come from npm.** The server-side adapter imports `@creadev.org/qos` for a bounded fetch and `@creadev.org/security` for input validation, both exact-pinned at 0.5.1 (`@creadev.org/security`) and 0.7.2 (`@creadev.org/qos`) in the dashboard package.

## Consequences

The contract gives the fleet one small surface to extend instead of letting modules add provider SDKs and write paths directly. The first proof measures the whole chain from a declarative pack to a digest-stamped export against a pod stub.

The cost is scope. The adapter reads evidence only. A write connector needs its own allowlist, its own contract version, and an ADR because it changes pod state. An export is self-attested evidence and not a compliance certificate, and the dashboard does not replace a SIEM or GRC system. Adding a pack takes a packstruct lint, the compliance tests, and the sync script. The full packs page and tenant settings are deferred until the contract proves out.

## Alternatives rejected

- **Executable packs in the browser.** Running third-party pack code in the dashboard would make the browser a policy engine and weaken the audit boundary.
- **Reusing `packs/` for compliance packs.** That directory holds crashtest attack packs that attack the code. Mixing runtime evidence packs into it would confuse validation and review.
- **Letting a pack name any pod tool.** A data file could reach write tools at the pod door. A fixed read-only allowlist plus the validator closes that path.
- **Hardcoding provider SDKs in dashboard modules.** That widens the browser bundle and exposes credentials in the client layer.
- **Treating an export as a certificate.** Vant can prove what the pod reported and when. It cannot certify compliance by itself.

## Evidence

- `web/kit/contracts/adapter-contract.js`: the `vant-adapters/1` contract, the read-only allowlist, the egress limits, and the declarative pack validator.
- `web/dashboard/functions/lib/adapter-contract.cjs`: the vendored contract copy with its `.sha256` pin, written by `scripts/vendor-relay-kit.js`.
- `compliance-packs/public/iso27001-baseline/pack.json`: the packstruct manifest for the baseline evidence pack.
- `compliance-packs/public/iso27001-baseline/evidence.mjs`: the data-only control mapping and allow-listed queries.
- `compliance-packs/sync.mjs`: the script that validates each pack with the contract validator, bundles the packs for the dashboard functions, and checks drift.
- `web/dashboard/functions/lib/compliance.ts`: the read-only catalog and export implementation with fail-closed refusals and the sha256 digest.
- `web/dashboard/functions/api/compliance/index.ts` and `web/dashboard/functions/api/compliance/export.ts`: the two server-side routes.
- `web/dashboard/src/modules/connections/index.tsx`: the read-only Connections card that lists packs and runs an export for an operator seat.
- `web/dashboard/src/api.ts`: the typed client schemas and calls for the compliance routes.
- `web/dashboard/test/compliance.test.ts`: the pins for the contract, pack validation, bundle parity, catalog, export, refusals, breaker, and rate limit.
- `web/dashboard/package.json`: the exact pins for `@creadev.org/qos` at 0.7.2 and `@creadev.org/security` at 0.5.1.
- `web/dashboard/functions/README.md`: the route and env reference for operators.
