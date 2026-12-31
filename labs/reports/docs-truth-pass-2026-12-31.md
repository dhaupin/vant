# Docs truth pass, 2026-12-31 - code mismatches for the owning lanes

Branch: `agent/docs-truth-first-words` (from `axolotl` at `de5867da`).
Version: `0.8.6` (unchanged; no tag, publish or release run).

This is the "do not change the code" half of the pass: the docs side was fixed in
the same branch, and each item below is a place where the CODE and the doc disagreed
and the code was not obviously the right one. Every item carries the command and the
two answers so the owning lane can decide without re-measuring.

## 1. `vant encrypt key` prints a label no Vant resolver reads (CLI / encrypt lane)

```console
$ vant encrypt key
ENCRYPT_KEY=3f9c...            # 64 hex chars, one line, exit 0, nothing stored
$ vant key recover --share a --share b
ENCRYPT_KEY=3f9c...            # the same label from the escrow recovery path
```

- `ENCRYPT_KEY` appears in no resolver: `lib/config.js`, `.env.example` and
  `config.example.ini` name `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and
  `VANT_AUTH_KEY` (plus the `VANT_*` aliases) and nothing else. An operator who
  pastes the printed line into `.env` gets a variable the CLI never reads.
- The command prints no reminder that the material is not persisted, and no
  statement of which variable it is good for. `lib/auth.js`'s ephemeral-key
  warning used to point here with "generate one with `vant encrypt key`" and no
  variable name; that half is now fixed on the tip (`5ec1a09c`, T1271-VANT-Q7X3K
  names `vant init` and `VANT_TOKEN_SECRET` with `openssl rand -hex 32`), so the
  guidance at the consumer is right and the emitter is the only silent half.
- Doc side (done): `docs/reference/cli.md` now says exactly what is printed, that
  nothing is stored, and which variables take the value.
- Code side (open): either print the variable name the caller should use
  (`VANT_AUTH_KEY=<hex>` and a one-line "not stored; export it or lose it"), or
  accept `--var <name>`; both spellings would also fix `vant key recover`.

## 2. The pinned docker tag has three spellings and one blank label (release lane)

```console
$ curl -s 'https://hub.docker.com/v2/repositories/dhaupin/vant/tags?page_size=100'
latest   2026-12-26   label org.opencontainers.image.version = 0.8.6
v0.8.4   2026-12-19   label = ''            <-- blank
v0.8.2   2026-04-20   label = 0.8.2
```

- `docker.yml`'s build/push chain is an `if/elif` on the exact ref:
  `refs/heads/main` -> `latest`, `refs/heads/release/v0.8.4` -> `v0.8.4`,
  `refs/heads/release/v0.8.2` -> `v0.8.2` + `latest`, `refs/tags/v*` ->
  `${REF#refs/tags/v}` (no leading `v`), `checkpoint-*` -> `checkpoint-<label>`.
  So the next cut publishes `0.8.6`, a THIRD spelling next to `v0.8.4`/`v0.8.2`.
  Every consumer that pins a version has to know which one applies to which release.
- `v0.8.4` carries an empty `org.opencontainers.image.version` label, so
  `docker image inspect` cannot say which version that image is (the
  pre-`FROM` `ARG VERSION` bug is fixed in the workflow now; that image predates
  the fix or was built without the build-arg).
- The `docker/metadata-action` step (`type=ref,event=branch`, `type=semver`,
  `type=match`) computes tags that the build/push chain never reads: the chain
  hardcodes every tag. It is a dead step that reads like the source of truth.
- Doc side (done): README and the install-time pages pull `latest`;
  `docs/integrations/docker.md` states the chain and the measured tags.
- Code side (open): pick one pinned spelling, add `v<version>` (or `latest`-style
  aliases) for the older lines, and delete or wire the metadata step.

## 3. `vant doctor` reads process env, not `.env` (doctor / audit lane)

Re-measured on the rebased tip (`2dbbb326`, which added the keyless anchor adopt):

```console
$ vant init --yes                       # fresh tree
  ✓ VANT_AUDIT_HEAD_SECRET minted into .env (32-byte audit-head MAC key ...)
$ vant doctor | grep audit-             # shell has NOT exported .env
  ! audit-anchor      [medium] no head anchor: a deleted middle row would verify clean
  ! audit-head-strict [medium] VANT_AUDIT_HEAD_REQUIRE_DEDICATED is not set ...
$ set -a; . ./.env; set +a              # export it
$ vant memory learn docs-anchor-probe hello
$ vant doctor | grep audit-
  ✓ audit-anchor      [medium] anchor verified at seq 1 (dedicated audit-head key)
```

The chain works end to end, and `vant init --reanchor-audit-head` now answers
`✓ audit head already uses the dedicated VANT_AUDIT_HEAD_SECRET (seq 1) - nothing
changed` with exit 0 (on the pre-`2dbbb326` tree the same command refused with
`VANT_AUDIT_HEAD_REQUIRE_DEDICATED requires a dedicated VANT_AUDIT_HEAD_SECRET`,
which is what the previous pass recorded).

What is left for the code lane is the observation, not the fix: `doctor` reports
"no head anchor" for an install whose `.env` holds the secret, because it reads the
process environment. An operator who has just run `vant init` reads two audit warns
that are already answered on disk. Worth considering: have the row say "the secret
is in `.env` but not exported" when the file has it, instead of "no head anchor".

Doc side (done): the `audit-anchor` remedy says `set VANT_AUDIT_HEAD_SECRET`
(`vant init` mints one) and then land one audited action, which is exactly the
sequence above.

## 4. Class, not fixed here: `bin/help.js` points at ~30 unshipped doc pages (CLI lane)

Every `See: docs/...` line in `bin/help.js` (`docs/reference/cli`,
`docs/reference/mcp-tools`, `docs/security/encryption`, ...) names a page the npm
tarball does not ship; the package carries `docs/security/known-gaps.md` only.
`vant help <cmd>` is one of the first things a new user runs, so the same
"readable in the posture it is printed in" rule the doctor remedies now follow
applies here. Left alone in this pass because it is ~30 strings across the whole
help table and it is a CLI-lane change, not a doctor one. The pin added here
(`tests/doctor-remedy-truth.test.js`) covers `lib/doctor-security.js` and
`bin/doctor.js`; widening it to `bin/help.js` is the follow-up.

## Measured and found already true (no change)

- `vant doctor`: 17 checks in the banner, in `bin/help.js`, in
  `docs/reference/cli.md` and in the 17-row table in
  `docs/operations/doctor-security.md`; `doctor --json` reports `total: 17` with
  17 rows.
- `vant qc`: nine round-trips; `9 passed, 0 failed` inside a git checkout and
  `8 passed, 0 failed, 1 skipped` outside one, exactly as
  `docs/getting-started/quick-start.md` says.
- `vant init --yes` writes `.env` mode `0600` with `VANT_TOKEN_SECRET`,
  `VANT_STORAGE_KEY`, `VANT_AUDIT_HEAD_SECRET` and
  `VANT_AUDIT_HEAD_REQUIRE_DEDICATED`, which is what the `secret-file-permissions`
  and `audit-head-strict` remedies promise.
- `vant org grant --capabilities canWrite` and
  `vant org config --set-operator-scopes read,write,spawn,execute` both succeed.
- `vant test-all` is `Passed: 17/17`, so its "17-check self-test" banner is true.
