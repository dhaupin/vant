# T1268-VANT-9BRTJ — the task list moves onto the @creadev.org/tasks slot store

**Branch:** `agent/t1265-tasks-slot-store` · **Base:** `axolotl` @ `33c05380` · **Package:** `@creadev.org/tasks@0.5.0` (pinned devDependency)

## What changed

| surface | before | after |
| --- | --- | --- |
| the rows | `labs/TASKS.md` (1,053 lines, one 3-column table) | `labs/tasks/{VANT,DOCS}.md` (6-column tables, one file per lane) |
| the pass record | `labs/TASKS.md` prose | `labs/tasks/log/2026-12-31.md` (46 pass entries, verbatim) |
| the index | none | `labs/tasks/README.md` (generated: `creadev-tasks index`) |
| the pointer | — | `labs/TASKS.md` (34 lines, points at the store) |
| the id family | serial `T<number>-<LANE>-<nonce>` | slot `T<slot>-<LANE>-<nonce>`, still reading serial |
| the gate | `npm run lint:task-ids` | that gate **plus** `npm run tasks:check` in CI |

## `labs/tasks/tasks.config.json`

```json
{ "id": { "family": "slot", "epoch": "2026-01-01", "numbers": "lane", "accepts": ["slot", "serial"] } }
```

The brief asked for `{"id":{"family":"slot","epoch":"2026-01-01"}}`. That config is right about what to MINT and wrong about what to READ, and `check --strict` proves it on the migrated store:

- `numbers` defaults to `global`, so `T1018-DOCS-ZFA0Q` and `T1018-VANT-R7WQZ` are reported as `number-collision`. Vant's history is per-lane; `"numbers": "lane"` states that.
- `family: slot` alone reports `undeclared-family` for the 264 serial keys, with a deadline ("add `serial` to `id.accepts` before 2027-06-01, when the tolerance ends and those rows stop reading"). `"accepts": ["slot","serial"]` is that declaration, made now rather than at the deadline.

Both knobs describe the history, not the future: the store still mints `slot`, so two agents in two clones cannot mint the same key. Remove `accepts`/`numbers` only when the serial rows are gone.

## The migration, with receipts

```
creadev-tasks migrate labs/TASKS.md --out labs/tasks --date 2026-12-31
  -> wrote DOCS.md, VANT.md, log/2026-12-31.md
  -> migrated 3 lane(s), 46 log entr(ies)
```

| check | result |
| --- | --- |
| rows in, rows out | 265 in, 265 out (263 VANT + 2 DOCS) |
| status mapping | `landed` → `done` (168), `open`/`planned` → `todo` (97) |
| open-item census | 14 markers before, 14 after (`labs/open-items.snapshot.json` restamped) |
| pass entries | 46, in order, newest first |
| `creadev-tasks check labs/tasks --strict` | `PASS (266 task(s), 98 open, 0 error(s))` after this lane's row was added |

Every row's status was diffed against the source table: one mismatch, `T1014-VANT-LK4RM` → `T1014-VANT-JK4RM` (below).

### Three source defects the old gate could not see

1. **A literal `|` inside a table cell** (`T1056`, `T1057`, `T1197`) split the row, so the status column was eaten and the migration recorded them as `todo`. `T1056` also lost its title tail. All three are `landed` in the source and are `done` here, with the titles rebuilt (the `|` became `or`/`/`).
2. **`T1129-VANT-Q6996`** was `open`; its neighbour `T1053-VANT-JB8QR` carried `landed; D11 in tests/dependabot-lane.test.js ...` in the status cell. `T1129` is `todo`, and the D11 sentence moved into `T1053`'s title, which is `done`.
3. **`T1014-VANT-LK4RM` is not a valid key**: `LK4RM` contains `L`, which the Crockford alphabet excludes (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`). The old table regex silently skipped the row (it never matched, so it was never checked), which is why `lint:task-ids` stayed green. The row is carried as `T1014-VANT-JK4RM` (`L`→`J`, same base and meaning). Nothing outside `labs/TASKS.md` cited the old string (`grep -rn` across the tree), the log entry records both, and `git log -S T1014-VANT-LK4RM` still finds the history.

## The wiring (what else had to learn the new shape)

- **`scripts/task-ids.js`** — `TASK_STORE = 'labs/tasks'`; `collectLocal()` reads the pointer **plus** every `labs/tasks/*.md` except the generated `README.md` (reading the index would report every key twice). Rows carry the file they came from, and every finding now says `labs/tasks/VANT.md:63` instead of a bare line number. `TASK_STORE` is exported; `next`/`used`/`check` all inherit the store read.
- **`lib/pass-ledger.js`** — a ledger is a FILE (`labs/MEM.md`) or a DIRECTORY of dated files (`labs/tasks/log`). `_ledgerFiles()` sorts newest-first so `passes()` keeps its newest-first contract; `openItems()` ids are `<day>.md:<line>`; `ledgersReadable()` asks whether any file actually reads (the old `existsSync` on a directory would have been true even if empty). `formatPassEntry` still writes nothing.
- **`packs/public/vant-pass-ledger/index.mjs`** — the write-proof leg hashes one real ledger file; when `LEDGERS.tasks` is a directory it picks the newest dated file, and only a foreign run root synthesizes one.
- **`lib/resume.js`** — the `tasks` re-derivation line is `creadev-tasks list labs/tasks --status todo`.
- **`scripts/check-fiction-signatures.js`** — `labs/tasks/log/**` is exempt for the same reason `labs/TASKS.md` was: the pass record quotes the fiction it fixes.
- **`scripts/open-items-gate.js`** — header prose only; the census itself is unchanged.
- **CI** — a `Task store` step (`npm run tasks:check`) before the existing `Task keys` step.
- **`scripts/audit-deps.js`** — a ledger row for `@creadev.org/tasks` (lane `ci`, MIT, 423 KB, alternatives, review clock 2026-12-31 → 2027-06-28).

## The package bug this workaround exists for

`@creadev.org/tasks@0.5.0` ships a bin (`creadev-tasks` → `dist/cli.js`) whose `invokedDirectly()` test is `/cli\.(js|ts)$/` against `process.argv[1]`. npm installs the bin as a **symlink**, and `argv[1]` is the path as typed, so the global/npx invocation runs nothing and exits 0 with no output:

```
$ creadev-tasks --help      # exit 0, nothing printed
$ /path/to/dist/cli.js --help
creadev-tasks - the task store from a shell
```

That is a gate that cannot fail, so `npm run tasks` resolves the real path (`node node_modules/@creadev.org/tasks/dist/cli.js`) and the CI step carries a comment saying not to "simplify" it back to `npx`. The same applies to `npx @creadev.org/tasks@0.5.0` - it is not used anywhere in this repo. Worth reporting upstream.

## How to work in the store

```sh
K=$(npm run --silent tasks -- mint --lane VANT --owner <you>)
npm run tasks -- claim "$K" --owner <you>
npm run tasks -- add --lane VANT --key "$K" --title "..." --status "in progress"
npm run tasks -- list --status todo
npm run tasks -- check labs/tasks --strict
npm run tasks -- log --title "..." --body "..."        # dated session note
```

## Verification

| gate | result |
| --- | --- |
| `creadev-tasks check labs/tasks --strict` | PASS — 266 tasks, 98 open, 0 errors |
| `npm run lint:task-ids` | PASS — 266 key rows, highest T1265 |
| `npm run ledger:gate` | PASS — 14 open items, drift zero |
| `node tests/task-ids.test.js` | 55 passed (K9.1-K9.8 new) |
| `node tests/pass-ledger.test.js` | ALL PASS (2 new pins) |
| `npm run lint:deps` | PASS — 18 deps, all ledgered |
| `npm run lint:changelog` | PASS (feed regenerated) |
| `check-docs-style` / `check-docs-links` | PASS (232 files) |
| `lint:workflow-injection` / `-permissions` / `lint:action-pins` | PASS |
| `check-fiction-signatures` | PASS (19,691 files) |

## Rollback

`git revert` the merge commit restores `labs/TASKS.md` and deletes `labs/tasks/`; the devDependency and the CI step go with it. Nothing outside `labs/` stores task state, so a revert cannot strand a key: `scripts/task-ids.js` reads `labs/TASKS.md` again the moment the store directory is gone (K9.8 pins that shape).

## Known limits

- `@creadev.org/tasks` 0.5.0's `check` tolerates the serial family until **2027-06-01** (its own message). The `accepts` declaration above is what keeps the rows readable past that; if the package's tolerance and its `accepts` support ever disagree, the strict check will say so first.
- The store is a markdown directory, so a lane file and a doc that links to `labs/TASKS.md` can disagree about where a row lives. `docs/reference/task-ids.md` and the FAQ now point at the store; a stale link is a `check-docs-links` finding.
- `labs/tasks/README.md` is generated - `creadev-tasks index` rewrites it. Editing it by hand is lost work.
