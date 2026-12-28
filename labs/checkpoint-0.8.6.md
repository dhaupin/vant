# 0.8.6 checkpoint — release readiness memo

> Written 2026-12-04 by the release-checkpoint lane, at `axolotl` `7c1cc5e9`.
> **Status: prepared, not cut.** Nothing in this memo was tagged, published,
> promoted, or version-bumped. Every command below was run from a clean
> worktree of `7c1cc5e9`; receipts are in §7.
>
> **Historical snapshot (2026-12-16):** measured at `7c1cc5e9`. Re-run each
> receipt before relying on it; commits after that point may change counts,
> gates, or blockers.
>
> **Ancestry update (2026-12-28):** the G3 ancestry gap below is closed. PR #853
> merged `release/v0.8.4` into `axolotl` (Round 395, merge `f0ff69658`), so
> `git merge-base --is-ancestor v0.8.4 <sha>` now passes for commits on that
> line. The measurements below stay as dated history.

The short version: the *release* checkpoint (an `v0.8.6` tag) cannot succeed
today from any commit, for two independent mechanical reasons — the registry
has never served `vant-os`, and the release body the changelog produces is
about three times the size GitHub accepts. Both are fixable by the owner in
under an hour; neither is a code defect. The *docker* checkpoint tag
(`checkpoint-*`) is accepted by `docker.yml`'s trigger list but builds nothing
(§4, G5).

---

## 1. What "checkpoint" can mean here, and which one is real

Two artefacts answer to the word. They have different triggers and different
readiness states.

| artefact | trigger | what actually happens today | verdict |
|---|---|---|---|
| npm + GitHub release `v0.8.6` | `release.yml` on `push: tags: ['v*']` | publish job passes its gate and **skips** the npm push (0.8.6 is the manual-first cut, `vant#275`); release job extracts the era's 154 undated `## [0.8.6]` sections (372,219 bytes; they were `[Unreleased]` until the owner's 2026-12-04 ruling) and then polls `npm pack vant-os@0.8.6` for 300s against a registry that answers 404; verify job runs the `--npm` ladder against the same 404 | **RED** — blocked by G1 (registry bootstrap). G2 is **fixed**: the generator now bounds the body (43,113 B) and `--full` keeps the whole extraction |
| docker checkpoint tag `checkpoint-<label>` | `docker.yml` on `push: tags: ['checkpoint-*']` | `release.yml` does not fire (its tag filter is `v*`), so no npm/GH work; `docker.yml`'s `build` job enters, its if/elif chain has **no `checkpoint-*` arm**, so it builds no image and pushes nothing — and exits 0 | **FIXED** (`377419e7`) — the chain carries the arm and an unmatched ref fails loudly |

So the checkpoint worth preparing is the release-grade one: **promote, then tag
`v0.8.6` on `main`**. The docker tag is a second, cheaper artefact that would be
useful for a mid-flight snapshot once G5 is closed.

Why tag `main` and not `axolotl`: `v0.8.4` is **not an ancestor of `axolotl`**
(`git merge-base --is-ancestor v0.8.4 HEAD` → 1; the tag sits on `5a19b2ad`,
2026-05-06, on the `release/v0.8.4` line), so `git describe` already reports
`v0.8.2-3299-g7c1cc5e9`. Tagging the dev line would put the new release on a
history that does not contain the previous one (G3).

---

## 2. Ordered checklist (copy-pasteable)

Each step names the gate that proves it. Steps 0–3 and 6–7 are the owner's
hand (npm auth, promotion merges, the tag). Steps 1 and 2 are CI-gated and can
be prepared by an agent.

**0. Preconditions (owner, once).**
   - An npm account with 2FA that may claim the `vant-os` name.
   - `npm login` on a machine with the promoted tree checked out.
   Gate: `npm whoami` prints the account.

**1. Promote `axolotl` → `staging` → `main`, then sync.**
   ```bash
   git checkout -b promote/axolotl-to-staging origin/axolotl
   git merge origin/staging        # resolve manifests first: higher version wins
   git merge origin/main           # main can move independently — check first
   git push -u origin promote/axolotl-to-staging
   gh pr create --base staging --head promote/axolotl-to-staging   # merge commit
   # then the same shape staging -> main, then:
   git push origin origin/main:staging
   ```
   Note: `.github/workflows/staging-ff-sync.yml` performs that last sync
   automatically on every push to `main`; the manual line is the fallback.
   Gate: the `test` workflow (22 checks on `axolotl` `7c1cc5e9`: 18 success,
   4 skipped, 0 failed) and both promotion PRs green. `main` is currently
   **7 commits ahead of and 18 behind** `axolotl` (G7), so the merge is not a
   fast-forward in either direction.

**2. Verify the promoted tree locally (before any tag).**
   ```bash
   npm ci
   npm run check                 # syntax across lib/bin/tests
   npm test                      # build-test battery (15/15 today)
   npm run lint && npm run lint:web
   npm run lint:coverage && npm run lint:claims && npm run lint:docs
   npm run lint:deps && npm run lint:pins && npm run lint:prestruct
   npm run struct:check
   npm run lint:home && npm run build:home
   npm --prefix web/dashboard run build && npm --prefix web/dashboard run test:run
   npm --prefix web/relay run build && npm --prefix web/relay run test:run
   node tests/release-verify.test.js      # 11/11 today
   ```
   Gate: every line exits 0. CI does not build `web/dashboard` or `web/relay`
   (only `web/home`), so those two builds are local-only signals.

**3. First npm publish, by hand, from the promoted tree.**
   ```bash
   npm publish --access public       # runs prepublishOnly -> npm run check:battery
   npm view vant-os@0.8.6 version    # must print 0.8.6
   ```
   Gate: `prepublishOnly` = `test` + `test:crashtest` + `lint:claims` +
   `lint:docs` + `lint:pins` + `lint:prestruct`; a red battery cannot mint a
   tarball. This step exists because OIDC cannot bootstrap a name npm has never
   seen (G1).

**4. Register the trusted publisher (owner, npmjs.com).**
   `vant-os` → Settings → Trusted Publishing → GitHub Actions:
   repository `dhaupin/vant`, workflow file `release.yml`, environment empty.
   Gate: the setting is visible on the package page; nothing in the repo to run.

**5. Use the bounded release body (G2 and G4 both closed).**
   The release body is extracted from the top-of-file run of UNDATED `## [0.8.6]`
   headings: 154 sections / 372,219 bytes, over GitHub's 125,000-character cap.
   A dated heading is a shipped release and ends the cut, so the four older
   `0.8.6` blocks never ride into the new body. `scripts/release-notes.js` bounds
   what it prints (43,113 bytes / 42,740 chars for 0.8.6) and keeps the complete
   extraction available behind `--full` / `--full-out=<file>`. The workflow's
   unchanged `node scripts/release-notes.js "$VERSION" > notes.md` therefore
   yields a postable body. G4's editorial call is answered (owner ruling,
   2026-12-04): the 154 pass sections carry `## [0.8.6]` - the version holds and
   everything we add goes there - and the extractor selects the current
   version's undated run instead of a literal `[Unreleased]`.

**6. Tag from the promoted `main` commit.**
   ```bash
   git tag -a v0.8.6 -m "vant-os 0.8.6" <promoted-main-sha>
   git push origin v0.8.6
   ```
   Gate: `release.yml`'s gate refuses when the pushed tag is not
   `v` + `package.json`'s version; then `release` cuts the GH object from the
   tag and attaches the served tarball (polled 60 × 5s), and `verify` runs the
   `--npm` and `--gh` ladders (`--allowed web/`, `--forbidden
   models/,tmp/,labs/,tests/,packs/`).

**7. Watch the three jobs.**
   `publish` (skips the npm push for 0.8.6 by design), `release` (notes +
   attach), `verify` (registry latest == tree version, tarball sha512 ==
   registry integrity, provenance present, GH source tarball byte-identical to
   `git archive` of the tag commit). Gate: all three green.

**Dispatch warning.** Do not use `workflow_dispatch` with mode `publish` to cut
this release. The tag==version gate only runs for `push` events, and the
release job calls `gh release create "$TAG"` with no `--target`, so a dispatch
from a branch can mint the `v0.8.6` tag at the **default branch's HEAD** —
currently 18 commits behind `axolotl` (G6). `verify-only` dispatch is safe.

---

## 3. What is already correct (so the next checkpoint is cheaper)

- `tests/release-verify.test.js` — **11/11**, including the honest-packument,
  tampered-tarball, and propagation/target_commitish pins.
- The pack set is clean: **610 entries**, 2,235,503 B packed / 6,755,042 B
  unpacked, **0** forbidden hits (`models/private`, `.env`, `run-logs`, `.wt/`,
  `node_modules/`), **0** suspicious (`node_modules`, `.next`, `dist/`,
  `*.map`, `*.tsbuildinfo`, `.git`), and no missing required file (`index.js`,
  `bin/vant.js`, `lib/brain.js` all present). `web/` rides by design
  (`vant#275`).
- The tarball ships **no `models/`** (0 entries) by the verify ladder's own
  forbidden list, and that is safe: `bin/start.js _seedStarterBrain()` writes
  `identity.md`/`goals.md`/`start.md` inline for a fresh brain, so a
  registry install scaffolds itself with no template directory.
- `scripts/release-notes.js` works and refuses an empty extraction; the
  heading line's date never rides into the body.
- `release.yml` carries the hard-won pieces: `tag == v$version` on push,
  already-served idempotency, the 300s attach poll, `GH_TOKEN` on the attach
  step, env-only interpolation of context values, `--allowed`/`--forbidden`
  rider, and `--gh` source-tarball byte-drift.
- `docker.yml`'s `verify` job builds (never pushes) on PRs plus pushes to
  `axolotl`/`staging`, and its smoke asserts `VANT_VERSION`, the image label,
  `vant --version`, and that `models/state.json` is a file (not a directory).
- `.dockerignore` keeps `models/private`, `models/state.json`, backups,
  `.env*`, `.git`, `.github`, `labs`, `tests` out of the build context.
- `staging-ff-sync.yml` automates the post-promotion fast-forward and
  self-heals a deleted `staging`.
- `npm run check` (syntax) exits 0; `npm test` (build-test) is 15/15.

---

## 4. GAPS

| # | gap | receipt | owner action |
|---|---|---|---|
| G1 | **The registry has never served `vant-os`.** Both `npm view vant-os version` and `npm view vant-os versions --json` answer `E404 … GET https://registry.npmjs.org/vant-os - Not found`. OIDC trusted publishing cannot bootstrap a name that does not exist — npm has no pending-publisher equivalent, so the first publish is manual by design. | the 404s above; npm docs on trusted publishers plus four independent write-ups of the same chicken-and-egg | `npm login` + `npm publish --access public` (§2 step 3), then register the trusted publisher (§2 step 4) |
| G2 | **The release body exceeded GitHub's cap ~3×.** `node scripts/release-notes.js 0.8.6` printed **4,725 lines / 372,219 bytes** against a **125,000-character** cap (`HTTP 422 … body is too long`). | measured here; the cap and the exact 422 are documented in the GitHub CLI issue tracker and several independent release runs | **FIXED** (`7925f84f`): the generator emits **43,113 bytes / 42,740 chars** — bounded tiers, every section heading kept, omissions stated in place, `--full`/`--full-out` preserving all 372,219 bytes; `tests/release-notes-budget.test.js` (6 pins) fails against the old generator |
| G3 | **The previous tag is not in this line's history.** `git merge-base --is-ancestor v0.8.4 HEAD` → 1; `v0.8.4` = `5a19b2ad` (2026-05-06, `release/v0.8.4`); `git describe` → `v0.8.2-3299`. Tagging `axolotl` would ship a release whose history excludes the last one. | the ancestry probe and `git log -1 v0.8.4` | tag the promoted `main` commit, never `axolotl` (§2 step 6); **closed by PR #853 (Round 395)** — see the ancestry update above |
| G4 | **154 `## [Unreleased]` sections and no version heading for this era.** First at line 10; the newest version-stamped heading is `## [0.8.6] - 2026-08-29` at line 4727. The extraction law ("every current Unreleased section") therefore grows without bound, which is how G2 happened. | `grep -c '^## \[Unreleased\]' CHANGELOG.md` → 154 at the time (0 after the restamp); `grep -c '^## \[0.8.6\]'` → 158 | **CLOSED 2026-12-04** (owner ruling): the 154 pass sections are labelled `## [0.8.6]`, and `scripts/release-notes.js` now extracts the current version's UNDATED run, ending at the first dated release heading - so an already-shipped block cannot leak in. `tests/release-notes-budget.test.js` pins both halves (B2 the version label, B7 the dated cutoff). |
| G5 | **The docker `checkpoint-*` tag is a documented no-op.** The trigger list and `docker/metadata-action` both name `checkpoint-*`, but the `build`/`Push to Hub` chains only handle `main`, `release/v0.8.2`, `release/v0.8.4`, and `refs/tags/v*`. A `checkpoint-*` push builds nothing and pushes nothing, and the job goes green. | **FIXED** (`377419e7`). Both chains carry the arm (`dhaupin/vant:checkpoint-<label>`) and an unmatched ref now fails with an `::error` instead of exiting 0 green (the fail-loud `else` is the one addition to the patch below). The same commit fixed `${github.ref#refs/tags/v}`, which is not a bash parameter expansion, so every `v*` build had been failing before docker ran. |
| G6 | **A `workflow_dispatch` publish can tag the wrong commit.** The tag==version gate is inside `if [ "$EVENT" = "push" ]`, and `gh release create "$TAG"` passes no `--target`, so dispatch-publish from a branch cuts the tag at the default branch HEAD. | read of `release.yml` gate step and release job | **FIXED** (`377419e7`): a publish dispatch is refused unless the ref is exactly `refs/tags/v<version>`, `gh release create` passes `--target`, and verify-release grades that target. |
| G7 | **Axis drift.** `axolotl` is 18 commits ahead of `origin/main` and 7 behind it; `origin/staging` is level with `main` at this instant. | `git rev-list --left-right --count origin/main...HEAD` → `7 18` | promotion merges both directions (§2 step 1) |
| G8 | **There is no release runbook in docs.** The brief expected `docs/operations/release.md`; it does not exist, and `DEPLOY.md` has no release/publish section. The cut lives only in `release.yml`'s comments and `AGENTS.md`'s promotion recipe. | `ls docs/operations/` (22 pages, none about releasing); `grep` for `npm publish` finds only `DEPLOY.md`'s install note, `labs/`, and two archives | **FIXED** (`e8b23fbc`): `docs/operations/release.md` is the operator page (index row added, stats restamped 129 → 130). |
| G9 | **Not verified from here:** the live GitHub release API (no token in this lane), the Docker build itself (no daemon), and the trusted-publisher registration UI. The 125,000 cap is quoted from GitHub's own 422 wording, not exercised against this repo. | — | the first cut is the proof; nothing else can be |

### G5 suggested patch (not applied — CI cannot be exercised here)

```diff
       - name: Build VANT
         run: |
           VERSION=$(node -p "require('./package.json').version")
           if [[ "${{ github.ref }}" == "refs/heads/main" ]]; then
             docker build --build-arg VERSION=$VERSION . -t dhaupin/vant:latest
+          elif [[ "${{ github.ref }}" =~ ^refs/tags/checkpoint- ]]; then
+            CHECKPOINT="${github.ref#refs/tags/checkpoint-}"
+            docker build --build-arg VERSION=$VERSION . -t "dhaupin/vant:checkpoint-$CHECKPOINT"
           elif [[ "${{ github.ref }}" == "refs/heads/release/v0.8.4" ]]; then
@@
       - name: Push to Hub
         if: github.event_name == 'push'
         run: |
           echo "Pushing to Docker Hub..."
           if [[ "${{ github.ref }}" == "refs/heads/main" ]]; then
             docker push dhaupin/vant:latest
+          elif [[ "${{ github.ref }}" =~ ^refs/tags/checkpoint- ]]; then
+            CHECKPOINT="${github.ref#refs/tags/checkpoint-}"
+            docker push "dhaupin/vant:checkpoint-$CHECKPOINT"
           elif [[ "${{ github.ref }}" == "refs/heads/release/v0.8.4" ]]; then
```

---

## 5. Needs owner approval (nothing here was done)

1. `npm login` and the first `npm publish --access public` of `vant-os` (2FA).
2. Trusted-publisher registration on npmjs.com for `dhaupin/vant` +
   `release.yml`.
3. The two promotion PRs and their merge commits, plus the `staging` sync.
4. The changelog consolidation (or capped extractor) decision.
5. Pushing `v0.8.6`.
6. Either closing G5 (docker checkpoint arm) or removing the tag from the
   trigger list.
7. Promoting this memo into `docs/operations/release.md` after the cut.

---

## 6. What a checkpoint deliberately does NOT include

- No version bump: `package.json` holds `0.8.6` by the owner's ruling, and the
  release lane's `MANUAL_FIRST_VERSION` is the same string, so 0.8.6 is cut by
  hand once and automated from the next version.
- No `CHANGELOG.md` rewrite (see G4 — it is an editorial decision, and
  `lint:changelog` byte-compares the generated site json).
- No `release/*` branch: docker handles a tag directly; a branch would only
  add a fourth hardcoded ref to the workflow.

---

## 7. Commands run (receipts)

| command | result |
|---|---|
| `git worktree add .wt/checkpoint -b wt/checkpoint axolotl` | HEAD `7c1cc5e9` |
| `node -p "require('./package.json').version"` | `0.8.6`; engines `node >=20.19.0` |
| `git tag --sort=-creatordate` | only `v0.8.4`, `v0.8.2` |
| `git merge-base --is-ancestor v0.8.4 HEAD` | exit 1 (not an ancestor at `7c1cc5e9`; now passes after PR #853) |
| `git describe --tags` | `v0.8.2-3299-g7c1cc5e9` |
| `git rev-list --left-right --count origin/main...HEAD` | `7 18` |
| `npm view vant-os version` / `versions --json` | `E404` — package absent |
| `npm pack --dry-run --json` | 610 entries, packed 2,235,503 B, unpacked 6,755,042 B, 0 forbidden, 0 suspicious, 0 missing |
| `node scripts/release-notes.js 0.8.6` (as measured by this lane, before the fix) | exit 0, 4,725 lines, 372,219 bytes |
| `node scripts/release-notes.js 0.8.6` (after `7925f84f`) | exit 0, 43,113 bytes; `--full` still 372,219 |
| `grep -c '^## \[Unreleased\]' CHANGELOG.md` | 154 at the time; **0** after the 2026-12-04 restamp (158 headings carry `[0.8.6]`) |
| `node tests/release-verify.test.js` | **11 passed, 0 failed** |
| `npm run check` | `syntax OK`, exit 0 |
| `npm test` | 15 passed, 0 failed, exit 0 |
| `sed`/`grep` reads of `release.yml`, `docker.yml`, `staging-ff-sync.yml`, `.dockerignore`, `bin/start.js`, `DEPLOY.md`, `AGENTS.md` | as quoted in §1–§4 |
| `ls docs/operations/` | 22 pages; no release page (G8) |

Not run in this lane: the crashtest gate (`npm run test:crashtest`, minutes of
wall — CI owns it), the full serial sweep, and any Docker build (no daemon).

## 7. Residuals this sweep found (recorded, not release blockers)

- **FIXED (`bb20c627`, `4065692e`) — `vant health` and `health --json` disagreed.**
  `lib/health-verdict.js` is now the one status→exit mapping: both CLI surfaces and
  the MCP, REST-deep and express-readiness doors consume it (a warning-only tree is
  0/WARN everywhere; a failing one is 1/FAIL everywhere).
- **FIXED (`d63a2526`, `19ead899`) — `vant qc` dirtied a clone.** The root cause was
  the writer, not the battery: `saveBrainConfig()` fell back to `models/public/<brain>`
  when no private brain existed, so a config write mutated the tracked template. It
  now bootstraps the private brain (or fails closed on a hostile name); qc also
  restores the config bytes it measured, and `sync --status` names a non-git tree.
- **FIXED (`b78f1ddd`) — `vant horcrux anchor` resolved through a private list.**
  `lib/brain-path-cli.js` is the one CLI resolver (resolver first, a legacy escape
  only when no `VANT_BRAIN` contradicts it, disagreements reported as CONFLICT), so
  the divergence advice is plain `vant horcrux anchor`.
- **FIXED (`64d606fc`) — usage exit codes were split.** The house law already said
  exit 2 (`AGENTS.md`, round 10); 270 usage-shaped refusals across 83 of 135 bins
  were swept onto it, 13 runtime-failure sites were exempted on purpose, and
  `tests/cli-usage-exit.test.js` scans the shape so the class cannot reopen.

---

## 8. The 2026-12-04 campaign (40 lanes, 67 commits)

Three waves of parallel lanes on `axolotl`, each in its own worktree with a diff the parent applied, verified and committed separately. Every security finding carries a discriminating pin (stash the fix, the pin fails) and, where an oracle can reach it from outside, a crashtest row.

| commit | what it closed |
|---|---|
| `f1ca7f0d` | publish lane: an absent package name is named before npm answers 404 (npm/cli#8544 — the OIDC lane cannot create a name, and a trusted publisher cannot be registered for one that does not exist); publish/release/verify bounded; `tests/release-verify.test.js` pins the ladder's args, the absence of any publish token, and runs the bootstrap gate's shell against a stub npm; `labs/ci-parity-crashtest.md` is the step-by-step table against dhaupin/crashtest and dhaupin/coreforge |
| `cf870da3` | `lib/skills.js` fed a manifest-chosen path into `require` (brain content deciding what runs); islands writes no longer target the public template; one file-mode path for the connectors (go keeps its verb, node gains a deadline); six public surfaces typed instead of raw TypeError |
| `fc912631` | `FileStorage.readJson/writeJson` ran neither the capability gate nor the containment walk (a symlink escape was measured both ways); `prune` fabricated `v0.5.0/_core.json` from a zero-file scan |
| `7ba6d560` | 279 documented `vant <verb> --flag` refs against the resolving bin: 8 had no implementation; 14 routed verbs had no help row; `lint:surface` grew §10 (help rows) and §11 (flags), each proved with a negative control |
| `12e9bab1` | the input-totality pass: a citations store of another shape, `formatCitation`, `verify(non-string)`, `addSource` writing before throwing; `schema.validateState(null)`; `-5 minutes` parsed as +5; theme's surrogate split |
| `20b5a1c8` | #463's dashboard half: `LedgerCard` renders the lineage (a gap rendered in place, unreadable bodies counted, a lineage-less answer stated), and the mint card's emitted id now reaches the read card |
| `ab81edbe` | the REST door hardcoded `Access-Control-Allow-Origin: *` while a strict CORS engine sat unused (a foreign origin got a 200 from a real tool call); `executeTool` dispatched `Object.prototype` members; every tool refusal was erased into "Unknown tool" with a 200; refusals are 403/401/404 now |
| `4bf863ff` | `succession.trust.default` — the autonomy control — was read AND written in `models/public`, so a synced template could raise it (private `none`, effective `high`, private reads ALLOWED); the private brain is the authority now and the public copy a read-only fallback |
| `a23ed8ab` | `scope.canAccess` had no `'public'` branch (a published entity was invisible to every non-member); `rsaVerify` was the last verifier that threw on hostile input |
| `b99ba8fb` | the mutex took over any lock older than `staleMs` (two children, one silent lost update measured) — **its pid-liveness wait was reverted in `c04bffab`**: `habitat` and `agents` save with `{staleMs:10000, waitMs:8000}` and fail closed on a held lock, so a lockfile left by a live process made a legitimate second process refuse its own save (`tests/habitat-token.test.js` red on every shard, bisected and confirmed). The age rule stands; the lost-update window is now pinned as an accepted risk in `tests/concurrency-multiprocess.test.js` M1 |
| `a806854c` | `vant audit-ledger` and `vant events` unrouted; `--help` named 115 of 136 verbs; `sudo run` and `shell exec` printed that they ran without running anything; `--port banana` bound the default port silently |
| `0c85ce19` | `packs/public/vant-external-content`: nine rows over the ingest class, each REFUSED now and measured EXPLOITED against the pre-fix tree |
| `54f030a1` | `bin/succession.js log` still wrote the template with raw fs, so the private-authority fix held in the lib and leaked in the CLI; `brain.listBrains()` answered `["vant","vant"]` |
| `8f5f2b06` | `runScenarioTask` read `trust.isQuarantined()` inside a catch that answered `false`, so a denied ledger waved every member through the governance gate and the escrow draw ran; `_explicitInt`'s `parseInt` read `'1e3'` as 1; `VectorStorage` scored a dimension mismatch `NaN` |
| `f5353bf6` | `packs/public/vant-boundary`: seven rows over the door/authority/mutex/scope class, each REFUSED now and measured EXPLOITED against the pre-fix tree |
| `5e429e1f` | `vant health --bogus` ran the full check; `vant config get <typo>` printed `key=null`; `HEAD /health` answered 404; `vant server -h` meant `--host`; `config.example.ini` documented the REST CORS origin key the same commit added |
| `b1c42263` | seven pages sent the reader to the public `_succession.json` after `4bf863ff` moved it private (two stated the opposite of the code); the islands write target got the same treatment |

### Receipts (this tree, 2026-12-04)

| command | result |
|---|---|
| `node tests/audit-round11-packs.test.js` | 9 passed |
| `node tests/audit-round11-storage.test.js` | 5 passed |
| `node tests/audit-round12-doors.test.js` | 8 passed (0 of 8 pass pre-fix) |
| `node tests/audit-round12-memory.test.js` | 10 passed (6 of the original 8 fail pre-fix; R12-7 and R12-8 each fail when their fix is reverted) |
| `node tests/audit-round12-keys.test.js` | 18 passed (8 fail pre-fix) |
| `node tests/edge-inputs.test.js` | 15 passed (13 fail pre-fix) |
| `node tests/cli-usability.test.js` | 16 passed (11 fail pre-fix; the 16th pins bare `vant shell` → help) |
| `node tests/concurrency-multiprocess.test.js` | 5 passed in 3.5s (M1 fails pre-fix with rows A,B) |
| `node tests/audit-round13-surface.test.js` | 9 passed (6 fail pre-fix) |
| `node tests/leftover-surface.test.js` | 8 passed (5 fail pre-fix) |
| `node tests/crashtest-packs.test.js` | 465 passed, 0 failed |
| `node tests/runner.js` | 39 passed, 0 failed |
| `node tests/release-verify.test.js` | 14 passed |
| `npm --prefix web/dashboard run test` / `typecheck` | 37 files / 222 tests / clean |
| `check`, `lint:surface`, `lint:docs`, `lint:coverage`, `lint:helpers`, `lint:claims`, `lint:pins`, `struct:check`, `packs:lint` | all pass |
| `node bin/health.js` | `Health: WARN — sandbox (10 checks)` |
| census | crashtest 27 packs / 329 rows / 146 REFUSED; packstruct 27 packs / 356 ids |
| `node tests/ci.js` | 546 passed, 0 failed |
| `npm run lint` | 0 errors / 25 pre-existing warnings |
| `npm run version:check` | 7 passed (and names both drifted files when the release constant and the Terms line are made stale by hand) |
| `node tests/crashtest-packs.test.js` | 465 passed, 0 failed (after the prune pack row was re-cut) |
| `tests` feed | 346 suites |
| CI (the run over the repair wave) | every job that had failed went green once its own cause was fixed: sweep ×6, crashtest ×4, crashtest-contract, `ceiling`, web-dashboard, web-relay, release verify — with `ci` last, after the lint fix (floor / ceiling-wall / slow-timers skip by design on a push) |

### The repair wave (what CI's verdict cost)

CI went red on the campaign's own commits, and the fixes are their own commits: `c04bffab` (reverted the mutex liveness wait, re-cut the determinism pins, `mcp -p 0`, the unknown-tool `404` pins, the atomic-writes comment), `3d9e9542` (stats restamp), `1ca7187d` (this memo, truthed up), `f1b371e0` (bare `vant shell` → help on stdout, so `smoke:shell` passes) and `f1f11126` (the `no-control-regex` ANSI matcher in the new cli-usability suite). Three of the six were caught only because the previous red had been hiding them; the lesson is the one the house laws already say: run the gate you touched, and let CI run the rest.

### The second round (the owner's 0.8.6 ruling, and three more lanes)

Owner ruling, 2026-12-04: the version holds at 0.8.6 and everything we add goes there, so the `[Unreleased]` bucket was retired. That is `3a8cab69`: the 154 pass sections are labelled `## [0.8.6]`, and `scripts/release-notes.js` now selects the current package version's UNDATED run, ending at the first dated release heading so an already-shipped block (2026-08-29, 06-30, 05-30, 05-08) can never ride into a new body. `6c127138` gave version truth its own gate: `npm run version:check` grades the Dockerfile ARG, the compose env, release.yml's `MANUAL_FIRST_VERSION` (it decides whether the publish gate exempts a cut), the one hand-edited Terms line and the shipped `models/public/vant/meta.json` - and `lib/version.js`'s header now states the law instead of listing manual spots that had gone stale.

CI then found two things the round itself had introduced, both fixed in `3b7e4b1b`: the prune lane named a lock root in a `Set` literal (`.locks`) to skip it, which `scripts/audit-locks.js` refuses outside `lib/lock.js` - the generic `startsWith('.')` rule beside it already did that job - and the release ladder's consumer-install probe treated a 404 on a DEPENDENCY tarball (`gamestruct@1.7.0`, served fine to the next job) as a verdict on our artifact. The probe now retries once in a fresh scratch tree when the failure is fetch-shaped, while a defect in our own tarball is never excused; `tests/release-verify.test.js` grades the classifier both ways. The lesson is the older one: a lane's own gate is not the gate - `lint:locks` runs in the `ci` job AND sweep shard 5, and neither is in `npm run check`.

Three lanes ran in parallel worktrees and landed as their own commits: `2e66a8dc` (a denied trust ledger is a refusal - the process-lifetime poison is gone and the three call sites that caught a denial into an allow now refuse), `7e964b97` (prune sees the multi-brain layout, never `models/public`, and a zero-file scan mints no LTC and no ledger row) and `a058e0c1` (the connector bodies walked: pinecone's env-injected host sent the Api-Key past the SSRF wall, hermes threw from its parser before `connect()`, crewai's guards crashed on a string, three provider query params were raw).

### The third round (wave 4: six lanes, 7 commits)

Six lanes on the surfaces wave 3 had named as un-walked, again in detached worktrees at HEAD with a diff each: lock, health, vector store, org-sync, consensus tally, docs truth. Five of them found the same shape — a fact that could not be read reported as a healthy answer — and one of them (lock) turned the reverted liveness attempt into a measured conclusion rather than another attempt.

| commit | what it closed |
|---|---|
| `9f474105` | the mutex takes over on AGE, so a body slower than `staleMs` is entered (M1 measured rows `[A,B]`). The heartbeat lease was BUILT here first and rejected on measurement: it passed this module's pins and broke `habitat.save` cross-process (>8s vs ~5ms baseline, a live MCP child holding `habitat.lock` past the parent's 8s fail-closed window), so the cause is outside the mutex. Shipped: takeover needs `mtime > staleMs + graceMs` (default 2000, `graceMs: 0` restores the old rule), applied to BOTH checks (the `lstat` branch and the post-rename re-verification). Crash recovery is bounded and ~2s later; a body longer than `staleMs + grace` still loses its lock, and the memo says so instead of implying a lease |
| `437a30d3` | `lib/health.js` called an undeclared `audit` inside the listen callback (every successful bind threw ReferenceError); the disk and storage probes dropped a row when they could not measure; `_countFiles` answered a bare 0 on any read error (an unreadable brain read as an empty one); the human renderer drew the layered-template sentence twice and skipped unnamed rows; `bin/health.js` anchored a baseline on a tree it had just called FAILING — and anchoring is a WRITE, so it minted `models/private/<brain>/` and the next `--json` answered ok/0 for a tree the human run printed as FAIL |
| `85d91ade` | `VectorStorage`: the connector passthrough forwarded writes and then read the LOCAL map (0 hits for a document it had just accepted); `search()` forwarded unconditionally, so async providers handed back a Promise; a remote `{results:[],error}` was indistinguishable from an empty corpus; `_textToEmbedding` fell back to the 128-wide hash on ANY embed failure while documents sat at the provider's 384 (a 384-wide doc and a 128-wide query scored 0 with the document stored — a refusal reading as "no relevance"), now one space per store, registered at the first write and refused on mismatch; add/search/delete were the only storage tier ignoring `canWrite`/`canRead` |
| `832633fa` | `org-sync` banked `_replica.hydrated = true` before `state-store.hydrate` ran and swallowed the denial — and its replica is generation-ordered, so holding generation 0 after a denied read made ANY arriving push look newer: a denied read adopted pushes over the steward's model and resolved a revoked agent back into group scope. Hydration is a state machine (pending → loaded/absent/denied, denied retries), a push is refused while the replica is unreadable, `dirty` survives a failed persist, `replicaStatus()` reports readable/reason/truncated/durable, and the silent 500/1000 caps say they truncated |
| `7cc3783d` | the consensus tally: `options.ballot` was validated and thrown away (a yes/no topic could resolve to `banana`); an off-ballot outcome could lead and win (now `voidOutcomes`, participation but never a decision — two abstentions used to resolve a topic `passed`); `percentages` divided the WEIGHTED count by the HEADCOUNT (a unanimous 2-voter topic read 0.5, three voters 0.333); an unvalidated trust weight skewed or froze the tally (NaN parked the topic open forever, a negative score subtracted from its own side — now `E_TALLY_WEIGHT`); the deadline settled nothing (quorum was tested first, so an expired topic under quorum reported "quorum" for life) and ties broke by insertion order while reporting a "leading" side |
| `2414defb` | six documented claims the code does not keep: `prune`'s "preview writes nothing" (it appends a `dryRun:true` ledger row), the promised retention/supersede rules that exist nowhere, a cron example that deletes nothing (`prune --stale-days 14 --no-fluff`: no `--force`, the space form hits `_numArg` and keeps the 90-day default, `--no-fluff` is `--list-only`), `efficiency.md`'s "brain files" that prune never deletes, the `face` field that omits `mcp`, and locks' `held` documented as "a live peer owns it" when the mutex cannot know liveness |
| `7f652240` | stats restamp, 346 → 351 suites |

The wave shipped five suites (`lock-stale-grace`, `health-truth`, `vector-store-truth`, `org-sync-truth`, `consensus-tally-truth`) whose pins were each proved against their own reverted file: M1 rows `[A,B]`, vector 6/8, org-sync 3/4, tally 7/8, health 6/7.

### What CI's second verdict cost

CI went red on `7f652240` in three shards, and all three were the same two fixes landing somewhere else — no product bug, but the fix's blast radius measured by the wall:

- `livefire-stress` (13 red) and `livefire-kill9` (6 red). `tests/_clock.js` runs a scenario at a quarter of its wall, so `T(4000)` plants a 1000ms-stale mutex and `staleMs T(300)` is 75ms: the reach was four times the plant. The grace is a real duration and was unscaled, so the reach became 75 + 2000 against a 1000ms plant — the planted stale file read as live and both racers aborted (`bothWrote=false itRows=[]`). That is the grace WORKING at a scale the suite never asked for. Both suites now pass `graceMs` through `T()`, and kill9's contender waits past `stale + grace` (`T(6000)`) instead of exactly to it.
- `fresh-dir-routing` (`vant test-all` 16/17 in its brainless sandbox) and `onboard-first-run` ("first health did not anchor"). Both were leaning on the write the health lane removed: `vant test-all` answered 17/17 only because `vant health`, which runs first, minted `models/private/<brain>` while anchoring — a check grading a brain a previous check had written. `test-all`'s `load` check now grades the routed command's own answer (`Brain loaded` with a brain, the named `Failed to load brain` refusal without one, still a failure on a module crash), and `onboard-first-run` asserts the honest contract (a bare dir FAILs and writes no `models/`) while keeping its real invariant: after `init`, the next health run verifies against the baseline and never opens as `DIVERGED`.

All of it is `04b91c68`, and CI is green on it: 18/18 — sweep ×6, crashtest ×4, crashtest-contract, `ci`, `ceiling`, web-dashboard, web-relay, release verify, Cloudflare Pages ×2, docs.

### Waves 5 and 6 (twelve lanes, 17 commits)

Ten surfaces wave 4 named as un-walked, plus the two modules behind the residuals it left. Same method: a detached worktree each, a diff the parent applied, verified and committed separately, and every finding carrying a pin proved against its own reverted file.

| commit | what it closed |
|---|---|
| `4513c0bb` | **the mutex lease was blocked by a bug that is not in the mutex.** `habitat.save()`'s lock body is ASYNC while `lock.withLock()` waits with a SYNCHRONOUS sleep-poll, so two saves in one process deadlock themselves: the second sits in `acquire()` for the whole 8000ms budget, the loop cannot turn, and the first save's awaited release cannot run (measured 8160ms, second save `refused(null)`, `holdMsMax` 8154 for a body that awaited 300ms). `withLockAsync()` in the save path yields the wait (zero-wait first attempt, then an awaited 25ms probe that hands the slot back). Post-fix 620ms, both persisted. This is what made the heartbeat look like the culprit |
| `7bfe33c6` | the brain lease answered one `null` for six facts (absent, unreadable, corrupt, invalid, stale-refused, symlink-refused): status is named (`state`/`present`/`readable`/`reason`, `null` = absent only); a read failure during the pinned sweep no longer counts as corruption (it was unlinking leases it could not read); `isLockValid` refuses `timeout: 1e15` (31,700 years) and a timestamp 400 days ahead; release stops reporting a delete that removed nothing and forgetting a token it still owns; `forceRelease` stops throwing EISDIR out of the admin path. Consumers follow: health WARNs instead of calling the brain free, `security.validateLock` names the state instead of `no_lock`, `vant lock status` prints `State: corrupt` instead of `Agent: null` |
| `d0fe96ed` | a caller value is no longer a URL segment (new `lib/connectors/wire.js`: encoding alone is not enough, `encodeURIComponent('..')` is still `..`), across github/gitea/gitlab/bitbucket - four raw `contents/${path}`, seven issue/PR ids, `?ref=`, `?state=`, and owner/repo truncation that accepted `o/r/../..`; and pinecone's `200 {error:{...}}` no longer reads as zero hits |
| `3f807e53` | `consensus.resolve()` - the admin valve reached by no door - was unattributable (any caller, any topic, any scope), unvalidated (a yes/no ballot to `"banana"`, a zero-vote settlement fabricating `{yes:1}`), unaudited (its `_auditLog` seam had zero callers and the wrong signature), and then disowned its own write (verify() rewrote the forced outcome, compared two hashes it had made equal, answered `valid:true`, while tally() said `'quorum'` under a `'passed'` ledger). It is now attribution-required, override-gated, ledgered as `ledger.resolution`, and share one projection with tally() and verify() |
| `0392a2e7` | the intake acked a delivery whether or not anyone consumed it (a throwing subscriber was swallowed and still counted; `delivered`/`handlersFailed` now say), a recursion-blocked emit dropped an event with nothing countable, non-JSON and `null`/array bodies answered 500/200-emitting-`webhook:undefined`, every `enqueue()` reported `processed:true` with no processor registered, a clean exit forgot the replay ledger so a signed body replayed after restart, and `register()` advertised a URL built from `source` while routing is by `name` |
| `e2a61a12` | `bin/webhooks.js` printed "Adding webhook"/"Removing webhook"/"Testing webhook" while persisting nothing - it now says where hooks actually live and refuses the three verbs with exit 2 - and crew-bus counted a THROWING dispatcher as a dispatch (`dispatched:1, delivered:true` for an envelope nothing consumed) |
| `ac943ced` | twelve doc claims about webhooks, locks, consensus and events the code does not keep |
| `765b7cd5` | two sweep reds the wave-5 push earned, both a gate working: a raw `throw new Error` in `lib/event.js` (backbone-wiring refuses those outside primitives.js) and two new suites spawning without a deadline (child-bounds) |
| `d8cf28e3` | the shared transport returned raw TEXT for a non-JSON body (an HTML gateway page read as an empty file), scraped the status out of the message with an unanchored regex (a blocked URL mentioning "HTTP 500" became a retryable 500), kept the status only in `details` (so callers regex the message), and had no body cap |
| `c101aa1c` | a torn audit ledger was answered as an empty one and then overwritten (47 bytes -> 191 holding only the new row), `verify()` verified nothing, three concurrent children lost 28 of 120 rows, two call sites filed the payload as the `action`, a failed archive dropped 10,001 rows, and `readArchive()` skipped corrupt archives in silence |
| `e9df236e` | `getStackSearchStats()` reported `corpus:0` (it read a `HybridInner` that had never loaded) and "Brain not found" for the shipped public brain, `stackSearch()` answered `[]` for every query (it tested `Array.isArray` on an object), truncation was silent, a NaN date sorted first, `hybrid`/`hyde` drifted from `results`, and `hyde(' ')` fabricated a document |
| `c0458ac9` | a refused state write debited the buyer and then threw, a dropped hold-release answer reported a clean settle with the hold still standing, `skillSweep` timed out trades over holds it failed to release, `buySkill` threw with the hold live, and two processes settled one trade (two debits). Settle is locked and two-phase now |
| `03c253fb` | islands answered about the DEFAULTS (a sync cache that never read the manifest and aliased `DEFAULT_ISLANDS`) and the first mutation wrote them over the brain - a plain `enableIsland` destroyed every declared island; `enabled` was written by no reader, bulk counts counted attempts, and `save()` fire-and-forgot the manifest write |
| `638808c0` | five doors printing a success they never performed: `storage set/get/delete/clear` wrote nothing, `storage keys`/`stats` died with a ReferenceError, `storage list` named three invented backends, `storage snapshot` copied the PACKAGE's models tree (182 files / 5.4 MB, including every private brain) instead of the active one, and `cron add` swallowed its process-only caveat |

Wave 5 added five suites and wave 6 six (stats 351 -> 362). CI over the wave-5 push found the two sweep reds above and nothing else; both were gate-correct, not product regressions.

### Wave 7 (six lanes, 8 commits) and the two shards CI kept cancelling

Six lanes walked surfaces nothing had walked: `lib/pipeline.js`, `lib/network.js`
(the SSRF wall's own transport), `lib/state-store.js`, `lib/escrow.js`,
`lib/storage/island.js`, and the docs for what waves 5 and 6 changed.

| commit | the finding, measured before the fix |
|---|---|
| `724d96b4` pipeline | a refusal refunded a **peer's** concurrency slot (each denial took `1 -> 0`, widening the cap for the rest of the process); the `cleanup` was not the idempotent one its header promises (`2 -> 0` in two calls); a `stop()` with no deadline left `runtimeStop` unresolved with status `stopping` (301ms now); and a throw in `runStack`'s `finally` **replaced the return value**, discarding every collected result (`threw=persist refused out=null`) |
| `97df3184` network | `fetch` READ a 401 body and threw it away (bare `HTTP 401`, no code/status/body); `fetchJson` resolved raw TEXT on an unparseable body; `maxBodyChars: 1000` was ignored and a 2 MiB body resolved whole; walls/timeouts/redirects threw untyped. A redirect hop WAS already re-checked against the allowlist (now a pinned control) |
| `e5bc9e95` state-store | a payload's own `kind` overwrote the protocol marker, so the file went unmarked and `hydrate()` ignored it as "not ours"; `clear()` announced a delete that never happened; a merged write replaced a TORN state file and answered `true`; a throwing `merge()` dropped the disk rows; `store.has()` answered before the capability gate and wrote over a file it could not read; every refusal was the same `false` |
| `11c722f8` escrow | `hold()` and `release()` never wrote: a release was not durable, so released market holds accumulated to `maxHolds` and refused every later trade; a release that could not be written still said `released:true`; no ownership (agent `b` took and released `a`'s hold); `-5`/`NaN`/`Infinity` were all reservations |
| `55a312d0` island store | a symlinked island file was followed OUT of the brain; there was no `list()` at all, so **every backup captured zero storage islands** and reported nothing wrong; unreadable/corrupt read as absent; a corrupt `islands.json` was answered as defaults and then overwritten; `set(name, undefined)` threw a raw `ERR_INVALID_ARG_TYPE`; no read-capability gate |
| `6aafc230` docs | six pages still described the pre-wave shapes (lease states, the 20,000-row trim and `E_AUDIT_LEDGER_CORRUPT`, the webhook ack's `handlersFailed`/`delivered`, `resolve`'s required resolver) |

Pins: `pipeline-settle-truth` (1/9 on revert), `network-truth` (3/9),
`state-store-truth` (3/7), `escrow-truth` (7 fail on revert), `island-storage-truth`
(2/9). Stats feed 362 -> 368 suites.

Then the CI question this turn actually started with. `a2697346` had been
reported as 20 green checks with `crashtest (2)` and `crashtest (4)`
**cancelled**; the selective rerun changed nothing, and attempt 2 cancelled the
same two shards at the same point (15:00 into the job). It reproduced locally:
`--shard=2/4` finished in 52s, printed its last line, and then span at 100% CPU
until killed. Bisected over seven worktrees to `0392a2e7`: the run root chdirs
into its sandbox and removes it in a `finally`, and the webhook replay ledger's
new flush-on-exit then called

    fs.mkdirSync('models/private/vant/orgchart', { recursive: true })

with the cwd gone. Node retries that walk-up forever - no error, no return. The
verdict was already decided by then; the process simply could not exit. `b4dedd06`
resolves the path before making the directory in `primitives.atomicWriteFile` and
`lock.acquire` (so the spin becomes a named refusal), chdirs the run root to the
tmpdir before deleting its sandbox, and puts the gate's run root under a
10-minute SIGKILL deadline so a future hang goes RED with its output rather than
cancelled by the 15-minute job cap. `tests/deleted-cwd-truth.test.js` pins D1/D3
(killed at 5s on the reverted libs) and D2/D4 as controls. Shard 2/4 and shard 4/4
now exit 0 (154s, 146s), and the exact CI command `tests/ci-crashtest-gate.js
--phase=b --shard=2/4` is GREEN in 133s.

### Still open after the campaign

- **The first npm cut is still the owner's hand.** `vant-os` has never been published (`E404`), so the OIDC lane cannot bootstrap and no trusted publisher can be registered for it. The lane now refuses by name with the remedy instead of an opaque 404 from `PUT`; the manual publish and the npmjs.com trusted-publisher row remain.
- Promotion is untouched: the `axolotl → staging → main` PRs. The CHANGELOG's `[Unreleased]` era is no longer one of them - the owner ruled on 2026-12-04 that everything goes into `0.8.6`, so the 154 sections were re-labelled and the extractor selects the current version's undated run (G4).
- ~~`vant prune` cannot see the multi-brain layout~~ - **closed**: one `_scan()` feeds the engine and the CLI, `models/public` is never in scope, a zero-file scan mints no LTC and no ledger row, and the list count is the engine's count (`tests/prune-multibrain.test.js`, 5 of 7 pins fail on the reverted lib).
- **The mutex has no lease, and the blocking bug is not in the mutex.** `9f474105` shipped a bounded stale grace (`staleMs + graceMs`, default 2000) instead, so a body longer than `staleMs + grace` is still enterable — the grace narrows the window, it does not close it. The lease itself was rebuilt in that lane and refused on measurement, which is the useful part: the heartbeat passed `lib/lock.js`'s own pins and made a live MCP child's async `habitat.save()` hold `habitat.lock` past the parent's 8s fail-closed window (three refusals, then `org-http workspace … got: null`), while the same save finishes in ~5ms without it. Slow heartbeats (1s, 5s) changed nothing, so it is not `utimes` churn. The next round on this has to start in `lib/habitat.js` and the state-store save path, not in the lockfile.
- ~~**`lib/trust.js` remembers a denied hydration as a success.**~~ - **closed**: a denial is never an absence now. `loaded`/`absent` are terminal and `denied` retries, `_persist()` refuses while the ledger was never read, and the three call sites that caught the denial into an allow (node-registry, consensus, security/gates) refuse instead; `market` releases its escrow hold first. Pins in `tests/trust-hydrate-poison.test.js` (P1/P2 on the reverted lib, P5/P6/P7 per call site, P3/P4 as controls).
- **The old text of that bullet, kept for the record:** `_hydrate()` sets `_trustHydrated = true` *before* `stateStore.hydrate()` runs, and that call throws `E_STATE_READ` under a read-denying sandbox. The first read surfaces the denial; every read after it answers from empty maps for the process lifetime, so a governance gate reads a denied ledger as "nobody is quarantined". The fix is a contract decision (should `isQuarantined`/`getScore` throw, or answer a tri-state?) with nine call sites across `registry`, `teams`, `market`, `consensus`, `security/gates`, `node-registry` and `mcp` — it wants its own round, not a tail-end edit.
- ~~Un-walked: consensus settlement tally internals, `org-sync.js`, `storage/vector`'s passthrough mode~~ - **closed in wave 4** (`7cc3783d`, `832633fa`, `85d91ade`). Still un-walked: multi-host lock contention (one box only) and the connector bodies for s3/selfhosted/gitea/gitlab/bitbucket beyond an eval/spawn grep.
- ~~The wave-4 residuals (brainLockStatus null-null, pinecone's swallowed error, raw provider segments, unvalidated force-resolve)~~ - **closed in wave 5** (`7bfe33c6`, `d0fe96ed`, `3f807e53`).
- Residuals waves 5 and 6 named and deliberately did not take:
  - ~~**`lib/pipeline.js` can double-settle a run**~~ - **closed in wave 7** (`724d96b4`); the reported reproduction was already gone after the search lane's seam fix, and what remained was six settlement findings, each pinned.
  - ~~`lib/network.js` discards a non-2xx BODY~~ - **closed in wave 7** (`97df3184`), with `NETWORK_HTTP_ERROR` carrying status and a capped body, `NETWORK_BAD_JSON`, and a real `maxBodyChars`. Left alone there: a 4xx still counts against the circuit breaker (deliberate), and `skipDomainCheck` also skips the per-hop check (caller opt-out, documented).
  - `github.getFile`/`gitea.getFile` still branch on `e.message.includes('404')` rather than the new `e.status`.
  - ~~`lib/storage/island.js get()` swallows its own read error~~ - **closed in wave 7** (`55a312d0`), with five more findings in the same module.
  - ~~The wave-7 residuals (market printing "unknown", `_saveEscrow` unguarded, no surface for `persistMergedResult().reason`, the storage page's pinecone path, island-boundaries' shared-manifest isolation)~~ - **closed on 2026-12-05 in five lanes** (`70e05073`, `c2f85b66`, `8153f12b`, `430fa53c`, `eef27b9f`). Market now names whichever field a refusal filled; escrow's load-mutate-save runs under `lock.pathFor('escrow','store')` with a reload (200/200 spends persisted in the probe, 0 lost, where the unfixed pair lost 20 then 5); `stateRefusals()` + a `state` health row surface why a merged write refused; the storage page's diagram, path, export shape and `Storage.get` examples match the code; island-boundaries uses per-run island names and restores the shared manifest (byte-identical on a seeded tree, absent on a clean one).
  - Named and NOT taken by that round: `lib/market.js` still treats `recordSpend().recorded === true` as a clean debit while escrow also answers `persisted:false` when the save did not land (a settle-behaviour change the wave-6 work owns); escrow approvals (`consumeApproval` + caller `save()`) keep the same tombstone-vs-union window because their save is outside the module; with `escrow.store` overridden the escrow lock follows the brain, not the file; `lib/storage/vector.js addAsync` only forwards to a connector that exposes `addAsync`, which pinecone does not; `models/private/islands.json` is still ONE shell-wide manifest shared by every private brain (a `lib/islands.js` design decision that needs a migration).
  - `queryBrain` returns matches in corpus order, not by relevance - left alone because ranking is an owner decision, not a bug fix.
  - `lib/search.js` still exports duplicate keys (`search`, `indexDocument`, `loadCorpus`) where the later definition wins silently.
  - `_checkCapability('resolve')` in consensus has no exported revoke seam, so the gate is currently unreachable - the same limitation `create`/`vote` already live with.
  - The audit ledger's replay/queue still loses unflushed entries on SIGKILL (bounded to ~2s of envelopes); SIGTERM handlers were not installed on purpose, since a library that handles signals changes a host's exit path.
  - `tests/market-skills.test.js` assumes a settle reply of `{settled:true}` (its happy path still passes, but the new refusals are not covered there).
- Not verified here: no Actions runner (the workflows were YAML-parsed and their shells run against stubs), no live synmergia door, and the dashboard was asserted through `renderToString` rather than viewed in a browser.
- The four small defects this section first listed as left by choice — `health --bogus`, `config get <absent>`, `HEAD /health`, `server -h` — closed in `5e429e1f` with pins on both halves.
