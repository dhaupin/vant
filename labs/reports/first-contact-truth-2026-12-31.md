# First-contact truth pass - the five claims, measured on `axolotl`

Measured on `677c2aed` (axolotl after #928). Each row names the claim, the code that
decides it, and the two answers. Four claims agree. One does not, and it is a code
mismatch, so it is reported here rather than edited.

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

## 3. doctor remedies - one names a command that does not exist (CODE MISMATCH)

Every remedy that names a documentation page resolves:

```
OK docs/operations/doctor-security.md   OK docs/security/brain-history.md
OK docs/operations/limits.md            OK docs/security/environment.md
OK docs/security/encryption.md          OK docs/security/model-output-law.md
OK docs/security/known-gaps.md
```

Every remedy that names a CLI verb resolves except one:

```
$ node bin/vant.js audit tamper-status
Unknown argument(s): tamper-status
Usage: vant audit [--out FILE|--out=FILE|--json]
$ echo $?        # 0
```

`vant audit tamper-status` is named by three remedies in `lib/doctor-security.js`
(lines 382, 387 and 414 - the suspect / tampered / rotate-the-anchor-secret rows) and
exists in no bin, no MCP tool and no docs row:

```
grep -rn "tamper-status" --include=*.js . | grep -v node_modules | grep -v '^./tests'
./lib/doctor-security.js:382  'treat the trail as suspect: copy it aside and run `vant audit tamper-status` before any write'
./lib/doctor-security.js:387  'read the tamper journal: `vant audit tamper-status`, then acknowledge it explicitly'
./lib/doctor-security.js:414  'treat the trail as tampered: `vant audit tamper-status`, then rotate the anchor secret'
```

The reader exists and nothing exposes it: `lib/audit.js` keeps the journal at
`.audit-tamper.json` with `tamperStatus()` / `acknowledgeTamper()`, and no `bin/`
file and no `lib/mcp.js` tool calls either one (`grep -rn tamperStatus lib/ bin/`
returns only the definition). So the one scenario where an operator needs a real
path - a torn or rewritten trail - is the scenario where the advice dead-ends.

Two defects for the owning lane, one cause:

- **The remedy names a verb nothing implements.** Either add the verb
  (`vant audit tamper-status [--json]` over `audit.tamperStatus()`, plus an
  `--ack` that calls `acknowledgeTamper()` and records the acknowledgement), or
  point the three remedies at whatever surface does exist. Until then the sentence
  is a promise the CLI refuses.
- **`bin/audit.js` refuses an unknown argument and exits 0.** Measured above. The
  round-25 rule ("a CLI that refuses must not answer 0") is still open on this door,
  so `vant audit tamper-status && next-step` proceeds as if the journal had been
  read.

Suggested pins for the owning lane: `vant audit tamper-status` exits 0 and prints the
journal on a clean trail; it exits non-zero on a torn one; `vant audit --bogus` exits 2;
and a shape pin that every backticked `vant <bin> <verb>` inside `lib/doctor-security.js`
resolves in `bin/`.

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
| doctor remedies | **code mismatch**: `vant audit tamper-status` does not exist, and `bin/audit.js` exits 0 on the refusal |
| README Docker tag vs workflow | agrees (`{{version}}` -> `0.8.6`, pull line uses `v0.8.4`) |
| `/call` security statement | agrees (runs tools) |
| `vant encrypt key` guidance | agrees (one line, stores nothing, doc says so) |
