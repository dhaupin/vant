# T1262-VANT-77FKP - final 0.8.6 docs cleanup

Branch: `vant/t1262-vant-77fkp-docs-final-086` (rebased onto `axolotl` at `fed91b7f5`, after the security pass #882 merged from `470719765`).
Version: `0.8.6` (unchanged; no tag, publish or release workflow run).

## What changed

- **`/bridges` door and escrow rule.** `docs/openapi.yaml` now documents all six `/bridges` routes with `x-face: api, server` and records the `isWrite()` decode rule. `docs/reference/rest-api.md` step 4 and the bridges section state that `POST /bridges/<lane>/%73end` and `/st%61rt` are charged like `send`/`start`, an undecodable action segment is charged fail-closed, and a zero budget refuses 429 `ESCROW_DENIED` before any channel write or spawn. `tests/rest-faces.test.js` checks every `lib/bridges.js` `ROUTES` row against the spec on the api and server faces and probes `/bridges` plus `/bridges/capabilities` live on the server face.
- **Accuracy against code.** Restore verification (`omitted`/`complete` flags are not checked; only `transform.restore()` reports an incomplete stone); health (`--json --sweep` writes, `--json` alone and the deep door do not); brain-integrity (`DIVERGED` is always `fail`, `warn` means no anchor yet); state-spine (health uses `BrainVerifier`, not `verifyStateRoot`); locks (lease/mutex events, modes, token redaction, result states, install lock path/mode, MCP `vant_lock` shapes and `E_LOCK_IDENTITY`); export bundle flags, path containment, modes and `provenance.json`; snapshot sidecars (`.sha256` on verified runs, `.manifest.json` only with `--no-verify`); horcrux `E_HORCRUX_SHARD_NOT_FOUND`/`SHAPE` and `census.valid`; `.env` mode `0600` or `0400` in setup/install/config/data-minimization/README; full `verify-release.cjs` ladder flags (`--probe`, `--forbidden`, `--allowed`) in `docs/operations/{release,release-checklist,release-signing}.md` and `release/v0.8.6-owner-steps.md`.
- **Encrypted JSON stones (#882 follow-through).** `docs/memory/horcrux.md`, `bin/horcrux.js` help and `docs/operations/restore-verification.md` now say every non-`.svg` stone is encrypted JSON (AES-256-GCM) under the stone password; legacy plaintext JSON stones stay readable. `docs/operations/backups.md` scopes the plain `.json` envelope to `vant backup create json`.
- **Coverage and help.** `bin/help.js` and `docs/reference/cli.md` list the missing verbs and flags (memory recall/list, consensus history, geometry generate/stats, network probe, msg leave/unread/storage verbs, tools status, lock install flags, horcrux anchor/verify/refresh flags); export examples show `--label`, `--no-horcrux`, `--json`; snapshot notes match the sidecar code; `docs/reference/errors.md` adds `E_BUNDLE*` and `E_HORCRUX_SHARD*` module codes outside `CODES` (mapped to 500 by `httpStatusFor`). `bin/export.js` and `bin/snapshot.js` header/help text matches the code.
- **Help and bad input.** `bin/vant.js` rewrites a help request anywhere after the command (`vant <cmd> <verb> --help`) to the bin's top-level help (exit 0); `config` keeps its own sub-verb help. `bin/security.js` refuses extra arguments to `audit`/`review`/`report`/`summary` with exit 2 and usage.
- **Deduped and trimmed.** Release checklist links to the single tarball-contents paragraph in `docs/operations/release.md`; dashboard overview points to `docs/reference/dashboard.md` for frame/help details; `docs/advanced/release.md` links the release artefact/tag table; `docs/index.md` shortens the duplicate quick start while keeping required links/commands; lock operations links numeric defaults to the API reference.
- **Release records.** `release/v0.8.6-rc-package-docker.md` re-measured on the rebased tree (after #882 and the docs/help edits): 942 entries, 6,620,999 packed, 19,390,025 unpacked, SHA-256 `07876b81cdfb296deb8c71ca76379dacc17d0d4403857997222b426afcff5bc2`.

## Tests added or extended

- `tests/docs-final-cleanup.test.js` (P1-P5): sampled sub-verb `--help` pairs exit 0 with usage; all 32 bins that used to refuse or ignore sub-verb `--help` answer it with help text (P1b); `security audit`/`report`/`summary` bad arguments exit 2 with usage; every `/bridges` route is in the spec on api+server and rest-api states the encoded-write escrow rule; every `E_BUNDLE*`/`E_HORCRUX_SHARD*` code is documented; horcrux docs/help state encrypted JSON stones and keep the legacy plaintext read note.
- `tests/docs-cli-command-coverage.test.js` now scans `release/*.md` with docs/ and README, so a documented command or flag must exist there too (it already self-checks a fictional command and flag).
- `tests/rest-faces.test.js` adds the six bridges built-ins to `BUILTINS`, a route-table-to-spec check, and live `/bridges` + `/bridges/capabilities` probes.
- `CHANGELOG.md` Round 420 (the merged #882 security pass took Round 419), `labs/TASKS.md` row, `AGENTS.md` discovery entry, and regenerated `web/home/src/generated/{stats,changelog}.json`.

## What could not be unified

- **Owner release sheet vs operations pages.** `release/v0.8.6-owner-steps.md` repeats copy-paste commands from `release-checklist.md`/`release-signing.md`; it is a standalone sheet, so the full verifier ladder is now identical in all three rather than linked from one.
- **Dashboard route list.** `docs/reference/dashboard.md` and `docs/dashboard/modules.md` both list routes because the modules page carries per-module read/write/help detail; the overview links to both.
- **CLI cards vs full CLI table.** `bin/help.js` cards remain a concise local summary beside `docs/reference/cli.md`; they are not generated from one table. Individual bins keep their own usage strings.
- **Error codes outside `CODES`.** The bundle/horcrux-shard codes are documented in a manual table in `errors.md` instead of `lib/error.js` status tables because this lane leaves `lib/` alone.
- **Escrow rule in two places.** `rest-api.md` prose and the OpenAPI path descriptions both state the `/bridges` budget rule; the spec is the machine contract and the page is the operator text.
- **README quick notes.** README stays a standalone npm landing page with short setup/env notes duplicated from docs, because it ships alone in the tarball.

## Left for later

- `lib/error.js` `CODES`/status entries for `E_BUNDLE*` and `E_HORCRUX_SHARD*` (they currently map to 500 through `httpStatusFor`); `lib/` was not touched.
- The 19 terse error rows pinned by older tests; they need `lib/` edits and were left alone.
- Release tag, publish, Docker build/run, and attestation checks are owner/CI steps and were not run here.
- The full sweep of all 118 sub-verb `--help` pairs was not rerun after the dispatcher change; the dispatcher now maps any `--help`/`-h` argument to the bin's top-level help, verified on 12 sampled pairs and pinned for all 32 bins that used to refuse or ignore sub-verb `--help`.

## Checks run

- `npm run lint:docs` (style, links, frontmatter, nav, language, truthfulness): PASS (232 files).
- `npm run lint:coverage`: PASS (140 documented + 6 dispositioned CLI bins, 354 MCP tools, dashboard coverage).
- `npm run lint:home` (stats up to date, 1035 tests), `npm run lint:changelog` (generated json in sync), `npm run lint:task-ids` (262 rows, highest T1262), `npm run struct:check`: PASS.
- Focused suites: `tests/docs-final-cleanup.test.js` 6/6, `tests/docs-cli-command-coverage.test.js` 6/6, `tests/rest-faces.test.js` 16/16, `tests/docs-final-truth.test.js` 8/8, `tests/docs-truthfulness.test.js` 24/24, `tests/cli-help-gaps.test.js` 12/12, `tests/cli-flag-truth.test.js` 11/11, `tests/bridges-door.test.js` 19/19, `tests/redteam-bridges-budget.test.js` 4/4, `tests/release-dir-verify.test.js` 19/19, `tests/error-surface.test.js` 12/12, `tests/cli-refusal-census.test.js` 5/5, `tests/wave-v22-bad-input.test.js` 7/7, `tests/wave-v21-package-docker.test.js` 4/4, `tests/crypto-inventory.test.js` 17/17, `tests/lock-observability.test.js` 23/23, `tests/audit-round32-leasestatus.test.js` 5/5, plus horcrux/read-only help pins.
- Tarball: `npm pack` 942 entries (6,620,999 packed, 19,390,025 unpacked), `node tests/npm-tarball.test.js` 12/12, `node tests/package-integrity.test.js` 12/12.
- `node scripts/cadence.js` on the branch commit range (task key + CHANGELOG + AGENTS rules).
