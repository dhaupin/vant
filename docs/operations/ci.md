---
version: 0.8.6
permalink: /operations/ci
layout: default
title: CI
description: The CI pipeline - what every PR runs, what each workflow does, and how to reproduce it locally.
nav_order: 62
---

# CI

Continuous integration for Vant.

```text
push or pull request
        |
        v
  test.yml lanes: ci, web-dashboard, web-relay, sweep, crashtest, and more
        |
        v
  docs.yml, docker.yml, release.yml handle their own triggers
```

## GitHub Actions

Vant uses GitHub Actions for CI. Files under `.github/workflows/` are the source of truth; this page describes their current shape.

### Workflows

| Workflow | Trigger | Jobs |
|----------|---------|------|
| `test.yml` | Push to `main`, `staging`, `agent-*`, and `axolotl`; PRs whose base is `main`, `staging`, or `axolotl`; weekly schedule; nightly crashtest schedule; manual | The gates, frontend checks, suite shards, node floor and ceiling lanes, crashtest lanes, leak and dev-dependency scans, reproducibility, and advisory report |
| `docs.yml` | Push and PRs for `docs/**` or the workflow file on `main`, `staging`, and `axolotl`; manual | Thin caller of `dhaupin/freestruct/.github/workflows/docs-lane.yml` at a pinned commit. Builds the Jekyll docs with pinned freestruct and pagefind versions. Deploys to GitHub Pages from `main` only |
| `docker.yml` | Push to `main`, `staging`, `axolotl`, `release/v0.8.2`, and `release/v0.8.4`, plus `v*` and `checkpoint-*` tags; PRs to `main`, `staging`, and `axolotl`; manual | `verify` builds and smokes the image, including the hardened boot check. `build` pushes eligible images and signs and verifies them with cosign and build provenance |
| `release.yml` | `v*` tag push; manual `publish` or `verify-only` dispatch | `publish`, `release`, and `verify`. See [Release](/vant/operations/release) |
| `staging-ff-sync.yml` | Push to `main`, branch deletion, and manual | Fast-forwards `staging` to `main` after a promotion and restores `staging` if it is missing |
| `dependabot-automerge.yml` | `workflow_run` for `VANT CI` | Enables auto-merge on eligible security advisory PRs after a green run. See the security fast lane below |
| `eyes-spot.yml` | Weekly schedule on Wednesday and manual | Visual spot capture lane |

### Test workflow lanes

`test.yml` splits work into independent jobs so wall time is a maximum, not a sum. The `ci` job, frontend jobs, and most gates run on normal pushes, PRs, and the weekly schedule. A schedule guard keeps the nightly crontab from running them.

| Job | What it does |
|-----|--------------|
| `ci` | Runs the main gate set: secret scan, dependency and structural scans, quarantine and mutation gates, coverage floor, property invariants, action pin and workflow checks, upgrade paths, smoke doors, eyes gate, packs lint and audit, surface consistency, home and dashboard checks, govstruct, dependency ledger, changelog parity, prestruct pins, fiction and language gates, docs truthfulness, version truth, lint, docs style/links/frontmatter/nav, coverage gates, and the open-items gate |
| `web-dashboard` | Installs and checks `web/dashboard`: typecheck, tests, and build. The install is per app (`npm ci --prefix web/dashboard`), never the root |
| `web-relay` | Installs and checks `web/relay`: typecheck, tests, and build. Same per-app install |
| `sweep` | Runs the suite wall (`tests/run-all.js`) as a sharded matrix. Observed suite baselines are restored per shard; failures and timeouts fail the job |
| `floor` | Runs the full wall on the oldest supported Node version on `main` pushes and the weekly schedule |
| `ceiling` | Runs the fast version-sensitive lane on the newest supported Node version on every push and PR |
| `ceiling-wall` | Runs the wider wall sample on the newest Node version on `main` pushes and the weekly schedule |
| `slow-timers` | Runs the four live-fire timer suites with real durations on the weekly schedule or manual dispatch |
| `crashtest` | Runs the attack packs on the real harness with the known-findings whitelist. The matrix runs `tests/ci-crashtest-gate.js --phase=b` over four shards |
| `crashtest-base` | Runs the contract half from the PR merge base so a PR cannot weaken its own grading; overlays the PR's `lib/`, `bin/`, and `web/` code onto the base tree |
| `crashtest-contract` | Runs the crashtest contract table |
| `crashtest-nightly-contract` | Runs the contract table on the nightly schedule |
| `crashtest-nightly` | Runs the full nightly crashtest fleet on the nightly schedule |
| `leak-scan` | Scans tracked files, history, and ignore coverage with `scripts/scan-leaks.js` |
| `audit-dev` | Runs the strict dev-chain census (`npm run audit:dev:strict`) and the new-dependency provenance check (`npm run audit:deps:provenance`, with no registry call when post-baseline deps are absent). It blocks on any dev advisory at or above moderate, and on a post-baseline dependency missing registry provenance, signature, or license match |
| `repro` | Runs `scripts/repro-build.js` and compares two clean pack digests |
| `sla-report` | Grades open advisories against the response targets on the weekly schedule |

The trigger list follows the staging rule. `staging` is the permanent integration branch; `axolotl` is the free-bird dev branch, so push CI covers it before a PR exists. PR CI keys on the PR's base branch (`main`, `staging`, or `axolotl`), never its head name. CI concurrency uses `cancel-in-progress`, so a new push cancels a stale run for the same branch or PR. Release runs serialize per ref and never cancel an in-flight cut.

The second schedule entry is the nightly crashtest fleet. Jobs without a schedule guard would wake on that event too, so each lane has its own guard. Keep it when you add a job.

## Run locally

### Install dependencies

```bash
npm ci
```

Use `npm ci`; the lockfile is authoritative.

### Run tests

Test commands live on [Testing](/vant/operations/testing). The main shapes are:

```bash
npm test
node tests/runner.js
node tests/run-all.js
node tests/ci.js
node tests/run-all.js --only=succession   # one suite, through the harness
```

Run a single suite through the runner rather than with a bare `node tests/<suite>.test.js`. The runner gives every child a throwaway brain (`VANT_BRAIN`) and the standalone gate posture (`VANT_GATE_STRICT=0`); a bare run gets neither, so a suite that writes brain state either edits your own brain or stops at `Write permission required` with no cause. A suite that has to be runnable on its own pins its world itself, with `tests/scratch-brain.js`.

The full CI gate set is long. The short local pre-commit set is `npm run check`, `npm run lint`, and `npm test`. For the docs and coverage gates:

```bash
npm run lint:docs
npm run lint:surface
npm run lint:coverage
npm run lint:helpers
npm run lint:locks
```

The Node pod has no build step. Each frontend has its own build, and each frontend owns its toolchain: install its dependencies first, in its own directory.

```bash
npm ci --prefix web/home        # then: npm run build:home
npm ci --prefix web/dashboard   # then: npm --prefix web/dashboard run build
npm ci --prefix web/relay       # then: npm --prefix web/relay run build
```

Every frontend check (`typecheck`, `test`, `build`) starts with `node ../kit/scripts/require-app-deps.js`, so a missing install stops with the exact `npm ci --prefix` command instead of a wall of `Cannot find module 'react'` errors. The root package carries `typescript`, so without that guard `tsc` still runs and the report reads as broken code rather than a missing install.

## Pre-commit checks

Run before committing:

```bash
# Syntax check every lib, bin, and test file
npm run check

# Lint
npm run lint

# Smoke tests
npm test
```

## Branch protection is verified, not assumed

Every gate above depends on one repository setting: a red pull request cannot merge, and an admin cannot push past it. No file here can see that setting, so `scripts/branch-protection.js` asks the API and answers one verdict per property.

| Property | It holds when |
|----------|---------------|
| `required-status-checks` | the required contexts cover `ci`, `sweep`, and `crashtest` (a matrix job's `sweep (1)` counts) |
| `required-reviews` | at least one approving review is required |
| `code-owner-review` | `require_code_owner_reviews` is on, so `.github/CODEOWNERS` gates the merge |
| `force-push` | `allow_force_pushes` is off |
| `linear-history` | `required_linear_history` is on |
| `admin-bypass` | `enforce_admins` is on, or the operator states the exception with `--allow-admin-bypass` |
| `codeowners-file` | a CODEOWNERS file exists at one of the known paths |

```bash
# with an admin token
GITHUB_TOKEN=... node scripts/branch-protection.js --repo dhaupin/vant --branch main

# offline, against a saved answer
node scripts/branch-protection.js --from protection.json --root .
```

Exit codes: `0` every property holds, `1` at least one is off and is named, `2` nothing was measured (no token, an HTTP error, or an unreadable file). A `2` is never a pass.

Reading protection needs a repository admin token. The `ci` job's own `contents: read` token cannot read it, so this is an operator check, not an ordinary lane step. `--from` exists for that: save the answer once and grade it anywhere. The answer holds settings, not secrets, so it is safe beside a release record.

Run it after any repository settings change and before a release cut. It records the setting; the setting enforces it.

**Named gap:** nothing runs this on a schedule yet. A scheduled job needs a stored admin token, which this tree does not have. Until that arrives, the check is an operator step.

## The security fast lane

A dependency fix driven by an advisory is not feature work, and it does not queue behind it. The npm and `github-actions` entries in `dependabot.yml` each carry two groups: a routine `version-updates` group and a `security-updates` group scoped to advisories only. The Docker entry carries only `docker-security`; its routine bumps still arrive ungrouped.

| Everyday group | Fast-lane group | Covers |
|----------------|-----------------|--------|
| `npm-minor-patch` | `npm-security` | `/`, `/web/home`, `/web/dashboard`, `/web/relay`, `/docs` |
| - | `docker-security` | the image base |
| `github-actions` | `actions-security` | the SHA-pinned action refs |

Dependabot raises a security update PR when a fix is disclosed, independent of the version-update schedule; cooldown applies to version updates only. The queue rule makes it a lane, not a label:

1. A reviewer adds the `security` label. Nothing creates it automatically.
2. The base is `axolotl`, like every other PR.
3. It is reviewed next and merged within the fix target that `.github/SECURITY.md` states: 30 days for Critical and 60 days for High.

| What | Where | Gated by |
|------|-------|----------|
| The two groups per entry | `.github/dependabot.yml` | `DEP-SECURITY-GROUP` in `scripts/ci-workflow-posture.js` and `tests/dependabot-lane.test.js` |
| The queue rule and response targets | `CONTRIBUTING.md` and this page | `tests/security-fast-lane.test.js`, which cross-checks `.github/SECURITY.md` |
| The advisory clock | `npm run security:clock` | `tests/security-intake-clock.test.js` |
| The auto-merge lane and eligibility rules | `.github/workflows/dependabot-automerge.yml` and `scripts/security-update-gate.js` | `tests/security-automerge.test.js` |
| The weekly advisory report | The `sla-report` job in `test.yml` | `scripts/cve-clock.js` |

The merge itself: `.github/workflows/dependabot-automerge.yml` runs after a green `VANT CI` run and enables auto-merge on an eligible advisory PR. GitHub performs the merge once the required checks pass, so the lane cannot merge a red tree. `scripts/security-update-gate.js` decides eligibility. It refuses by name when a PR is not from Dependabot, is not based on `axolotl`, or lacks the `security` label or an open advisory state. It also refuses a draft, a conflicting PR, or one touching files outside a manifest and its lockfile. The workflow uses `workflow_run` because a `pull_request` run from Dependabot gets a read-only token, and it never checks out PR code.

**Named gaps.** Two settings are owner-side and no file here can verify them: "Allow auto-merge" on the repository and a required-check set naming the wall jobs. The workflow must also exist on the default branch, because `workflow_run` runs that copy. Until then the gate reports `AUTO-MERGE-UNAVAILABLE` and a maintainer merges. The weekly clock rides the `sla-report` job in `test.yml`. It grades the committed advisory ledger; a row it cannot grade is a refusal, not a pass.

## Troubleshooting

### Lint errors

```bash
# See detailed errors
npm run lint 2>&1

# Check a specific file
npx eslint path/to/file.js
```

## Related

- [Testing](/vant/operations/testing) - test commands and the crashtest harness
- [Release](/vant/operations/release) - release process
- [Release Cache Policy](/vant/operations/release-cache) - why release lanes cache nothing
