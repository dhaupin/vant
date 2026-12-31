# First-contact truth pass - the five claims, measured on `axolotl`

Measured on `677c2aed` (axolotl after #928). Each row names the claim, the code that
decides it, and the two answers. Four claims agreed with the code on the first pass;
the fifth was a code mismatch, reported here rather than edited in the docs. It is
fixed in round 434 (`vant audit tamper-status` + `vant_audit_tamper`), and section 3
now carries the corrected receipt and the post-fix re-run.

## 1. `vant doctor` check count - agrees

| Source | Answer |
|---|---|
| `node bin/vant.js doctor --security` | `checks=17  status=FAIL  ok=9 warn=6 fail=2 unknown=0` |
| banner (`bin/vant.js:784`) | `Hardening self-check: 17 checks, unknown is not a pass` |
| `docs/reference/cli.md:677` | `Hardening self-check, 17 checks, unknown is not a pass` |

The count is derived from the catalogue, so it moved with the checks. Nothing to fix.

## 2. `vant qc` result count - agrees

| Source | Answer |
|---|---|
| `node bin/vant.js qc` (this checkout, inside git) | `=== vant qc: 9 passed, 0 failed ===` |
| `docs/getting-started/quick-start.md:70` | nine round-trips; `9 passed, 0 failed` inside a git checkout, `8 passed, 0 failed, 1 skipped` outside one |

The skip is the documented `sync --status` posture (round 325), not a silent pass.

## 3. doctor remedies - one named a command that did not exist (FIXED)

Every remedy that names a documentation page resolves:

```
OK docs/operations/doctor-security.md   OK docs/security/brain-history.md
OK docs/operations/limits.md            OK docs/security/environment.md
OK docs/security/encryption.md          OK docs/security/model-output-law.md
OK docs/security/known-gaps.md
```

Every remedy that names a CLI verb resolves now. One did not:

```
$ node bin/audit.js tamper-status          # BEFORE the fix
Unknown argument(s): tamper-status
Usage: vant audit [--out FILE|--out=FILE|--json]
$ echo $?                                   # 2, not 0 (see the correction below)
```

`vant audit tamper-status` is named by three remedies in `lib/doctor-security.js`
(the suspect / tampered / rotate-the-anchor-secret rows) and existed in no bin,
no MCP tool and no docs row. `lib/audit.js` has kept the journal
(`.audit-tamper.json`) and its reader (`tamperStatus()` / `acknowledgeTamper()`)
since round 54, and nothing exposed either one - so the advice dead-ended in the
one scenario it exists for.

**Correction, and it is mine.** This report first claimed the refusal exited 0.
That was a measurement error: `node bin/audit.js tamper-status 2>&1 | head`
reports `head`'s status, not the CLI's. Measured without the pipe, the pre-fix
refusal exited 2. The missing verb was the whole defect; the exit code was
already correct.

### The fix, re-measured on the same door (round 434)

```
$ vant audit tamper-status                       # clean journal
Audit tamper journal: clean (.audit-tamper.json, 0 tear(s) recorded)
$ echo $?                                        # 0

$ vant audit tamper-status                       # after a torn ledger is salvaged
Audit tamper journal: TAMPERED (.audit-tamper.json)
  recorded: 2026-12-31T16:07:10.535Z
  file: .../models/private/<brain>/.audit.json
  bytes: 500
  salvaged entries: 2
  evidence copy: .../.audit.json.corrupt-2026-12-31T16-07-10-531Z
  recoverable: yes
  reason: Unterminated string in JSON at position 500 (line 21 column 36)
  tears recorded: 1
  acknowledge with: vant audit tamper-status --ack
$ echo $?                                        # 1

$ vant audit tamper-status --json                # the same answer, machine mode
{ "tampered": true, "count": 1, "at": "...", "salvagedEntries": 2, ... }   # exit 1

$ vant audit tamper-status --ack --by truth-pass
Acknowledged the tear recorded at 2026-12-31T16:07:10.535Z (by truth-pass at ...).
The acknowledgement is itself a journal record, so the trail keeps the evidence.
$ echo $?                                        # 0

$ vant audit tamper-status                       # the read goes back to clean,
Audit tamper journal: clean (.audit-tamper.json, 1 tear(s) recorded)   # the tear stays counted
$ echo $?                                        # 0

$ vant audit frobnicate                          # a typo names the accepted set
Unknown argument(s): frobnicate
Accepted: --out FILE | --out=FILE | --json | tamper-status [--json] [--ack] [--by NAME]
Usage: vant audit [--out FILE|--out=FILE|--json]
Usage: vant audit tamper-status [--json] [--ack] [--by NAME]
$ echo $?                                        # 2
```

The door answers the same pair as `vant_audit_tamper` (`ack: true` writes the
acknowledgement), and `tests/audit-tamper-status.test.js` pins all of it: the
clean control, the tear, the ack, the refusal, and S8 - which reads every
`vant audit ...` command a doctor remedy names and asserts the CLI accepts it,
so the sentences cannot drift back into dead ends.

## 4. The README's Docker tag - agrees with what the workflow mints

`README.md:44` states the shape difference and `:46`/`:50` pull the tag that exists:

```
# Docker Hub currently serves latest, v0.8.4, and v0.8.2. When the v0.8.6
# tag is cut, docker.yml publishes dhaupin/vant:0.8.6 (no leading "v"),
# so that tag is not pullable yet.
docker pull dhaupin/vant:v0.8.4
```

`.github/workflows/docker.yml` mints `type=semver,pattern={{version}}`, which renders a
git tag `v0.8.6` as `0.8.6` (no leading `v`), so the comment is right and the pull line
uses a tag that exists. Nothing to fix. (A future release sheet should flip the pull
line to `dhaupin/vant:0.8.6` at the same moment the tag is published.)

## 5. `POST /call` - the security statement matches the code

`README.md:134`: "the REST sidecar's `POST /call` still runs tools". `docs/reference/rest-api.md:89`
says the same while describing the CORS rule ("cannot read this door's answers or drive
`POST /call`, which runs any registered tool"). No page in `README.md`, `docs/reference/rest-api.md`
or `docs/security/` calls `/call` health-only (`grep -rn "health-only\|health only"` is empty).
Nothing to fix.

## 6. `vant encrypt key` - the doc matches the emitted line exactly

```
$ node bin/vant.js encrypt key
ENCRYPT_KEY=b2625b00...2e42        # one line, 64 hex chars, nothing else
```

`docs/reference/cli.md:613` says exactly that, and adds the part a first user needs:
the command stores nothing and prints no reminder, the `ENCRYPT_KEY` label is not a
variable Vant reads, and the value belongs in `VANT_AUTH_KEY`, `VANT_TOKEN_SECRET` or
`VANT_STORAGE_KEY`. `bin/encrypt.js:144-154` mints `Encrypt.key(32)` and prints the one
line, so the doc is honest about the ephemeral key rather than promising a warning the
command never emits. Nothing to fix.

## Summary

| Claim | Verdict |
|---|---|
| doctor check count vs banner and docs | agrees (17) |
| qc result count vs docs | agrees (9 / 8+1 skipped) |
| doctor remedies | **was a code mismatch, now fixed**: `vant audit tamper-status` exists (round 434); the refusal exits 2 and names the accepted set |
| README Docker tag vs workflow | agrees (`{{version}}` -> `0.8.6`, pull line uses `v0.8.4`) |
| `/call` security statement | agrees (runs tools) |
| `vant encrypt key` guidance | agrees (one line, stores nothing, doc says so) |

## Aftermath: what the merge itself found (round 437)

Two failures appeared only AFTER the round's work landed, and neither is about the
words a new user reads. They are recorded here because the next lane pays them
otherwise.

### 1. The release-coverage gate grades a commit against this file

`scripts/release-coverage.js` (round 433, `npm run lint:release-coverage`) reads
`v<last tag>..HEAD`, takes every non-merge commit that touches a packaged tree and
carries an identity (a task key or a squash-merge PR number), and fails when this
file never names that identity. The first post-merge run named two:

```
RELEASE COVERAGE: FAIL - 2 commit(s) in v0.8.4..HEAD carry an identity but no CHANGELOG entry:
  06a501401 #943 - fix: the tamper door ...
  72868df1b #948 - fix: a brain at the models root is brain content, never seeded over
```

`#948` was already on `axolotl` before this round merged, so the tip was red on
`ci` and `sweep (4)` for a reason no branch owned. Both identities are on the tip
now (Round 440 for `#948`, and the Round 437 heading for `#943`), and neither was
added by the branch that caused it - which is the cost of a gate that grades a
squash-merge number the branch could not know. The lesson for a docs lane: **a round entry that does not carry the
squash-merge number is a release-coverage failure**, and a squash merge mints a
number nobody knew while the branch was open - the number a PR gets is not the
number the branch's own commits can cite.

### 2. A PR head with a slash in it gets no push coverage

`.github/workflows/test.yml` triggers `push` on `branches: [main, staging, 'agent-*',
axolotl]`, and `agent-*` does not match `agent-docs/tamper-door` (a glob does not
cross `/`). So a head named the way this lane names heads is graded ONLY by the
`pull_request` event - and on this queue that event went missing for a pushed head:
`GET /actions/runs?head_sha=<sha>` answered `total_count: 0` for a branch whose PR
was open, twice, across a reopen. The workaround used here was to push the identical
commit to a second branch that does match (`agent-tamper-door`), which fired the
push lane and went green (25 jobs, 0 failures).

The durable fix belongs to the CI lane, not this one: add `'agent-*/*'` to the push
branches, or keep heads slash-free. Recorded here because the symptom (a PR with no
checks at all) reads like a broken workflow rather than a glob.

### 3. A shipped path arrived without its shipping decision

`tests/npm-tarball.test.js` T5b refuses a `web/` path that ships with no written
reason: every class needs either a `SHIPPING_ROWS` entry or a negation in
`package.json files`. `e137873e` (the packaging-guard lane) moved the app build guard to
`web/kit/scripts/require-app-deps.js` and added `web/kit/` to `files`, so the tarball
grew a class the table had never heard of:

```
✗ T5b every shipped web/ path has a written shipping row: 1 web/ path(s) ship with no decision: 1x web/kit/scripts
```

The `web-kit` row now covers `scripts/` with its reason (the shipped frontends' own
npm scripts run that guard, so an installed `web/dashboard` dies on MODULE_NOT_FOUND
without it). Worth remembering on this lane: a path that ships is a claim, and the
claim lives in the table a gate reads - `package.json files` alone is half of it.
