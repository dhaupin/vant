---
version: 0.8.6
permalink: /security/workflow-permissions
layout: default
title: Workflow token permissions
description: Every workflow declares its token scope, and a write scope is allowed only where a named job needs it. This page states the rule, the seven workflows and the allowance list.
nav_order: 126
---

# Workflow token permissions

`GITHUB_TOKEN` is not scoped by the tree unless a workflow says so. GitHub sets
the default at the repository. A workflow with no `permissions:` block inherits
that default, and every step and every third-party action in it inherits the
same token. A compromised step then holds a token that can push to the default
branch.

The rule here: every workflow declares `permissions:`, and a `write` scope is
allowed only where a job needs it and the allowance list names why.

## What was measured

Read on the tree before this change: 3 of 6 workflows declared no block at all,
so the suite wall, the docker lane and the eyes lane ran with an unstated token
scope. The release ladder declared the write at the WORKFLOW level, so the
`publish` and `verify` jobs held `contents: write` and `id-token: write` while
only `release` writes contents and only `publish` needs the token.

| Workflow | Block before | Write before | Block after |
|---|---|---|---|
| `test.yml` | none | inherited, unstated | `contents: read` |
| `docker.yml` | none | inherited, unstated | `contents: read`; the `build` job adds `id-token` and `attestations` |
| `eyes-spot.yml` | none | inherited, unstated | `contents: read` |
| `release.yml` | workflow level | contents and id-token on every job | per job, see below |
| `docs.yml` | workflow level | pages and id-token | unchanged, see the allowance list |
| `staging-ff-sync.yml` | workflow level | contents | unchanged, see the allowance list |
| `dependabot-automerge.yml` | none (new lane, vant#615) | none | `contents: read`; the `gate` job adds `pull-requests: write` |

## The release ladder

The ladder is three jobs with three different needs. A job-level block replaces
the workflow block; it does not merge with it. That is why the ladder reads like
this:

```yaml
permissions:
  contents: read          # the default for every job in this workflow

jobs:
  publish:
    permissions:
      contents: read
      id-token: write     # npm trusted publishing mints the OIDC token here
      attestations: write # actions/attest-build-provenance writes the SLSA attestation
  release:
    permissions:
      contents: write     # creates the release object, uploads the tarball
  verify:
    permissions:
      contents: read      # judges what the registry and GitHub serve
```

`publish` never writes contents, and `verify` never writes anything. Before this
change both held the widest scope in the workflow.

## The allowance list

Eight write scopes exist in this tree. Each one is a row in the census with the
jobs that may hold it and the reason.

| Workflow | Scope | Jobs | Why |
|---|---|---|---|
| `release.yml` | `contents` | `release` | creates the GitHub release object and uploads the served tarball |
| `release.yml` | `id-token` | `publish` | npm trusted publishing mints the OIDC token |
| `release.yml` | `attestations` | `publish` | `actions/attest-build-provenance` writes the SLSA attestation for the packed tarball |
| `docker.yml` | `id-token` | `build` | keyless cosign signs and attests the pushed image digest (vant#539) |
| `docker.yml` | `attestations` | `build` | `actions/attest-build-provenance` writes the image SLSA attestation (vant#539) |
| `docs.yml` | `pages` | `docs` | the Pages deploy runs inside the reusable docs lane |
| `docs.yml` | `id-token` | `docs` | the Pages deploy exchanges an OIDC token in that same lane |
| `staging-ff-sync.yml` | `contents` | `ff-sync` | the sync job pushes the staging ref |
| `dependabot-automerge.yml` | `pull-requests` | `gate` | enables auto-merge on an eligible Dependabot security PR; GitHub merges only after the required checks pass, so the scope cannot merge a red tree |

The docs lane keeps its write at the workflow level because the deploy lives in
the reusable workflow it calls, and the lane gates that deploy to `main` inside
itself. The staging sync keeps its write for the one push it exists to make.

A stale row fails the census too. When a write is removed, its row goes in the
same change, so the list cannot grow by memory.

## How to add a job

1. Declare the workflow block: `permissions: { contents: read }`.
2. Add `permissions:` to the job that needs more, and name only that scope.
3. Add a row to the allowance list with the reason.
4. Run `node tests/workflow-permissions.test.js`. It names the file and the job
   when a scope is unstated or unallowed.

Do not use `write-all`. The census fails on every scope it grants.

## What this does not cover

- The repository default itself. `permissions:` in the tree makes the workflows
  independent of it, and the setting is a repo-admin action, not a repo file.
- Secrets. A token scope limits what a stolen token can do; it does not stop a
  step from reading a repository secret it can reach.
- The pin on `uses:` refs is a different gate. It lives in
  `scripts/action-pin-audit.js`.

## Pins

`tests/workflow-permissions.test.js` holds 10 pins.

| Pin | Claim |
|---|---|
| F1 | a workflow with no block fails, at the workflow and at the job |
| F2 | an unallowed `contents: write` fails with the scope and the job |
| F3 | control: a declared, scoped workflow produces no finding |
| F4 | `write-all` fails on every scope it grants |
| F5 | an allowance with no live write fails as stale drift |
| R1 | the real tree: every workflow declares a block and every write is allowed |
| R2 | a workflow with no block is named by file |
| R3 | the release ladder escalates per job: publish mints the token, release writes contents, verify reads |
| R4 | no workflow asks for `write-all` |
| R5 | this page names every workflow and every allowed scope |

F1, F2, F4 and F5 build their workflows in a temp directory. F3 is the control
that refuses a census which always answers fail. R1, R2 and R3 are red on the
unscoped tree and green once the YAML is scoped per job. `vant` does not read a
`permissions:` block at runtime, so no CLI command depends on this page.
