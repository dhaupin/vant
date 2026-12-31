# T1258-VANT-KCQ36 - final 0.8.6 docs cleanup

Branch: `vant/t1258-vant-kcq36-docs-final` (against `axolotl` at `63dbc0718`).
Version: `0.8.6` (unchanged; no tag, publish or release workflow run).

## What changed

- Accuracy against 0.8.6 for failure recovery, store faults, file modes, export paths, horcrux files, write batching and locks, and release directory checks: `docs/operations/{storage,health,locks,backups,restore-verification,runbook-brain-corruption,runbook-key-loss,brain-integrity,release,release-checklist,release-signing,docker-hardening}.md`, `docs/reference/{locks,storage,errors}.md`, `docs/memory/{horcrux,memory-store,state-spine,stego}.md`, `docs/security/{horcrux,crypto-export,encryption,history-paths}.md`, `docs/advanced/{audit,release}.md`, `release/*.md`, `bin/{horcrux,export,transform}.js`, `scripts/{release-dir-verify,verify-backup}.js`.
- Help and error truth: `lib/error.js` has 173 `DOOR_MESSAGES` rows and a 175-row `EXPLANATIONS` catalogue; `docs/reference/errors.md` covers all 175 codes; `bin/error.js` reads `EXPLANATIONS` only and prints description + HTTP status for `error code`. Fixed `succession status`, `compress` flags before input, `bump` and `docs-build` refusals, `config get/set/list --help`, `health`/`snapshot` help, horcrux flag-value parsing, prompt-template remedy.
- Web copy and duplicated notes: `README.md`, `docs/index.md`, `docs/getting-started/*.md`, `docs/essential/{boot,onboard}.md`, `web/home/src/**`; removed duplicate troubleshooting table, dashboard walkthrough, stale release sections and the stray `AUDIT.md`.
- New checks: `tests/docs-cli-command-coverage.test.js` (233 files, 1,893 invocations: documented commands/flags exist and every routed command has a fenced example); `tests/docs-final-truth.test.js` (CLI behavior and all-code error coverage); `tests/release-dir-verify.test.js` R16-R17; `scripts/check-docs-truthfulness.js` reads quoted COMMANDS keys and inline commands.

## Checks run

- `npm run lint:docs` (style, links, frontmatter, nav, language, truthfulness): PASS.
- `npm run lint:coverage`: PASS (140 documented + 6 dispositioned CLI bins, 354 MCP tools).
- `npm run lint:home`, `npm run lint:changelog`: PASS after regenerating `web/home/src/generated/{stats,changelog}.json` and validating SBOM/changelog parity.
- Focused suites: docs truthfulness 24/24, docs CLI command coverage 6/6, release-dir-verify 19/19, error 19/19, error-status-table 13/13, status-result 32/32, lib-status-table 20/20, door-error-honesty 6/6, cli-help-gaps 12/12, cli-flag-truth 11/11, wave-v22-bad-input 7/7, cli-refusal-census 5/5, redteam-cli-stack 58/58, horcrux/backup/crypto suites, web/home 19 files/193 tests.
- Scratch command sweep: 233 docs/README files, 1,903 command occurrences, 645 runnable in isolated `/tmp` folders; help: 154/154 top-level verbs `--help` and `vant help <verb>` exit 0; 103/345 subcommand `--help` pairs still need help handling.

## Open items for the owner

- 103 subcommand `--help` pairs still refuse or ignore `--help` (top-level help is complete).
- `vant horcrux drill` fails on a fresh encrypted scratch (restore child capability and landed comparison).
- The JSON horcrux fallback writes plaintext and ignores the password.
- `vant docs-build` stamps the checkout docs when run from another directory.
- 19 terse error rows remain pinned by older tests.
- No tag, publish or version bump was run; Docker build/run and network checks were not run in this sandbox.
