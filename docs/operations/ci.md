---
version: 0.8.6
permalink: /operations/ci
layout: default
title: CI
description: The CI pipeline - what every PR runs, and how to reproduce it locally.
nav_order: 62
---
# CI

Continuous integration for Vant.

```text
┌─────────────────────────────────────────────────┐
│              CI Pipeline                         │
│                                                  │
│  push ──▶ lint ──▶ test ──▶ build ──▶ deploy    │
│              ↓         ↓       ↓       ↓          │
│           [fail]    [fail]  [fail]  [main]     │
└─────────────────────────────────────────────────┘
```

---

## GitHub Actions

Vant uses GitHub Actions for CI.

### Workflows

| Workflow | Trigger | Jobs | Status |
|----------|---------|------|--------|
| test.yml | push (main, staging, agent-* and axolotl), pull_request (main, staging, axolotl), weekly schedule, manual | `ci` (tests, security checks, validation) + `crashtest` (the contract battery) | Required |
| docs.yml | push to main, staging, axolotl; manual | Thin caller of the family docs lane (`dhaupin/freestruct` docs-lane.yml @ SHA): builds the Jekyll docs, runs the pinned freestruct + pagefind layers, and deploys to GitHub Pages (main only; the lane gates the deploy) | Auto |
| docker.yml | push to main, tags | Build and push container image | Auto |

CI keeps Actions minutes low: the `ci` job runs tests, security checks, and validation in one job, and the separate `crashtest` job runs the contract battery (`node tests/ci-crashtest-gate.js`) so the two verdicts stay independent. Concurrency is set to `cancel-in-progress`, so a new push cancels the stale run on the same branch or PR instead of queueing behind it. The trigger list follows the branch slate: the staging-rule canon made `staging` the permanent integration branch and retired `develop`, and pushes to `axolotl` are covered because batch passes land there before any PR exists. PR CI keys on the PR's **base** (`main`, `staging`, `axolotl`) - never the head - so every PR into `axolotl` gates, whatever its head branch is called. The old list stopped at `[main, staging]` deliberately: CI was slow then and the minutes were not worth spending on axolotl PRs. CI is fast now, so the gate is back on for all of them.

### Test Workflow

The embedded copy below is the SHAPE (steps compressed, comments trimmed) - the canon lives in `.github/workflows/test.yml` and this page never overrides it:

```yaml
# .github/workflows/test.yml
name: VANT CI

on:
  workflow_dispatch:
  push:
    # The staging rule (poststruct#32's canon, adopted vant-wide):
    # staging is the PERMANENT integration branch. `develop` no longer
    # rides the list; `axolotl` is covered so batch passes never ship
    # ungated.
    branches: [main, staging, 'agent-*', axolotl]
  pull_request:
    branches: [main, staging, axolotl]
  schedule:
    - cron: '0 0 * * 0'

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  ci:
    runs-on: ubuntu-latest
    timeout-minutes: 12
    steps:
      # checkout+setup-node@v5 (pinned SHAs in the file), node 22, npm ci
      - name: Security checks (tokens + scoped audit)
        run: |
          ! grep -rE "ghp_[a-zA-Z0-9]{36}" . --include="*.js"
          npm audit --omit=dev --audit-level=high   # dev-only lang rides the eyestruct chain
      - name: Run tests
        run: |
          node -e "console.log('vant', require('./package.json').version)"
          node tests/ci.js
          node tests/runner.js
      - name: Eyes gate (eyestruct@1.5 visual ledger, browserless)
        run: npx eyestruct gate
      - name: Packs deep lint (packstruct@1)
        run: npm run packs:lint
      - name: Packs conformance audit (ALLOWED-pinned)
        run: npm run packs:audit
      - name: Surface consistency (no phantom endpoints, links, community doors)
        run: npm run lint:surface
      - name: web/home gate (links, fiction, stat truth)
        run: npm run lint:home
      - name: web/home config pin suite (vitest)
        run: npm ci --prefix web/home && npm --prefix web/home run test:run
      - name: Poststruct audit (the baked-HTML shipped contract)
        run: npm run build:home && npx poststruct audit web/home/dist --json
      - name: govstruct identity gate (lint/check/surface/doctor, offline)
        run: npx govstruct lint && npx govstruct check && npx govstruct surface --verify && npx govstruct doctor
      - name: Dependency ledger census (depstruct - the never-add-deps law)
        run: |
          npm run lint:deps
          node scripts/audit-deps.js --probe jsqr
          node scripts/audit-deps.js --probe crashtest
      - name: changelog parity gate
        run: npm run lint:changelog
      - name: Fiction signatures (wrong-claims regression gate)
        run: npm run lint:claims
      - name: Language gate (prose is English-only)
        run: node scripts/check-language.js
      - name: Docs truthfulness gate (doc promises resolve to real tree)
        run: node scripts/check-docs-truthfulness.js
      - name: Pass-ledger open-items gate
        run: npm run ledger:gate
      - name: Run standalone suites
        run: node tests/run-all.js

  # The SECOND job of the same workflow, independent of ci: the contract
  # battery rides the INSTALLED crashtest package (no clone step).
  crashtest:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Install dependencies
        run: npm ci
      - name: Determinism preflight (the no-wall-clock law, flat-greps pack sources)
        run: npx crashtest lint-determinism
      - name: Crashtest gate (contract table + real-harness run root)
        run: node tests/ci-crashtest-gate.js
```

---

## Run Locally

### Install Dependencies

```bash
npm install
```

### Run Tests

The runner surface is documented ONCE, on [Testing](/vant/operations/testing) - the smoke test, the component runner, the full suite wall, and running one suite. CI runs `node tests/ci.js` + `node tests/runner.js` plus every standalone suite via `node tests/run-all.js`; reproducing CI means running those three shapes locally.

### Lint

```bash
# Full lint
npm run lint

# Fix auto-fixable
npm run lint:fix
```

There is no `npm run build` / `build:watch` - Vant is plain Node with no build step. The repo's other gates: `npm run lint:docs`, `npm run lint:surface`, `npm run lint:helpers`, `npm run lint:locks`.

---

## Pre-Commit Checks

Run before committing:

```bash
# Syntax check every lib, bin, and test file
npm run check

# Lint
npm run lint

# Smoke tests
npm test
```

---

## Branch protection is verified, not assumed

Every gate above depends on one repository setting: a red pull request cannot
merge, and an admin cannot push past it. No file in this tree can see that
setting, so `scripts/branch-protection.js` asks the API and answers one verdict
for each property.

| Property | It holds when |
|----------|---------------|
| `required-status-checks` | the required contexts cover `ci`, `sweep` and `crashtest` (a matrix job's `sweep (1)` counts) |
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

Exit codes: `0` every property holds, `1` at least one is off and is named,
`2` nothing was measured (no token, an HTTP error, an unreadable file). A `2`
is never a pass.

The check needs a repository admin token because that is what reading
protection requires. The `ci` job's own `contents: read` token cannot read it,
so this is an operator check, not a step the ordinary lane can run. `--from`
exists for that: save the answer once, grade it anywhere. The answer holds
settings, not secrets, so it is safe to keep beside a release record.

Run it after any repository settings change and before a release cut. It
records the setting; the setting is what enforces it.

**Named gap:** nothing runs this on a schedule yet. A scheduled job needs a
stored admin token, which this tree does not have. Until that arrives, the
check is an operator step, and this section is where that is written down.

---

## The security fast lane

A dependency fix driven by an advisory is not feature work, and it does not
queue behind it. Each `dependabot.yml` entry carries two groups: a routine
`version-updates` group (minor and patch together) and a `security-updates`
group that is scoped to advisories only.

| Everyday group | Fast-lane group | Covers |
|----------------|-----------------|--------|
| `npm-minor-patch` | `npm-security` | `/`, `/web/home`, `/web/dashboard`, `/web/relay`, `/docs` |
| - | `docker-security` | the image base |
| `github-actions` | `actions-security` | the SHA-pinned action refs |

**Why the weekly schedule does not slow a fix down.** Dependabot raises a
security update pull request when a fix is disclosed, independent of
`schedule.interval`, and `cooldown` applies to version updates only (Dependabot
options reference, read 2026-12-13). A per-group schedule is not expressible in
`dependabot.yml`, and this lane does not need one.

The queue rule is what makes it a lane rather than a label:

1. A reviewer adds the `security` label. Nothing creates it; the reviewer does.
2. The base is `axolotl`, like every other PR (`AGENTS.md`).
3. It is reviewed next, and merged within the fix target SECURITY.md states:
   30 days for Critical, 60 days for High.

| What | Where | Gated by |
|------|-------|----------|
| the two groups per entry | `.github/dependabot.yml` | `DEP-SECURITY-GROUP` in `scripts/ci-workflow-posture.js`, and `tests/dependabot-lane.test.js` |
| the queue rule and the two numbers | `CONTRIBUTING.md`, this page | `tests/security-fast-lane.test.js` (cross-file: a drift from `.github/SECURITY.md` fails) |
| the advisory clock | `npm run security:clock` | `tests/security-intake-clock.test.js` |
| the auto-merge lane and the eligibility rules | `.github/workflows/dependabot-automerge.yml`, `scripts/security-update-gate.js` | `tests/security-automerge.test.js` |
| the weekly advisory report | the `sla-report` job in `test.yml` | `scripts/cve-clock.js` |

**The merge itself.** `.github/workflows/dependabot-automerge.yml` runs after a
green `VANT CI` run and ENABLES auto-merge on an eligible advisory PR; GitHub
does the merge once the required checks pass, so the lane can never merge a red
tree. `scripts/security-update-gate.js` decides eligibility and refuses by name:
not Dependabot, not on `axolotl`, not `security`-labelled (and no OPEN advisory
state), a draft or a conflict, or a diff outside a manifest and its lockfile.
It uses `workflow_run` because a `pull_request` run from Dependabot gets a
read-only token, and it never checks out PR code.

**Named gaps.** Two settings are owner-side and no file here can verify them:
"Allow auto-merge" on the repository and a required-check set naming the wall
jobs. The workflow must also exist on the default branch, because `workflow_run`
runs that copy, so the lane goes live on promotion. Until then the gate reports
`AUTO-MERGE-UNAVAILABLE` and a maintainer merges - the documented manual step.
The weekly clock rides the `sla-report` job in `test.yml` (the weekly cron); it
grades the committed advisory ledger, and a row it cannot grade is a refusal,
not a pass.

---

## Troubleshooting

### Lint Errors

```bash
# See detailed errors
npm run lint 2>&1

# Check specific file
npx eslint path/to/file.js
```

---

## Related

- [Testing](/vant/operations/testing) - Test guide
- [Release](/vant/advanced/release) - Release process