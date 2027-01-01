# Release preflight checklist

Run this after the promotion PR merges and `main` is fast-forwarded, before the hand publish and the tag. It is read-only: it promotes nothing, publishes nothing, tags nothing and edits no sheet. Replace `<version>` with the version in `package.json`.

Reading catches drift; execution catches hooks. Run every step: a sheet can agree with `main` while `prepublishOnly` fails on a clean machine.

Set the shell variables once, then run the steps in order. If a command cannot start, stop; a later step cannot repair a missing tree or tool.

## 1. Clone the promoted commit

```bash
V=<version>
TAG=v$V
WORK=$(mktemp -d)
git clone https://github.com/dhaupin/vant.git "$WORK/vant"
cd "$WORK/vant"
git fetch origin main staging axolotl --tags
MAIN_SHA=$(git rev-parse origin/main)
git switch --detach "$MAIN_SHA"
npm ci
```

Red: clone, fetch, switch or `npm ci` fails. The tree, network or lockfile is not ready; do not measure a different checkout.

## 2. Compare promotion and `release.yml` with reality

```bash
if [ "$(git rev-parse origin/staging)" = "$MAIN_SHA" ]; then
  echo "PASS: staging == main"
else
  echo "RED: staging != main"
fi
if git merge-base --is-ancestor origin/axolotl "$MAIN_SHA"; then
  echo "PASS: axolotl is in main"
else
  echo "RED: axolotl is not in main"
fi
V=$(node -p "require('./package.json').version")
MANUAL=$(sed -n "s/^  MANUAL_FIRST_VERSION: '\([^']*\)'/\1/p" .github/workflows/release.yml)
[ -n "$MANUAL" ] && echo "MANUAL_FIRST_VERSION=$MANUAL" || echo "RED: MANUAL_FIRST_VERSION unreadable"
if [ "$V" = "$MANUAL" ]; then
  echo "PATH: hand publish $V before the tag; release.yml skips its npm push"
else
  echo "PATH: lane publish $V; trusted publisher and npm-release approval required"
fi
grep -nE 'MANUAL_FIRST_VERSION|already-served|allow-missing-npm-attestation' .github/workflows/release.yml
```

Red: `staging` is not `main`, or `axolotl` is not in `main`: finish promotion before continuing. `MANUAL_FIRST_VERSION` missing means the workflow changed shape; stop and read it. A hand-publish path with a tag-first plan, or a lane-publish path without its trusted publisher, is red. `release.yml` does not enforce branch ancestry: the git checks above are the promotion gate.

## 3. Compare both sheets with `main`

```bash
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
```

Red: a sheet is missing, its measured head or tag target does not match `$MAIN_SHA`, or it tells the reader to tag `axolotl`. Fix both sheets to the promoted commit and re-run; the rehearsal's `sheets` step separately checks their numbers against the tarball.

## 4. Check release coverage

```bash
npm run lint:release-coverage
```

Red: exit 1 means an identified commit touching a packaged tree has no `CHANGELOG.md` entry, or the frozen baseline is stale. Add or fix the entry; do not ship. Exit 2 means the range or tag cannot be resolved; fix the clone or tags, because this is not a pass.

## 5. Census the shipped secret surface

```bash
npm run lint:shipped-secrets
```

Red: exit 1 means a new credential or finding appears in the packed file list, or a baseline row or exemption no longer reproduces. Rotate or re-mint the affected shipped stone before freeze, or record the owner's explicit decision in the baseline. Exit 2 means the scan could not measure; treat it as red.

## 6. Rehearse the release path from a clean clone

```bash
bash scripts/release-rehearsal.sh --head "$MAIN_SHA"
```

Red: exit 1 names the first failing step; exit 2 means a missing tool, bad option or a work directory inside the checkout. The packed release path is not green at this commit. Fix the failing step, or re-measure and paste both sheets before continuing.

## 7. Run `npm publish --dry-run` on a clean checkout

This uses a second clone at `$MAIN_SHA` so `prepublishOnly` runs with no state from earlier steps. Do not add `--ignore-scripts`.

```bash
PUB=$(mktemp -d)
git clone https://github.com/dhaupin/vant.git "$PUB/vant"
git -C "$PUB/vant" switch --detach "$MAIN_SHA"
( cd "$PUB/vant" && npm ci && npm publish --dry-run --access public )
```

Red: any `prepublishOnly` (`check:battery`) failure aborts the dry run; publishing would fail the same way. A wrong version or pack number in the output is red. `--dry-run` publishes nothing.

## 8. Guard the packed file list

```bash
npm pack --dry-run --json > "$WORK/pack.json"
node -e '
const raw = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const r = Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
const labs = r.files.filter((f) => f.path.startsWith("labs/"));
if (labs.length) { console.error("PACKED: RED, labs/ entries: " + labs.length); process.exit(1); }
console.log(`PACKED: ${r.entryCount} entries, labs/ absent, version ${r.version}`);
' "$WORK/pack.json"
```

Red: `labs/` entries appear in the package, or the entry count or version disagrees with the pack statement. Fix `package.json` `files` before freeze; `labs/` work must not change the release artifact.

## Before freeze: state all six

- Tag target branch: the promoted `main` commit `<sha>`; never `axolotl`.
- Hand-published version: `<version>` if it matches `MANUAL_FIRST_VERSION`, otherwise none; state which path publishes by hand.
- Pack numbers and digest: `<entries>` entries, `<packed>` bytes packed, `<unpacked>` bytes unpacked, SHA-256 `<digest>`.
- Shipped-stone secret position: clean, or each recorded finding with its owner decision to rotate or re-mint before freeze.
- CI queue state: required checks green on `<sha>`, and the queue empty or named.
- Permission holders: who holds npm publish rights, and who holds Docker Hub and `docker-release` approval.
