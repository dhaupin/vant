# Post-0.8.6 open PR triage

Base: `febff2fb` (`axolotl`), read-only inspection, 2027-01-01. No tag was cut or checked, no version or publish change was made, and no other lane's branch or PR was touched. Behind counts are commits on `febff2fb` not reachable from the PR head.

Title note: #945, #953, #956 and #991 carry a task-key suffix on GitHub; that key is not in the `labs/tasks` lane files because those PRs are still open, so the suffix is omitted here. Their titles are otherwise verbatim.

## Snapshot

| PR | Title | Draft | Last CI | Behind `febff2fb` | Merge state | What it does |
|---|---|---|---|---|---|---|
| #848 | deps: bump vite from 8.4.5 to 8.4.6 in /web/relay in the npm-minor-patch group | no | SUCCESS | 319 | CLEAN | Bumps `vite` 8.4.5 -> 8.4.6 in `web/relay/package.json` and lock. |
| #849 | deps: bump vite from 8.4.5 to 8.4.6 in /web/home in the npm-minor-patch group | no | SUCCESS | 319 | CLEAN | Bumps `vite` 8.4.5 -> 8.4.6 in `web/home/package.json` and lock. |
| #850 | deps: bump the npm-minor-patch group in /web/dashboard with 3 updates | no | FAILURE (`ci`) | 319 | MERGEABLE / UNSTABLE | Bumps `@tanstack/react-router` 1.171.0 -> 1.172.1, `lucide-react` 1.95.0 -> 1.96.0, and `vite` 8.4.5 -> 8.4.6 in `web/dashboard`. |
| #945 | fix: the live-fire lane declares its sandbox posture, so the strict gate stops failing it | yes | SUCCESS | 129 | DIRTY (conflicts) | Older live-fire draft: adds `tests/_posture.js` declarations and pins for the strict slow-timers lane; also carries release-sheet remeasures at `759b8213` and release-coverage scripts. |
| #953 | fix: the live-fire lane declares its sandbox posture, so the strict gate stops failing it | yes | SUCCESS | 98 | DIRTY (conflicts) | Second live-fire draft, says it supersedes #945: same posture fix plus release-sheet remeasures at `759b8213`, the #948 release-coverage naming fix, and a changelog renumber. |
| #956 | fix: the live-fire lane declares its sandbox posture, so the strict gate stops failing it | yes | FAILURE (`sweep (3)`, `sweep (4)`) | 88 | DIRTY (conflicts) | Latest live-fire draft, says it supersedes #945 and #953: code/tests/workflow only, with no release-sheet edits. |
| #975 | fix: a restore that replaced the audit ledger now says why doctor is red (T1284-VANT-AUD1) | no | SUCCESS | 67 | DIRTY (conflicts) | Message-only: `restore()` notes once per replaced brain that the payload replaced audit evidence and prints the `vant audit tamper-status --ack` command; tests A1-A3. |
| #991 | fix: a gathered body is never clipped, and over-limit is a refusal | yes | FAILURE (`sweep (2)`) | 17 | DIRTY (conflicts) | Behavior change: adds a `_clippedCapture()` guard for JSON bodies at the gather bound and `E_GATHER_FILE_TOO_LARGE` (413) refusal above 64 MiB; touches transform/gather, error/status docs and dashboard status map; tests N1-N6. |
| #992 | fix: the first-run messages fit an 80-column terminal | no | SUCCESS | 18 | DIRTY (conflicts) | Message-only: wraps first-run sync advice and `vant doctor` row detail/remedy at 78 columns; tests F8/F9. |

## Land first tomorrow

- **#848, #849** - non-draft, CI green, CLEAN and mergeable; isolated Vite patch bumps. Land first (update branch if GitHub requires it after the base moves); #848 touches packaged `web/relay`, #849 touches unpackaged `web/home`.
- **#975, #992** - non-draft, CI green, small message-only user-facing fixes. Both are DIRTY and behind `febff2fb` (67 and 18), so rebase first and renumber their post-tag changelog entries; no code fix is named.

## Needs a fix first

- **#850** - non-draft but red on `ci`; `web/dashboard` dependency lane from the package paths; 319 behind and MERGEABLE / UNSTABLE. Rebase, then the dashboard dependency lane fixes or refreshes it.
- **#956** - draft and red on `sweep (3)` and `sweep (4)`; live-fire test/workflow lane from the changed test and workflow paths; DIRTY and 88 behind. It is the latest of three live-fire drafts and supersedes #945/#953, so keep this one, rebase it, and let its lane fix the red sweeps before considering it.

## Close or park

- **#945, #953** - older copies of the same live-fire change, both explicitly superseded by #956/its body, yet still open; both are DIRTY and both edit `release/v0.8.6-*` sheets measured at `759b8213`. Close once the owner/lane confirms #956 (or another single replacement) is the draft to keep; do not merge them as-is.

## Do not touch until the owner decides

- **#991** - draft behavior/contract change (new over-limit refusal and restore clip guard) that also changes error/status surfaces; DIRTY and 17 behind, and red on `sweep (2)`. Owner should decide whether the refusal behavior lands after 0.8.6 and whether this draft resumes before anyone rebases or pushes to its lane; the transform/gather/restore lane owns the red.

## Red checks and owner lanes (from check names and file paths only)

- **#850**: failing check **`ci`**. Owner lane: `web/dashboard` dependency lane; changed paths are `web/dashboard/package.json` and `web/dashboard/package-lock.json`. No fix is guessed here.
- **#991**: failing check **`sweep (2)`**; `ci` succeeded. Owner lane: transform/gather/restore lane; changed paths include `lib/transform.js`, `tests/gather-no-clip.test.js`, `lib/status-literals.js`, `docs/reference/errors.json`, `docs/reference/errors.md`, and `web/dashboard/src/lib/error-status.ts`. No fix is guessed here.
- Note: **#956** is also red, although the request described two red PRs. Its failing checks are **`sweep (3)`** and **`sweep (4)`**; owner lane: live-fire test posture lane from `tests/livefire-kill9.test.js`, `tests/livefire-lease.test.js`, `tests/livefire-posture.test.js`, and `.github/workflows/test.yml`. It is draft and conflicting.

## Stale after the tag lands

- **Changelog and generated files**: #945, #953, #956, #975, #991 and #992 add entries under the current `0.8.6` changelog heading and touch `web/home/src/generated/changelog.json` and/or `stats.json`. Once the tag freezes 0.8.6, those entries need the next heading, and generated files and round/count numbers need regeneration.
- **Release sheets**: #945 and #953 edit `release/v0.8.6-owner-steps.md`, `release/v0.8.6-rc-package-docker.md` and/or `release/v0.8.6-release-notes.md` with measurements at `759b8213`; their own bodies say the head is still moving and the measure must be re-run at tag head. #956 already says release sheets belong to the T1281-VANT-MCAEV lane. Also, the owner sheet at `febff2fb` still names measured head `ec4c2332`, so the tag-head measurement remains the owner's call.
- **#975's rationale**: the body says the message-only choice was made because "this close to the tag" a behavior change was riskier. That reason is stale after the tag; recheck whether message-only is still the intended scope.
- **#991's measurements**: measured at `b4497d69` with round 468 in `CHANGELOG.md`; those pre-tag numbers and the current-version changelog placement are stale once the tag lands.
- **#992's measurement**: taken from a pre-tag packed tarball; the wrapping behavior is independent of the tag, but its changelog/generated files are stale in the same way.
- **Dependabot base**: #848, #849 and #850 still target old base `da4da590` (319 behind); their package-lock bumps must be refreshed/re-based against post-tag `axolotl` before landing.

## Packaging check

`labs/` is **not packaged**. `package.json` `files` contains no `labs` entry, and the verified 0.8.6 tarball has 0 entries under `package/labs/` (949 entries total). This report is the only change in this docs/ PR, so nothing packaged is touched.
