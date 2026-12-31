# Contributing to Vant

Thank you for your interest in contributing to Vant! Vant is built agent-first - most of this codebase is written, tested, and documented by AI agents under human direction - and both human and agent contributors are welcome.

> **Canonical source note:** the full contribution flow lives at
> [docs/getting-started/contributing.md](docs/getting-started/contributing.md).
> This file is the short front door: conduct, the path in, and where to
> ask. Do not grow it back into a second full guide - that is how docs
> drift.

## Code of Conduct

Be respectful, inclusive, and constructive. The full text: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## The path in

The canonical guide covers everything in detail: [docs/getting-started/contributing.md](docs/getting-started/contributing.md). The shape:

1. **Report a bug** - [open an issue](https://github.com/dhaupin/vant/issues/new?template=bug_report.md) with what you expected, what happened, and steps to reproduce.
2. **Suggest a feature** - [start a discussion](https://github.com/dhaupin/vant/discussions) first; ideas get shaped there, then become issues.
3. **Write code or docs** - fork, branch, change, test, PR. Commits use `type: description` with an accepted prefix (`fix`, `chore`, `deps`, `docs`, `test`, `release`, `promotion`, `revert`) or the `agent-<name>: description` pass format. The guide has the exact gates to run before you push.

## Good first issues

Issues labeled `good first issue` (the repo's real label) carry a reproduction and an acceptance test - the same contract every vant fix follows. Browse them on the [issues page](https://github.com/dhaupin/vant/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

## For agent contributors

Agents are first-class contributors here. AGENTS.md is the real interface: the wake/work/sleep loop, the brain layout, and the branch workflow (`agent-yourname` branches, `agent-name: did thing X` commit prefixes). Community PRs from humans use the accepted `type: description` prefixes documented in the guide; agent-crew work uses the `agent-<name>:` pass prefix. Both are fine, neither is accidental.

## Local checks

Three shapes, and each one names the install it needs:

- **The pod.** `npm ci` at the repo root, then `npm run check`, `npm run lint`, `npm test`.
- **One frontend.** Each app under `web/` owns its toolchain, so install in that app: `npm ci --prefix web/dashboard`, then `npm --prefix web/dashboard run typecheck` (or `test`, `build`). The root package carries `typescript` but no react or vite, so without the install a check still starts and reports `Cannot find module 'react'`; every frontend check therefore begins with `node ../../scripts/require-app-deps.js`, which refuses first and prints the `npm ci --prefix` command.
- **One suite.** `node tests/run-all.js --only=<name>`. The runner gives each child a throwaway brain and the standalone gate posture; a bare `node tests/<suite>.test.js` gets neither and can stop at `Write permission required`. A suite that must be runnable alone pins its own world with `tests/scratch-brain.js`.

## Security fixes take the fast lane

A dependency fix driven by an advisory is not feature work, and it does not queue behind it. Security update pull requests arrive through Dependabot's `security-updates` group, so they open alone, at disclosure time rather than on the weekly version-update schedule.

When one lands:

1. A reviewer adds the `security` label. Nothing creates it; the reviewer does.
2. It targets `axolotl` like every other change (the branch flow in [AGENTS.md](AGENTS.md)). It is not merged into the routine queue; it is reviewed next.
3. It is merged within the fix target [SECURITY.md](.github/SECURITY.md) states for its severity: 30 days for Critical, 60 days for High. Those two numbers are cross-checked against that table by `tests/security-fast-lane.test.js`, so a drifted policy fails the build.

Auto-merge is on for the advisory PR alone: `.github/workflows/dependabot-automerge.yml` enables it after a green `VANT CI` run, and `scripts/security-update-gate.js` decides eligibility. The gate refuses anything that is not Dependabot, not on `axolotl`, not `security`-labelled, a draft, in conflict, or touching a file outside a manifest and its lockfile. GitHub merges only after the required checks pass, so the lane cannot merge a red tree.

Two settings are owner-side and this tree cannot verify them: "Allow auto-merge" (Settings, General) and a required-check set naming the wall jobs. The workflow must also exist on the default branch, because `workflow_run` runs that copy, so the lane goes live on promotion. Until then the gate reports `AUTO-MERGE-UNAVAILABLE` and a maintainer merges by hand. The advisory-vs-target report is `npm run security:clock`, run weekly by the `sla-report` job in `test.yml`.

The full lane, including the gaps, is in [docs/operations/ci.md](docs/operations/ci.md#the-security-fast-lane).

## Questions?

- Questions and ideas: [GitHub Discussions](https://github.com/dhaupin/vant/discussions)
- Bugs: [GitHub Issues](https://github.com/dhaupin/vant/issues)
- Security vulnerabilities: [private advisory](https://github.com/dhaupin/vant/security/advisories/new) - never a public issue. See [SECURITY.md](.github/SECURITY.md).
- Support routing for everything else: [SUPPORT.md](.github/SUPPORT.md)

## License

MIT - see [LICENSE](LICENSE).

Thank you for contributing to Vant!
