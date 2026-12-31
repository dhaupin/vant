# First-contact truth pass — the five claims, measured

**Lane:** docs (mirror of the Freebuff docs lane). **Tip measured:** `axolotl` at `32e9eee7` (after #974).
**Method:** for each claim, find the code that decides it, then compare what the docs and the banner say. A doc is fixed only when the code is right; a code defect is reported here, not changed.

**Result:** four of the five claims are already true at this tip (earlier rounds fixed them), one is a real, narrow defect in a doctor remedy. The evidence for each is below, so the next agent can skip the re-measurement.

---

## 1. `vant doctor` check count — TRUE

| Surface | Answer |
|---|---|
| `node -e "require('./lib/doctor-security.js').CHECKS.length"` | **17** |
| `vant doctor --json` → `.total` | **17** |
| bare `vant` banner | `vant doctor  Hardening self-check: 17 checks, unknown is not a pass` |
| `bin/help.js:24` | `Hardening self-check - 17 checks, unknown is not a pass` |
| `docs/reference/cli.md:691` | `Hardening self-check, 17 checks, unknown is not a pass` |

All five agree. (The round that made this true is the one that moved the catalogue from 11 to 17 rows; nothing to do.)

## 2. `vant qc` result count — TRUE

| Posture | Answer |
|---|---|
| git checkout (`node bin/vant.js qc`) | `=== vant qc: 9 passed, 0 failed ===` |
| packed install, no `.git` (`npx vant qc`) | `=== vant qc: 8 passed, 0 failed, 1 skipped ===` (skip reason printed: `sync --status: this install is not a git checkout`) |
| bare `vant` banner | `vant qc  First-user self-check battery: 9 round-trips` |
| `docs/getting-started/quick-start.md:72` | `Nine end-to-end round-trips … The sync check is skipped outside a git checkout, so that run prints '8 passed, 0 failed, 1 skipped'. … '9 passed, 0 failed' means the install is wired correctly` |

The docs state **both** postures and the banner states the check count, which is the number of round-trips (not the number that pass). No contradiction.

## 3. Doctor remedies naming a path — ONE REAL DEFECT (reported, not fixed)

Measured in a **packed install** (`npm pack` → `npm i ./vant-os-0.8.6.tgz` → `vant init --yes`), because that is the posture where a package-relative path can be absent:

```
$ npx vant doctor --json | jq '.counts, .exitCode'
{ "ok": 13, "warn": 4, "unknown": 0, "fail": 0 }   0        # healthy install, no path complaints
```

Every remedy in that posture is actionable: the three that name documentation name an **HTTPS URL** (`brain-at-rest` → `…/docs/security/encryption.md`, `brain-history` → `…/brain-history.md`, `gate-strict` → `…/environment.md`), and the rest name operator files (`config.ini`, `.env`, `lib/server.js`), not shipped docs.

The defect is the one row whose reader is package-relative. Reproduced by removing the page from the install:

```
$ mv node_modules/vant-os/docs/security/known-gaps.md /tmp/kg.bak
$ npx vant doctor --json | jq '.rows[] | select(.id=="known-gaps-page")'
{
  "id": "known-gaps-page",
  "status": "unknown",
  "detail": "docs/security/known-gaps.md was not readable",
  "remedy": "check the docs/ tree is present"
}
$ echo $?        # doctor exit
2
```

**The two answers:**

- **Code** (`lib/doctor-security.js` `checkKnownGaps` + the facts gatherer near `pageRoots = [path.resolve(__dirname, '..'), cwd]`): the page is read from the **package root** first — `node_modules/vant-os/docs/security/known-gaps.md` — and only then from the operator's cwd.
- **Remedy**: `check the docs/ tree is present`, which names a `docs/` tree **relative to the operator's cwd**. In an install that tree does not exist and never will; the file lives inside the package. The `detail` names the file the same way, without saying which root was tried, so an operator cannot tell whether the page is missing from the package or from their own tree.

Owning lane: doctor (`lib/doctor-security.js`). Suggested shape, not applied here: name the resolved path in `detail` (or both roots tried) and make the remedy `reinstall the package — the page ships in node_modules/vant-os/docs/security/` when the package root was the miss. Pinned by `tests/doctor-security.test.js` (D1 counts the catalogue; a remedy-wording pin would be new).

## 4. README Docker tag vs the tag the workflow mints — TRUE

**Code** (`.github/workflows/docker.yml`, build and push chains):

| Ref | Image tag minted |
|---|---|
| `refs/tags/v0.8.6` | `TAG_VERSION="${REF#refs/tags/v}"` → **`dhaupin/vant:0.8.6`** (no leading `v`) |
| `refs/heads/release/v0.8.4` | **`dhaupin/vant:v0.8.4`** |
| `refs/heads/release/v0.8.2` | **`dhaupin/vant:v0.8.2`** (+ `:latest`) |
| `refs/heads/main` | `:latest` |

So the **existing** tags are `v0.8.x` (legacy release-branch arms) and the **release tag** mints `0.8.6` (the arm strips the `v`). That split is the trap the claim describes.

**Docs** already say exactly that, in the two places a new user reads:

- `README.md:43-46`: `Docker Hub currently serves latest, v0.8.4, and v0.8.2. When the v0.8.6 tag is cut, docker.yml publishes dhaupin/vant:0.8.6 (no leading "v")` — and the runnable example pulls `dhaupin/vant:v0.8.4`, a tag that exists today.
- `docs/integrations/docker.md:96`: names both conventions and the reason (`refs/tags/v*` strips the `v`, the two legacy release branches keep it).
- `docs/getting-started/quick-start.md:22`: `The v0.8.6 tag will publish dhaupin/vant:0.8.6 (no leading v) … so that tag is not pullable yet`.

No doc change needed. **Named for the record:** the two conventions are a foot-gun for anyone who assumes symmetry; if the arms are ever unified, `docker.yml`, `README.md`, `docs/integrations/docker.md`, `docs/getting-started/quick-start.md` and `docs/operations/release.md:21` move together.

## 5. "`/call` is health-only" — TRUE (no such claim remains)

| Surface | Answer |
|---|---|
| `README.md:134` | `the REST sidecar's POST /call still runs tools` |
| `README.md:110` | `the MCP door IS the headless API … with a small REST sidecar (/health and POST /call)` |
| `bin/help.js:620` | `a REST sidecar that keeps /health and POST /call (any registered tool)` |
| `bin/vant.js:962` | `keeps /health, POST /call (any registered tool)` |
| `lib/server.js:1295` | `url === '/call' && req.method === 'POST'` → dispatches any registered tool |
| `docs/dashboard/hobbyist.md:28` | `the REST sidecar … (/health, POST /call for any registered tool, and the registered routes; only /tools and /brain are retired, both 410)` |

A grep for `health-only` / `only … /health` across the tree finds no security statement claiming the sidecar is health-only. Nothing to fix.

## 6. `vant encrypt key` guidance — TRUE, with a UX gap (reported)

**What the command emits** (`bin/encrypt.js`, the `key|genkey` arm):

```
$ vant encrypt key
ENCRYPT_KEY=4badbbcc…27e02d          # exactly one line, 64 hex chars, nothing else
```

It stores nothing, prints no reminder, and mints a fresh random key per invocation.

**What the docs say** (`docs/reference/cli.md:627-630`):

> `vant encrypt key` prints exactly one line: ENCRYPT_KEY=<64 hex chars>, which is 32 bytes of material for VANT_AUTH_KEY, VANT_TOKEN_SECRET or VANT_STORAGE_KEY. Copy the value only (the ENCRYPT_KEY label is not a variable Vant reads) and save it somewhere safe: the command stores nothing and prints no reminder before exit.

The doc matches the code line for line, including the absence of a reminder — so the "ephemeral-key warning" claim is already handled on the docs side. `vant encrypt --help` says only `Generate encryption key` and makes no ephemerality claim, so it is not a lie either.

**Reported, not fixed (UX, code side):** a first-time user reading the CLI alone has no way to know the key is random-per-run and persisted nowhere — that guidance lives only in `docs/reference/cli.md`. A one-line stderr hint (`save this value: the command stores nothing`) would close it; it is a behaviour change to a documented one-line contract, so it belongs to the encrypt lane, not to a docs pass.

---

## What was fixed in this pass

The resumed task (`vant audit tamper-status` answering `clean` / exit 0 on a torn ledger) was a genuine defect and is fixed in **#974**: the door reads the ledger before answering (the read is the detector), a repeated read of the same torn bytes no longer appends a journal row or a second evidence copy, the pin no longer pre-reads the ledger, and both docs rows now say what to do on exit 1.

The five claims above needed no doc edit; the receipts are here so the next pass starts from measurement rather than from the brief.

---

## Process finding: `release-coverage` R7 and the squash-merge identity

`scripts/release-coverage.js` grades the REAL tree (`v0.8.4..HEAD`) and requires every commit that carries a PR identity to be named in `CHANGELOG.md`. A squash merge appends `(#N)` to the subject *after* the changelog entry was written, so the merge commit is always unnamed at the moment it lands:

```
$ git reset --hard origin/axolotl && node scripts/release-coverage.js
RELEASE COVERAGE: FAIL - 1 commit(s) in v0.8.4..HEAD carry an identity but no CHANGELOG entry:
  a21aa5479 #983 - docs: measure the five first-contact claims and report the one that is wrong (#983)
```

Measured while landing this very pass: the tip went red for #974, #979, #976 and then #983, one per merge, and each red blocks `sweep (N)` for every other open PR.

The gate's own message names the remedy — "name the identity in the round that describes it" — and the naming commit must itself carry **no** `(#N)` in its subject, or the regress never terminates. That is what the repair commit for #983 does (pushed straight to `axolotl`, docs only).

For the owning lane: either exempt a squash merge whose entry exists under a different identity (the round already names the work), or have the release lane append the identity to the round it already wrote. Until then, expect one docs-only naming commit after every merge that adds a round.
