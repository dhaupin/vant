# Surface gap census (2026-12-04)

What the surface gates already prove, what they never looked at, and what this pass did about it. Measured on `axolotl` at `553c5841`.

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

- **Two documented commands the dispatcher refuses.** `bin/audit-ledger.js` and `bin/events.js` each document `vant audit-ledger …` / `vant events …` in their own headers, and `docs/reference/cli.md` shows them, but `bin/vant.js`'s COMMANDS table has no row for either: the verb answers `Unknown command` and exits 1. The fix is one line each (`'audit-ledger': 'audit-ledger.js',` and `events: 'events.js',`). Surface section 8 now requires a route rather than a file, with these two named in an explicit `ROUTE_GAP` disposition that carries the exact patch, so a third unreachable command fails CI and these two are deletable the moment they are routed.
- **`vant sudo run|enable|disable` are print-only stubs.** `run` prints `Running with sudo: <cmd>` and executes nothing; `enable`/`disable` print `Enabling sudo...` / `Disabling sudo...` and touch no state. `bin/sudo.js`'s help advertises `run` as "Run command with sudo". That is a code decision (wire them to `lib/shell` + `lib/sudo.escalate`, or retire the verbs), not a help-string edit; the CLI reference no longer presents `run` as the escalation path.
- **The front-door banner lists 100 of 136 routed commands.** `vant --help` (and bare `vant`) prints `bin/vant.js`'s curated banner, which omits 36 routed verbs — `traveler`, `relay`, `carrier`, `secret`, `backup`, `webhook`, `play`, `mesh`, `org`, `trace`, `forum`, `git-branch` among them — and it offers no pointer to the complete list: its own `vant help` row reads "Show help (this message)", which is circular. Two one-line fixes live in `bin/vant.js` (a pointer line, and the banner is a curated front door by design), so the call is the dispatcher owner's.

## Gates added

`scripts/check-surface-consistency.js`, three changes, all in the claims registry that already owned this surface:

1. **Section 8 tightened** — a documented `vant <verb>` must be *routed* in `bin/vant.js` (quoted keys included), not merely backed by a file. Two known gaps are dispositioned by name with their patches (`ROUTE_GAP`).
2. **Section 10, help registry** — every verb in the dispatcher's COMMANDS table must have a row in `bin/help.js`. A routed verb that cannot answer `vant help <verb>` fails the gate.
3. **Section 11, flag registry** — every command-shaped `vant <verb> --flag` in `docs/**` must appear in the bin that verb resolves to (through the dispatcher's own table, so an alias is graded against the bin it runs), with a small global-flag allowlist for the dispatcher's own `--brain` / `--help` / `--version`. Prose mentions are excluded by the command-shaped filter, so a sentence that happens to name a flag is never misattributed.

Negative controls run before trusting the green: a fake `vant health --totally-bogus-flag` claim fails section 11; deleting a help row fails section 10; removing the `audit-ledger` disposition fails section 8 with the file-exists-but-never-routed message. All three restored, gate green.

After the fixes the censuses read zero: 0 documented flags absent from their bin, 0 routed verbs without a help row, 0 unrouted documented verbs outside the two dispositioned.
