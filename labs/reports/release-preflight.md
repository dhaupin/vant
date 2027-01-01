# Release preflight checklist

Run the candidate checks on a clean clone of the commit to cut, before promotion. Run the final promotion and sheet gate after the promotion PR merges and `main` is fast-forwarded, before the hand publish and the tag. This checklist is read-only: it promotes nothing, publishes nothing, tags nothing and edits no sheet.

Replace `<version>` with the version in `package.json`.

Reading catches drift; execution catches hooks. Run every step: a sheet can agree with `main` while `prepublishOnly` fails on a clean machine.

Set shell variables once, then run the steps in order. If a command cannot start, stop; a later step cannot repair a missing tree or tool.

## 1. Clone the commit to cut

Selection rule: use the tip of `origin/axolotl` until promotion, and use `origin/main` once it contains `origin/axolotl`.

```bash
V=<version>
WORK=$(mktemp -d)
git clone https://github.com/dhaupin/vant.git "$WORK/vant"
cd "$WORK/vant"
git fetch origin main staging axolotl --tags &&
if git merge-base --is-ancestor origin/axolotl origin/main; then
  CUT_SHA=$(git rev-parse origin/main)
  echo "SELECT: promoted main $CUT_SHA"
else
  CUT_SHA=$(git rev-parse origin/axolotl)
  echo "SELECT: axolotl tip $CUT_SHA"
fi &&
git switch --detach "$CUT_SHA" &&
CUT_SHA=$(git rev-parse --verify 'HEAD^{commit}') &&
echo "PASS: HEAD == $CUT_SHA" &&
npm ci
```

Red: clone, fetch, selection, switch, `CUT_SHA` resolution or `npm ci` fails. The commit may not exist, or the network or lockfile is not ready; do not measure a different checkout.

## 2. Compare the manual-first path in `release.yml` with reality

```bash
V=$(node -p "require('./package.json').version")
MANUAL=$(sed -n "s/^  MANUAL_FIRST_VERSION: '\([^']*\)'/\1/p" .github/workflows/release.yml)
grep -nE 'MANUAL_FIRST_VERSION|already-served|allow-missing-npm-attestation' .github/workflows/release.yml
if [ -z "$MANUAL" ]; then
  echo "RED: MANUAL_FIRST_VERSION unreadable" >&2
  false
elif [ "$V" = "$MANUAL" ]; then
  echo "PATH: hand publish $V before the tag; release.yml skips its npm push"
else
  echo "PATH: lane publish $V; trusted publisher and npm-release approval required"
fi
```

Red: `MANUAL_FIRST_VERSION` is unreadable (exit 1), or the plan does not match the printed path: hand-publish requires the hand publish before the tag, and lane-publish requires the trusted publisher and `npm-release` approval. `release.yml` does not enforce branch ancestry; Step 8 is the promotion gate.

## 3. Check release coverage

```bash
npm run lint:release-coverage
```

Red: exit 1 means an identified commit touching a packaged tree has no `CHANGELOG.md` entry, or the frozen baseline is stale. Add or fix the entry; do not ship. Exit 2 means the range or tag cannot be resolved; fix the clone or tags, because this is not a pass.

## 4. Census the shipped secret surface

```bash
npm run lint:shipped-secrets
```

Red: exit 1 means a new credential or finding appears in the packed file list, or a baseline row or exemption no longer reproduces. Rotate or re-mint the affected shipped stone before freeze, or record the owner's explicit decision in the baseline. Exit 2 means the scan could not measure; treat it as red.

## 5. Rehearse the release path from a clean clone

```bash
bash scripts/release-rehearsal.sh --head "$CUT_SHA"
```

Red: exit 1 names the first failing step; exit 2 means a missing tool, bad option or a work directory inside the checkout. The packed release path is not green at this commit. Fix the failing step, or re-measure and paste both sheets before continuing.

## 6. Run `npm publish --dry-run` on a clean checkout

This uses a second clone at `$CUT_SHA` so `prepublishOnly` runs with no state from earlier steps. Do not add `--ignore-scripts`.

```bash
PUB=$(mktemp -d)
git clone https://github.com/dhaupin/vant.git "$PUB/vant"
git -C "$PUB/vant" switch --detach "$CUT_SHA"
( cd "$PUB/vant" && npm ci && npm publish --dry-run --access public )
```

Red: any `prepublishOnly` (`check:battery`) failure aborts the dry run; publishing would fail the same way. A wrong name, version or `total files` count in the printed Tarball Details is red. `--dry-run` publishes nothing; Step 5 measures the exact bytes and digest.

Known `prepublishOnly` blocker: a red crashtest gate (unknown finding `vant-carriers/traveler-os-integration` and warning count drift `26 > 23`) stops the hand publish; Engineering owns it, and no publish or tag may proceed until Engineering closes it.

## 7. Guard the packed file list

```bash
npm pack --dry-run --json > "$WORK/pack.json"
node - "$WORK/pack.json" "$V" "release/v${V}-owner-steps.md" <<'NODE'
const fs = require('fs');
const [packFile, wantVersion, ownerFile] = process.argv.slice(2);
const raw = JSON.parse(fs.readFileSync(packFile, 'utf8'));
const r = Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
const labs = r.files.filter((f) => f.path.startsWith('labs/'));
if (labs.length) { console.error('PACKED: RED, labs/ entries: ' + labs.length); process.exit(1); }
const sheet = fs.readFileSync(ownerFile, 'utf8');
const m = sheet.match(/\*\*([\d,]+) entries\*\*/);
const sheetEntries = m ? Number(m[1].replace(/,/g, '')) : NaN;
if (r.version !== wantVersion) { console.error(`PACKED: RED, version ${r.version} != ${wantVersion}`); process.exit(1); }
if (r.entryCount !== sheetEntries) { console.error(`PACKED: RED, entries ${r.entryCount} != sheet ${sheetEntries}`); process.exit(1); }
console.log(`PACKED: ${r.entryCount} entries, labs/ absent, version ${r.version}`);
NODE
```

Red: `labs/` entries appear in the pack list, `version` differs from `$V`, or entries differ from the owner sheet's pack statement; the command exits 1. Step 5 checks the exact packed and unpacked bytes and the SHA-256 digest.

## 8. After promotion: confirm `main` and compare both sheets

```bash
bad=0
if ! git fetch origin main staging axolotl --tags; then
  echo "RED: fetch failed" >&2
  bad=1
fi
MAIN_SHA=$(git rev-parse origin/main)
if [ "$(git rev-parse origin/staging)" = "$MAIN_SHA" ]; then
  echo "PASS: staging == main"
else
  echo "RED: staging != main" >&2
  bad=1
fi
if git merge-base --is-ancestor origin/axolotl "$MAIN_SHA"; then
  echo "PASS: axolotl is in main"
else
  echo "RED: axolotl is not in main" >&2
  bad=1
fi
if git diff --quiet "$CUT_SHA" "$MAIN_SHA"; then
  echo "PASS: main tree == CUT_SHA tree"
else
  echo "RED: main tree differs from CUT_SHA; re-run Steps 3-7 on main" >&2
  bad=1
fi
node - "$MAIN_SHA" "release/v${V}-owner-steps.md" "release/v${V}-rc-package-docker.md" "v${V}" <<'NODE'
const fs = require('fs');
const [main, ownerFile, rcFile, tag] = process.argv.slice(2);
const bad = [];
for (const file of [ownerFile, rcFile]) {
  if (!fs.existsSync(file)) bad.push(`${file}: missing`);
}
if (!bad.length) {
  const owner = fs.readFileSync(ownerFile, 'utf8');
  const rc = fs.readFileSync(rcFile, 'utf8');
  const ownerHead = (owner.match(/Measured head:[^\n]*?`([0-9a-f]{7,40})`/) || [])[1];
  const rcHead = (rc.match(new RegExp('tagged `' + tag + '` on the promoted `main` commit `([0-9a-f]{7,40})`')) || [])[1];
  const atMain = (h) => Boolean(h) && main.startsWith(h);
  if (!atMain(ownerHead)) bad.push(`${ownerFile}: measured head ${ownerHead || 'missing'} != main ${main.slice(0, 8)}`);
  if (!atMain(rcHead)) bad.push(`${rcFile}: tag target ${rcHead || 'missing'} != main ${main.slice(0, 8)}`);
  for (const [file, text] of [[ownerFile, owner], [rcFile, rc]]) {
    text.split('\n').forEach((line, i) => {
      if (/tag\s+`?axolotl`?/i.test(line) && !/never|do not|don't/i.test(line)) {
        bad.push(`${file}:${i + 1}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
}
if (bad.length) {
  console.error('SHEET/MAIN: RED\n' + bad.join('\n'));
  process.exit(1);
}
console.log(`SHEET/MAIN: PASS (both sheets name main commit ${main.slice(0, 8)})`);
NODE
sheet_rc=$?
[ "$bad" -eq 0 ] && [ "$sheet_rc" -eq 0 ]
```

Red: `staging` is not `main`, `axolotl` is not in `main`, the `main` tree differs from `CUT_SHA`, or either sheet names a head other than `main`. Promotion is unfinished, the measured tree changed, or the sheets are stale; finish promotion and fix both sheets before the tag. The workflow does not enforce this gate; this step does.

## Before freeze: state all six

- Tag target branch: the selected commit `$CUT_SHA` (promoted `main`); never `axolotl`.
- Hand-published version: `<version>` if it matches `MANUAL_FIRST_VERSION`, otherwise none; state which path publishes by hand.
- Pack numbers and digest: `<entries>` entries, `<packed>` bytes packed, `<unpacked>` bytes unpacked, SHA-256 `<digest>`.
- Shipped-stone secret position: clean, or each recorded finding with its owner decision to rotate or re-mint before freeze.
- CI queue state: required checks green on `$CUT_SHA`, and the queue empty or named.
- Permission holders: who holds npm publish rights, and who holds Docker Hub and `docker-release` approval.
