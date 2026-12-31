# Vant Labs — task list

**This file is a pointer. The task list lives in [`labs/tasks/`](tasks/).**

| what | where |
| --- | --- |
| open + done work, one file per lane | [`labs/tasks/VANT.md`](tasks/VANT.md), [`labs/tasks/DOCS.md`](tasks/DOCS.md) |
| the generated index (lane counts) | [`labs/tasks/README.md`](tasks/README.md) |
| session notes, dated and append-only | [`labs/tasks/log/`](tasks/log/) |
| which id family the store mints | [`labs/tasks/tasks.config.json`](tasks/tasks.config.json) |
| pre-pass-170 history (kept verbatim) | [`labs/TASKS-ARCHIVE.md`](TASKS-ARCHIVE.md) |

The store is [`@creadev.org/tasks`](https://www.npmjs.com/package/@creadev.org/tasks) (CLI `creadev-tasks`).
It is a directory of markdown tables rather than one file, so two branches that
touch different lanes never conflict on the same lines.

```sh
npm run tasks -- check labs/tasks --strict      # what CI runs
npm run tasks -- list --status todo             # what is open
npm run tasks -- next --lane VANT               # what can start now
```

Every new unit of work gets a key before its branch starts, and the key goes in
the branch name, the PR title and the report file:

```sh
K=$(npm run --silent tasks -- mint --lane VANT --owner <you>)
git switch -c "agent/$(echo "$K" | tr 'A-Z' 'a-z')"
npm run tasks -- add --lane VANT --key "$K" --title "..." --status "in progress"
```

`AGENTS.md` ("Task Keys") states the rules; `docs/reference/task-ids.md` states
the grammar and the vant deviations. The 2026-12-31 migration of this file into
the store is recorded in [`labs/tasks/log/2026-12-31.md`](tasks/log/2026-12-31.md).
