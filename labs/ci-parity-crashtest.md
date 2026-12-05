# CI + publish parity: vant vs crashtest / coreforge

> Owner ruling, 2026-12-04: crashtest and coreforge have the CI and publish flow
> that works, so vant should use it. This is the audit that turns that into a
> line-by-line answer instead of an adoption by vibes. Sources read: crashtest
> `ci.yml` (75 lines) and `publish.yml` (209), coreforge `test.yml` (131) and
> `publish.yml` (222), all at `main` on 2026-12-04; compared against vant's
> `test.yml` (562) and `release.yml` (241). Nothing here publishes, tags or
> needs credentials.

## The verdict in one line

Vant is already on the family release ladder (it was adopted from eyestruct, the
same ancestor both siblings cite), and its `test.yml` is **ahead** of both
siblings. The release ladder was behind on one real bite and two bounds; those
are fixed in this lane and pinned.

## The release ladder, step by step

| family step | crashtest | coreforge | vant | verdict |
|---|---|---|---|---|
| trigger | `push: tags: ['v*']` + `workflow_dispatch {publish, verify-only}` | same | same | same |
| permissions | `contents: write`, `id-token: write` | same | same | same |
| npm floor for OIDC | `npm install -g npm@^11` | same | same | same |
| gate: tag == packaged version | yes (env-passed, no inline interpolation) | yes | yes | same |
| gate: 0.x refused | yes | yes | **no** | divert, owner ruling: vant serves the 0.8.6 line (`vant#275`) |
| gate: dispatch must start at the tag | no | no | **yes** | vant ahead (memo G6) |
| bootstrap gate (package name absent) | prose comment only | prose comment only | **added here** | vant ahead — see below |
| already-served idempotency | inline `npm view` in the publish step | same | separate `served` step + `served` output | same intent, vant's shape also feeds the gate |
| install | `npm ci` | `npm ci` when a lockfile ships | `npm ci` | same |
| publish | `npm publish --provenance` | same | same, but skipped for the manual-first version | divert: the maiden 0.8.6 cut is the owner's hand |
| job bound | `timeout-minutes: 15` | none | **added here (40)** | fixed |
| release notes | `scripts/release-notes.cjs` | `lib/release-notes.cjs` | `scripts/release-notes.js` (multi-`[Unreleased]` variant) | same shape, vant's extractor is the local delta |
| GH release | `gh release create` (no `--target`) | same | `--target "$GITHUB_SHA"` | vant ahead (memo G6) |
| release asset | the polled served tarball (60 × 5s) | same | same | same |
| verify: npm leg | `verify-release.cjs --npm` + exports/probe | `--allow` | `--npm --probe --allowed web/ --forbidden models/,tmp/,labs/,tests/,packs/` | same shape, vant states its own tarball rules |
| verify: GH leg | `--gh --tag --asset` | same | same | same |
| verify waits for release | `needs: [publish, release]` | same | same | same (vant#343) |
| verify-only dispatch | yes | yes | yes | same |
| offline rehearsal every push | `npm test` (contains the pack ladder) | `tests/release-verify.test.cjs` | `tests/release-verify.test.js` (run in the `ceiling` job) | same posture; vant now also pins the lane to the rehearsal |

## What this lane changed, and why

1. **The bootstrap gate (`release.yml`, the `served` step).** Both siblings
   assume in a comment that the package name already exists on npm. For vant
   that assumption is false today (`npm view vant-os version` → `E404`), and it
   is a trap rather than a nicety: npm's OIDC lane cannot create a brand-new
   name (`npm/cli#8544`), and a trusted publisher cannot be registered for a
   name the registry has never served. Before this change, a cut of any version
   past the manual-first one would reach `npm publish` and fail with an opaque
   404 from `PUT`. Now the step discriminates the two absences — this version
   missing (publish owns the mint) vs the package missing (nothing in this lane
   can create it) — and refuses with the two-step owner remedy in the message.
   The manual-first version is exempt: it skips the push by design. A network
   failure answers neither shape and does not get to claim the name is free.
2. **Bounded jobs.** `publish`, `release` and `verify` now declare
   `timeout-minutes` (40 / 15 / 20). crashtest bounds its publish job; coreforge
   and vant bounded nothing, so a hung cut had the runner default (six hours)
   before anyone heard about it. The numbers are ceilings chosen from the job's
   worst case (the battery for publish, the 300s poll for release), not
   measurements of a CI run.
3. **The lane is pinned to its rehearsal** (`tests/release-verify.test.js`,
   three new cases). The battery already rehearsed the pack ladder with its own
   copy of `--allowed`/`--forbidden`; nothing asserted the WORKFLOW passed the
   same flags. That is how a green rehearsal certifies a lane that says
   something else. The new cases read `release.yml` and require: the verify
   args equal the battery's; no publish-token secret in any step, every job
   bounded, the publish step still gated on both `publishable` and `served`,
   and the release asset name equal to verify's `--asset`; and the bootstrap
   gate's shell, extracted from the workflow and run against a stub `npm`,
   refusing / exempting / not-false-refusing as designed. Against the pre-fix
   workflow, two of the three fail.

## Divergences left standing, on purpose

- **No 0.x refusal.** The family ladder refuses 0.x and routes it to a manual
  ship lane. Vant's owner ruling is the opposite (`vant#275`: versions hold at
  0.8.6), so the gate refuses nothing by version and instead exempts exactly
  `MANUAL_FIRST_VERSION`.
- **No per-push docs build.** coreforge builds the Jekyll site in `test.yml`
  because its deploy lane only runs on main. Vant's `docs.yml` calls the shared
  freestruct docs lane on pushes to `main`, `staging` **and** `axolotl`
  (`paths: docs/**`), so the build already rides the dev branch and a second
  build in `test.yml` would pay twice for one receipt.
- **No concurrency group.** Neither sibling has one. Every step in the ladder
  is idempotent (`already-served` short-circuit, existing-release carry-forward,
  `--clobber` upload), so two overlapping runs converge rather than fight. A
  group would be tidier, not safer.
- **`test.yml` is not ported from either sibling.** Vant's is ahead: 6-way sweep
  shards plus explicit seed, floor/ceiling lanes, a ceiling wall, live-fire
  suites on real timers, a 4-way crashtest matrix with a warnings census, and
  separate web-dashboard/web-relay jobs. The siblings' `test.yml` is a single
  serial job. There is nothing to adopt here.

## Owner prerequisites for the first cut (in order)

1. `npm login` on a machine with the account that may claim `vant-os`, from the
   promoted tree: `npm publish --access public`. Gate: `npm view vant-os@0.8.6
   version` prints the version.
2. npmjs.com → `vant-os` → Settings → Trusted Publishing → GitHub Actions:
   repository `dhaupin/vant`, workflow file **`release.yml`** (the filename is
   the identity the trust is scoped to — that is why vant's ladder is not named
   `publish.yml` like both siblings').
3. Tag the promoted `main` commit and push the tag. The lane then cuts the
   GitHub release, attaches the served tarball and verifies both.

Until step 1 happens, a tag for any version **other than** `0.8.6` now fails
with the remedy spelled out in the annotation, instead of a 404 from `PUT`.

## What this lane could not verify

- No Actions runner exists here: the workflows were parsed, the gates' shell was
  executed against stubs, and the args/asset/token invariants were pinned. The
  YAML has not been run by GitHub.
- No registry write, no tag, no release object — by instruction, and because the
  package has never existed.
- The docker `checkpoint-*` lane is out of scope for this audit.
