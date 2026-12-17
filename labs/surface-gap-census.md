# Surface gap census (2026-12-04)

What the surface gates already prove, what they never looked at, and what this pass did about it. Measured on `axolotl` at `553c5841`. **Historical snapshot:** resolved items are marked inline as of the 2026-12-16 review; everything else is the pass-553c5841 measurement.

## What was green before, and what it means

Five gates cover the public surface, and every one of them passed before this pass: `lint:coverage` (356 MCP tools documented + registered; 131 CLI bins documented + 6 dispositioned = 137), `lint:surface` (claims resolve), `lint:docs` (style, links, frontmatter, language, truthfulness), `lint:helpers` (no throwaway helpers, bin status fields truthful) and `lint:changelog`.

Green here means *a name resolves*, not *a behaviour works*. Both of this pass's findings live in that gap.

- **The flag blind spot.** `check-cli-coverage.js` asks whether a bin is *mentioned* anywhere in `docs/reference/cli.md`; `check-surface-consistency.js` section 8 asks whether `vant <verb>` resolves to a bin file or a dispatcher route; `check-docs-truthfulness.js` accepts a bin file's existence as the verb's proof. None of them reads a **flag**. 279 command-shaped `vant <verb> --flag` references across `docs/**` were never compared against the code that would have to honour them.
- **The help blind spot.** `bin/help.js` is the per-command help door (`vant help <verb>`). Nothing asserted that a routed verb had a row there, and a missing row did not error — it silently printed the full 120-line list, so asking for a command's usage answered with every command's name.

## Fixed

**Eight documented flags that no bin implements.** The census (command-shaped lines only: a fenced command line, or the first cell of a table row) compared all 279 references against the bin each verb resolves to; 8 named a flag that bin never mentions — 7 in the CLI reference, 1 in the security page.

| doc line | documented | real |
|---|---|---|
| `cli.md:292` | `vant cache --clear` | `vant cache clear` (a subcommand; `--clear` exits 2) |
| `cli.md:446` | `vant encrypt --encrypt file.txt` | `vant encrypt encrypt <data>` |
| `cli.md:447` | `vant encrypt --decrypt file.enc` | `vant encrypt decrypt <data>` |
| `cli.md:448` | `vant encrypt --keygen` | `vant encrypt key` |
| `cli.md:453` | `vant sudo --elevate` | `vant sudo template apply <name> [taskId]` |
| `cli.md:454` | `vant sudo --status` | `vant sudo status` |
| `cli.md:455` | `vant sudo --revoke` | the MCP tool `sudo_revoke` (no shell flag exists) |

`docs/security/index.md:32` carried the same `vant sudo --status` claim. The `encrypt` block was doubly wrong: it showed files (`file.txt`, `file.enc`) where the CLI takes the data itself as an argument.

**Fourteen routed verbs with no help row.** `play`, `relay`, `traveler`, `carrier`, `era`, `keys`, `notices`, `universe`, `scenario`, `export`, `trace`, `tempo`, `leisure`, `guest` were all reachable as `vant <verb>` and all missing from `bin/help.js`, so `vant help <verb>` printed the whole list instead. Each now has a row whose usage line is taken from that bin's own header — nothing invented.

**The silent fallback itself.** `vant help travler` (a typo) printed every command instead of saying the name was wrong. It now names the unknown verb and points at `vant help` and `vant <verb> --help`.

## Reported, not fixed (out of this lane)

- **Two documented commands the dispatcher refuses — RESOLVED (2026-12-16).** `bin/vant.js` now routes `'audit-ledger': 'audit-ledger.js'` and `events: 'events.js'`; both answer `--help` with exit 0. The old `ROUTE_GAP` disposition in `scripts/check-surface-consistency.js` is now stale and should be removed in that lane.
- **`vant sudo run|enable|disable` are print-only stubs — RESOLVED (2026-12-16).** `bin/sudo.js` now refuses `enable`/`disable` with exit 2 and explains that sudo is a per-task scope; `run` delegates to `bin/shell.js exec` through the shell gate. The CLI reference no longer presents `run` as the escalation path.
- **The front-door banner lists 100 of 136 routed commands — RESOLVED (2026-12-16).** The banner now lists omitted verbs under "Also routed" and points at `vant help <verb>` and `docs/reference/cli.md`.

## Gates added

`scripts/check-surface-consistency.js`, three changes, all in the claims registry that already owned this surface:

1. **Section 8 tightened** — a documented `vant <verb>` must be *routed* in `bin/vant.js` (quoted keys included), not merely backed by a file. Two known gaps are dispositioned by name with their patches (`ROUTE_GAP`).
2. **Section 10, help registry** — every verb in the dispatcher's COMMANDS table must have a row in `bin/help.js`. A routed verb that cannot answer `vant help <verb>` fails the gate.
3. **Section 11, flag registry** — every command-shaped `vant <verb> --flag` in `docs/**` must appear in the bin that verb resolves to (through the dispatcher's own table, so an alias is graded against the bin it runs), with a small global-flag allowlist for the dispatcher's own `--brain` / `--help` / `--version`. Prose mentions are excluded by the command-shaped filter, so a sentence that happens to name a flag is never misattributed.

Negative controls run before trusting the green: a fake `vant health --totally-bogus-flag` claim fails section 11; deleting a help row fails section 10; removing the `audit-ledger` disposition fails section 8 with the file-exists-but-never-routed message. All three restored, gate green.

After the fixes the censuses read zero: 0 documented flags absent from their bin, 0 routed verbs without a help row, 0 unrouted documented verbs outside the two dispositioned.
