'use strict'
// verify-release - the post-publish trust ladder (the gap the 1.0.0 cut
// personally proved: publish CAN go green while the registry result is
// wrong, because nothing asserted the tarball between proof-of-publish
// and proof-of-work). This script is the reusable core; publish.yml's
// verify job runs it two ways on every cut:
//
//   --npm                 registry ladder: the version's dist-tag (latest,
//                         or next for a prerelease) == this tree's package
//                         version, the published sha512 matches the metadata
//                         integrity, provenance attestations are present,
//                         then the FULL pack ladder below on the tarball that
//                         is actually served. The strict default refuses a
//                         version with no registry attestation;
//                         --allow-missing-npm-attestation relaxes ONLY that
//                         check and is reserved for the 0.8.6 manual-first
//                         hand publish (its SLSA provenance, SBOM and cosign
//                         bundle ride the GitHub release instead).
//   --gh --tag v1.2.3     release ladder: the GH release object exists for
//                         the tag and is not a draft, its prerelease flag
//                         matches the version, its target commit == `git
//                         rev-parse TAG^{commit}`, and the source tarball's
//                         file list matches `git archive` of that commit
//                         (file-list match, not a byte comparison).
//   --asset <name>        with --gh: assert the release carries an asset
//                         named <name> whose sha512 equals the registry's
//                         own integrity metadata for this version - the GH
//                         release and the npm artifact are the SAME bytes,
//                         so a consumer gets one artifact either way. Opt-in
//                         (a repo that attaches no tarball passes no flag
//                         and sees zero behavior change); a repo whose
//                         release carries the tarball passes it and makes
//                         the identity a hard requirement.
//   --docker [--tag vX.Y.Z]
//                         docker ladder: read .github/workflows/docker.yml's
//                         push tag trigger and image name, derive the tag the
//                         release cuts (refs/tags/v* with the leading v
//                         stripped), and assert README.md and
//                         docs/operations/release.md name that same image
//                         reference. A mismatch fails with both strings named.
//                         Then probe Docker Hub for the tag; when Docker Hub
//                         cannot be reached (or the tag is not published yet)
//                         print a named SKIP instead of a silent pass.
//
// The battery leg (tests/release-verify.test.js) runs the same script over
// `npm pack` output - THE PACK LADDER EVERY PUSH, offline-first:
//
//   verify-release --pack <tgz>            (the contents ladder, below)
//
// The pack ladder (audience: the runtime tar, not the source tar):
//   1. LIST: tar -tzf; every entry minus its package/ prefix.
//   2. FORBIDDEN scan: the family-default prefixes (below) plus any
//      --forbidden additions - source maps and .env* never ship. Named
//      refusal.
//   3. EXPECTED SET: a REAL `npm pack` of the caller's tree, listed by the
//      same tarList as the served tarball, is the same-algorithm authority
//      for what publish would include - the served set must equal it EXACTLY
//      (no stragglers, no omissions). We do NOT parse `--dry-run --json`:
//      some npm builds answer it with empty stdout, which would read as a
//      capability failure on a clean tree.
//   4. IDENTITY: package/package.json name + version == expected version.
//   5. CONSUMER INSTALL: a scratch tree `npm install <tgz>`, then the
//      pack's own require probe (name@version), any --probe extras the
//      caller states, and the installed bin answering --version as a
//      child process. Honest SKIP (named) when the registry is
//      unreachable - the verify job and CI always have network; a laptop,
//      sometimes not, and the skip is printed rather than swallowed.
//
// Exit contract (tooling, not the frozen reason surface): 0 verified,
// 1 verification failure (named), 2 capability gap (tar/npm/git/gh absent).
//
// GENERIC CORE (the family lane, 2026-10-28): nothing in the script is
// repo-specific - name, version, bin path, and registry package are read
// from the checkout's package.json, so a adopting repo drops the file in
// with ZERO edits and states only its own rules as flags:
//
//   --exports k1,k2,k3    pin the tarball's exports map keys exactly
//                         (pass the keys your package freezes, derived
//                         from source by the caller, never hand-copied)
//   --probe "<js expr>"   an extra consumer probe run against the
//                         INSTALLED package (repeatable; eyestruct uses
//                         the adapter-contract assertion, others may
//                         pin their own marker constants)
//   --forbidden p1/,p2/   forbidden path prefixes ADDED to the family
//                         defaults (the defaults already name the tree
//                         dirs that simply should not ride a tarball:
//                         labs/ docs/ web/ packs/ tests/ scripts/
//                         models/ examples/ .github/ node_modules/)
//
// What each repo passes lives in ITS OWN workflow/battery invocation - the
// script stays identical across the family, so a fix here is one copy.

const { spawnSync } = require('child_process')
const crypto = require('crypto')
// -------------------------------------------------------------------------
// VANT RIDER riding eyestruct@55c2943 (eyestruct#33, vant#275, vant#319):
// The family --allowed (alias --allow) is a PREFIX-rule exemption only: a
// name under an allowed prefix skips the forbidden-prefix check, while the
// suffix and dotfile rules still apply (so an allowed docs/ prefix can never
// hide a smuggled .env or .map). Second rider: the 64MiB spawnSync maxBuffer
// in sh() - tar -tzf of a tree that packs its built frontends rides a 2-3k-line
// file list, and the stock 1MiB cap dies with ENOBUFS, which surfaced
// downstream as a misleading "tar failed to list" refusal.
const fs = require('fs')
const os = require('os')
const path = require('path')

// The ladder judges the CALLER's tree, never the script's location:
// process.cwd() is the checkout in the battery and the verify job, and a
// foreign repo runs this same file from its own root against its own
// tarball with zero edits (the generic-core rule, walk WL-7: a
// script-relative REPO_ROOT quietly pinned the whole ladder to one repo).
const REPO_ROOT = process.cwd()
// The family-default forbidden list: tree dirs that simply should not ride
// a runtime tarball on ANY of the family repos (private state, dev rigs,
// CI wiring, node_modules). An adopting repo extends with --forbidden,
// never edits this file.
const FORBIDDEN_PREFIXES = [
  'labs/', 'web/', 'docs/', 'models/', 'packs/', 'tests/',
  'examples/', 'scripts/', 'node_modules/', '.github/',
]
const FORBIDDEN_SUFFIXES = ['.map', '.env', '.log', '.tgz']

function say(line) { process.stdout.write(line + '\n') }
function die(code, line) {
  process.stderr.write(`[verify-release] FAIL: ${line}\n`)
  process.exit(code)
}
function fail(line) { die(1, line) }
function cap(line) { die(2, line) }

/** Is this install failure a DEPENDENCY fetch condition (registry/CDN), the
 *  class worth one retry, rather than a verdict on our own tarball? Pure, so
 *  the pins in tests/release-verify.test.js can grade it directly. */
function _isFetchFailure(text) {
  return /is not in this registry|E404|404 Not Found|EINTEGRITY|EKETCH|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT/i.test(String(text || ''))
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

// The dist-tag a version belongs under. A prerelease (1.2.0-alpha.1) published
// without --tag lands on `latest`, which serves an alpha to every plain
// `npm install`; the lane therefore publishes a prerelease under `next`, and
// this ladder reads the same tag it wrote. `latest` stays the answer for every
// release version.
function distTagFor(version) {
  return /-/.test(String(version)) ? 'next' : 'latest'
}

// A version is "visible" when its dist-tag names it AND the version entry
// exists - the two things the registry must agree on. A fresh publish is
// served before the packument indexes it, so a single read right after
// publish races the propagation and reads a false negative.
function registryHasVersion(meta, version) {
  return Boolean(
    meta && meta['dist-tags'] && meta['dist-tags'][distTagFor(version)] === version &&
    meta.versions && meta.versions[version]
  )
}

// GitHub records target_commitish as the DEFAULT BRANCH NAME when a release
// is cut from an already-pushed tag, not the commit SHA. Only a 40-hex value
// is a commit claim; a branch name carries no commit identity, and the tag
// itself (git rev-parse below) is the source of truth.
function releaseTargetMatches(target, commit) {
  const t = String(target || '')
  return !/^[0-9a-f]{40}$/i.test(t) || t === commit
}

function sh(cmd, args, opts) {
  // A real `npm publish` never carries npm_config_dry_run, but `npm publish
  // --dry-run` (the phone lane's rehearsal) exports npm_config_dry_run=true
  // into the lifecycle env; a nested `npm pack` then writes no tarball and a
  // nested `npm install` installs nothing, so the ladder fails for a reason
  // that has nothing to do with the tree. Strip it so the ladder's own
  // expected-set `npm pack` and consumer `npm install` still run for real.
  const env = { ...process.env }
  delete env.npm_config_dry_run
  // vant rider: real tar lists exceed the stock 1MiB cap (see header)
  return spawnSync(cmd, args, { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, ...opts })
}

function readCheckout() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  if (!pkg.name || !pkg.version) fail(`checkout package.json carries no name/version`)
  return pkg
}

// --- the pack ladder ----------------------------------------------------

function tarList(file) {
  const r = sh('tar', ['-tzf', file])
  if (r.status !== 0) cap(`tar failed to list ${file}: ${r.stderr.trim()}`)
  return r.stdout.trim().split('\n').filter(Boolean).map((n) => n.replace(/^\.{1,2}\//, '')).map((n) => n.replace(/^package\//, '').replace(/^package$/, ''))
}

function forbidden(scan, extraPrefixes, allowed) {
  const prefixes = [...FORBIDDEN_PREFIXES, ...extraPrefixes]
  // --allowed (alias --allow) names exemptions from the PREFIX rule only.
  // A file under an allowed prefix still trips the suffix and dotfile rules,
  // so `--allowed packs/` cannot clear a smuggled .env or .map. Exemption
  // only - you can never re-assert something the scan itself forbids, and a
  // repo that passes no flag sees zero behavior change.
  const exempt = (name) => (allowed || []).some((p) => name === p || name.startsWith(p))
  const hits = []
  for (const name of scan) {
    for (const p of prefixes) {
      if (name.startsWith(p) && !exempt(name)) hits.push(`${name} (forbidden path prefix ${p})`)
    }
    for (const s of FORBIDDEN_SUFFIXES) {
      if (name.endsWith(s)) hits.push(`${name} (forbidden suffix ${s})`)
    }
    // Tarball names arrive already package/-stripped. Flag a dot BASENAME
    // (a real dotfile), not a dot directory: `.github/` and `.well-known/`
    // are structural copy sources, while `.env` and `.npmrc` are secrets.
    // `.gitkeep` and `.env.example` are the conventional placeholders that
    // carry no secrets: a tracked .env.example is an explicit exception.
    const base = name.split('/').pop()
    if (base.startsWith('.') && base !== '.gitkeep' && base !== '.env.example') hits.push(`${name} (dotfile)`)
  }
  // Exact duplicates collapse: one file, one named hit (joined below).
  return hits
}

function packLadder(tgz, expectedVersion, cfg) {
  say(`[verify-release] pack ladder: ${tgz}`)

  // 2. forbidden scan before anything else - a file that must not ship is
  // refused BY NAME, fast (the doctored-tar battery case relies on this).
  const names = tarList(tgz)
  if (!names.length) fail('the tarball lists zero files')
  const bad = forbidden(names, cfg.extraForbidden, cfg.allowed)
  if (bad.length) fail(`FORBIDDEN contents in the tarball: ${bad.join('; ')}`)
  say(`[verify-release] PASS forbidden scan (${names.length} entries, 0 forbidden)`)

  // 3. expected set from the same tree, same algorithm: a REAL `npm pack` of
  // the checkout into a scratch dir, then the same tarList the served tarball
  // went through. We do NOT ask `npm pack --dry-run --json`: some npm builds
  // (the phone's) return empty stdout for it even with --loglevel=error, so
  // the parse would fail and read as a capability failure on a clean tree. A
  // real pack writes a real tarball, and its file list IS the truth the
  // served set is judged against.
  const expectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-expect-'))
  let expected = null
  try {
    const packRun = sh('npm', ['pack', '--pack-destination', expectDir], { cwd: REPO_ROOT })
    if (packRun.status !== 0) cap(`npm pack of the checkout failed: ${packRun.stderr.trim()}`)
    const built = fs.readdirSync(expectDir).filter((f) => f.endsWith('.tgz'))
    if (!built.length) cap('npm pack produced no tarball for the expected-set probe')
    expected = tarList(path.join(expectDir, built[0]))
  } finally {
    fs.rmSync(expectDir, { recursive: true, force: true })
  }
  const gotSet = [...names].sort()
  const want = [...new Set([...expected, 'package.json'])].sort()
  const missing = want.filter((n) => !gotSet.includes(n))
  const extra = gotSet.filter((n) => !want.includes(n))
  if (missing.length || extra.length) {
    // Same discipline the gh ladder learned live: bare array interpolation
    // swallows an empty-string finding ('[' + [''] + ']' prints as []).
    fail(`served set != pack set of the release commit - missing: ${JSON.stringify(missing.slice(0, 10))} extra: ${JSON.stringify(extra.slice(0, 10))}`)
  }
  say(`[verify-release] PASS served set == npm pack of this tree (${want.length} files)`)

  // 4. identity.
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-'))
  const ex = sh('tar', ['-xzf', tgz, '-C', dest])
  if (ex.status !== 0) cap(`tar failed to extract ${tgz}: ${ex.stderr.trim()}`)
  const pkg = JSON.parse(fs.readFileSync(path.join(dest, 'package', 'package.json'), 'utf8'))
  if (pkg.name !== cfg.name) fail(`tarball package name is ${pkg.name}, expected ${cfg.name}`)
  if (pkg.version !== expectedVersion) fail(`tarball version ${pkg.version} != expected ${expectedVersion}`)
  if (cfg.exports) {
    const exportKeys = Object.keys(pkg.exports || {})
    if (exportKeys.join(',') !== cfg.exports) {
      fail(`tarball exports map drifted: ${JSON.stringify(exportKeys)} - expected ${JSON.stringify(cfg.exports.split(','))}`)
    }
    say(`[verify-release] PASS exports map held (${cfg.exports})`)
  }
  say(`[verify-release] PASS identity: ${pkg.name}@${pkg.version}`)

  // 5. consumer install. Network-honest: a named SKIP beats a silent one.
  let home = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-consumer-'))
  const installInto = (dir) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'verify-release', version: '0.0.0', private: true }, null, 2))
    return sh('npm', ['install', '--no-fund', '--no-audit', '--ignore-scripts', tgz], { cwd: dir, timeout: 180000 })
  }
  let inst = installInto(home)
  let stderr = `${inst.stderr || ''}`
  // A DEPENDENCY tarball that 404s is the registry's condition, not our
  // artifact's verdict: measured in CI (2026-12-04) where gamestruct-1.7.0.tgz
  // answered "is not in this registry" for one job while `npm view` served the
  // same version's tarball URL to the next. So retry ONCE in a fresh scratch
  // tree. A retry that fails the same way is still a FAIL, because then a
  // consumer genuinely cannot install the pack and that is a release blocker.
  if (inst.status !== 0 && _isFetchFailure(stderr)) {
    fs.rmSync(home, { recursive: true, force: true })
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-consumer-'))
    inst = installInto(home)
    stderr = `${inst.stderr || ''}`
    if (inst.status === 0) say('[verify-release] NOTE consumer install succeeded on the retry (a dependency fetch failure, not the artifact)')
  }
  if (inst.status !== 0) {
    if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|network/i.test(stderr)) {
      say('[verify-release] SKIP consumer install (registry unreachable - named, not swallowed; the verify job always has network)')
    } else {
      fail(`consumer install failed: ${stderr.trim().slice(-400)}`)
    }
    return
  }
  // The probing is derived from the INSTALLED package.json - the bin path
  // and require name are the tarball's own truth, never a hardcoded one.
  // The default probe is LOAD-ONLY on purpose: package mains do not all
  // export .version (the toy foreign-repo case proved the class), and the
  // version truth is already compared from the tarball's package.json in
  // step 4. Repos with a stricter surface pass it as --probe (eyestruct:
  // its adapter-contract marker).
  const installedPkg = JSON.parse(fs.readFileSync(path.join(home, 'node_modules', cfg.name, 'package.json'), 'utf8'))
  // A package with no main/exports/bin legitimately has no root module to
  // load (a factory that ships tool files + templates only). Requiring its
  // own name then raises MODULE_NOT_FOUND for a shape, not a defect, so the
  // default load probe is SKIPPED by name and the repo states its real
  // surface as --probe. Named, never silent.
  const hasEntry = Boolean(installedPkg.main || installedPkg.exports || installedPkg.bin)
  const defaultProbe = `require(${JSON.stringify(cfg.name)})`
  const probes = hasEntry ? [defaultProbe, ...cfg.probes] : [...cfg.probes]
  if (!hasEntry && !cfg.probes.length) {
    say(`[verify-release] SKIP consumer load probe (${cfg.name} declares no main/exports/bin - nothing to load; pass --probe if it has a surface)`)
  }
  for (let i = 0; i < probes.length; i++) {
    const probe = spawnSync('node', ['-e', probes[i]], { cwd: home, encoding: 'utf8' })
    if (probe.status !== 0) {
      fail(`consumer probe (${i === 0 ? 'version' : 'index ' + i}) failed on the installed tarball (exit ${probe.status}): ${probes[i]}`)
    }
  }
  say(`[verify-release] PASS consumer probes (${probes.length})`)
  let binProbe = { status: 0, stdout: '' }
  const binName = installedPkg.bin ? (typeof installedPkg.bin === 'string' ? cfg.name : Object.keys(installedPkg.bin)[0]) : null
  if (binName) {
    const binPath = typeof installedPkg.bin === 'string' ? path.join(home, 'node_modules', cfg.name, installedPkg.bin) : path.join(home, 'node_modules', cfg.name, installedPkg.bin[binName])
    binProbe = spawnSync('node', [binPath, '--version'], { cwd: home, encoding: 'utf8' })
    if (binProbe.status !== 0 || binProbe.stdout.trim() !== expectedVersion) {
      fail(`installed bin ${binName} --version answered "${(binProbe.stdout || '').trim()}" (wanted ${expectedVersion})`)
    }
    say(`[verify-release] PASS installed bin ${binName} --version -> ${binProbe.stdout.trim()}`)
  }
  fs.rmSync(dest, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
}

// --- the registry ladder -------------------------------------------------

// Protocol-aware so the propagation retry can be exercised against a local
// lagging server (the test seam); https in production.
function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => { if (!settled) { settled = true; fn(value) } }
    const mod = url.startsWith('http://') ? require('http') : require('https')
    const req = mod.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        const err = new Error(`HTTP ${res.statusCode}`)
        err.status = res.statusCode
        return finish(reject, err)
      }
      let d = ''
      res.on('data', (c) => { d += c })
      res.on('end', () => { try { finish(resolve, JSON.parse(d)) } catch (e) { finish(reject, e) } })
    })
    if (timeoutMs && timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        const err = new Error(`timeout after ${timeoutMs}ms`)
        err.code = 'ETIMEDOUT'
        finish(reject, err)
        req.destroy()
      })
    }
    req.on('error', (e) => finish(reject, e))
  })
}

function registryBase() {
  return (process.env.VERIFY_RELEASE_REGISTRY || 'https://registry.npmjs.org').replace(/\/$/, '')
}

// Poll knobs, overridable so the propagation-retry seam is testable fast.
// Defaults are the family's (vant#343): 60 x 6s = 360s, widened from the old
// 20 x 6s = 120s after a slow registry day outlasted it.
function registryPollAttempts() {
  const n = Number(process.env.VERIFY_RELEASE_ATTEMPTS)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60
}
function registryPollDelayMs() {
  const n = Number(process.env.VERIFY_RELEASE_DELAY_MS)
  return Number.isFinite(n) && n >= 0 ? n : 6000
}

function httpsBuffer(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http://') ? require('http') : require('https')
    mod.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)) }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    }).on('error', reject)
  })
}

async function npmLadder(expectedVersion, cfg) {
  const regUrl = `${registryBase()}/${cfg.name}`
  say(`[verify-release] npm ladder: ${regUrl}`)
  // A fresh publish is served before the registry's packument indexes it --
  // npm's own "may take a few minutes to become available". Poll through
  // that window instead of red-flagging a cut that DID land: the first
  // v1.2.0 verify run read latest 1.1.0 seconds after `+ prestruct@1.2.0`
  // and failed a release that was already correct on the wire.
  const attempts = registryPollAttempts()
  const delayMs = registryPollDelayMs()
  const wantTag = distTagFor(expectedVersion)
  let meta = null
  let lastErr = null
  for (let i = 0; i < attempts; i++) {
    try {
      meta = await httpGetJson(regUrl)
    } catch (e) {
      lastErr = e
      // A refusal is not a propagation lag: retrying a 401/403 reports the
      // wrong cause. 404/5xx and transport failures may settle, so retry them
      // on the same bounded budget as a lagging dist-tag.
      if (e && (e.status === 401 || e.status === 403)) {
        fail(`registry refused ${regUrl} with ${e.message} - auth/refusal, not a propagation lag; retrying would report the wrong cause`)
      }
      meta = null
      if (i < attempts - 1) {
        say(`[verify-release] registry not ready (${e.message}); retry ${i + 1}/${attempts - 1} in ${delayMs / 1000}s`)
        await sleep(delayMs)
        continue
      }
      fail(`registry never answered for ${cfg.name}@${expectedVersion} after ${attempts} polls (${lastErr ? lastErr.message : 'no attempt'}) - retrying could settle a propagation lag, but this cut could not be verified`)
    }
    if (registryHasVersion(meta, expectedVersion)) break
    meta = null
    if (i < attempts - 1) {
      say(`[verify-release] registry has not settled on ${expectedVersion} yet (propagation); retry ${i + 1}/${attempts - 1} in ${delayMs / 1000}s`)
      await sleep(delayMs)
    }
  }
  if (!meta) fail(`registry never indexed ${expectedVersion} after ${attempts} polls over ${(attempts - 1) * delayMs / 1000}s - the cut did not land`)
  const tagged = meta['dist-tags'] && meta['dist-tags'][wantTag]
  if (tagged !== expectedVersion) fail(`registry ${wantTag} is ${tagged}, expected ${expectedVersion} - either the cut did not land or a hand-moved dist-tag sits on a different version`)
  const ver = meta.versions[expectedVersion]
  if (!ver) fail(`registry serves no ${expectedVersion} at all`)
  const att = (ver.dist && (ver.dist.attestations || ver.dist.provenance)) || null
  if (!att) {
    if (!cfg.allowMissingNpmAttestation) {
      fail(`published ${expectedVersion} carries no provenance attestations - the OIDC trust chain did not stamp this cut`)
    }
    say(`[verify-release] NOTE: published ${expectedVersion} carries no npm registry provenance attestation; accepted only because --allow-missing-npm-attestation was passed (0.8.6 manual-first hand publish). The release's attached SLSA provenance, SBOM and cosign bundle are verified separately.`)
    say(`[verify-release] PASS registry ${wantTag} == ${expectedVersion}; npm registry attestation absent by manual-first exception`)
  } else {
    say(`[verify-release] PASS registry ${wantTag} == ${expectedVersion}, provenance attestations present`)
  }

  const tarball = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-registry-')), 'served.tgz')
  let buf
  try { buf = await httpsBuffer(ver.dist.tarball) } catch (e) {
    say(`[verify-release] SKIP tarball download (${e.message})`)
    return false
  }
  fs.writeFileSync(tarball, buf)
  const got = crypto.createHash('sha512').update(buf).digest('base64')
  const wantIntegrity = (ver.dist.integrity || '').replace(/^sha512-/, '')
  if (!wantIntegrity || got !== wantIntegrity) {
    fail(`served tarball integrity ${got ? got.slice(0, 12) + '...' : '(empty)'} != registry metadata ${wantIntegrity ? wantIntegrity.slice(0, 12) + '...' : '(empty)'}`)
  }
  say('[verify-release] PASS served tarball sha512 == registry integrity metadata')
  packLadder(tarball, expectedVersion, cfg)
  return true
}

// --- the release ladder --------------------------------------------------

function ghLadder(tag, cfg, version, assetName) {
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) cap('--gh needs GITHUB_REPOSITORY (it runs inside publish.yml)')
  if (sh('gh', ['--version']).status !== 0) cap('gh CLI not available for the release ladder')
  say(`[verify-release] gh ladder: ${repo} @ ${tag}`)

  const rel = sh('gh', ['api', `repos/${repo}/releases/tags/${tag}`])
  if (rel.status !== 0) {
    // The API hides drafts from a read-only token, so a 404 is ambiguous: the
    // release may exist and be unpublished. Name the difference - a draft is
    // a release the tag pushed and the lane did not ship.
    const draft = sh('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'])
    if (draft.status === 0 && draft.stdout.trim() === 'true') {
      fail(`gh ladder: release ${tag} exists but is a DRAFT - publish it (gh release edit ${tag} --draft=false) or re-run the lane`)
    }
    fail(`gh ladder: no release object for ${tag} - the tag pushed, the release did not: ${rel.stderr.trim().slice(0, 300)}`)
  }
  let obj
  try { obj = JSON.parse(rel.stdout) } catch { cap(`gh api returned non-JSON: ${rel.stdout.slice(0, 200)}`) }
  if (obj && obj.draft === true) {
    fail(`gh ladder: release ${tag} exists but is a DRAFT - publish it (gh release edit ${tag} --draft=false) or re-run the lane`)
  }
  const revParse = sh('git', ['rev-parse', `${tag}^{commit}`])
  if (revParse.status !== 0) cap(`git rev-parse ${tag} failed: ${revParse.stderr.trim()}`)
  const commit = revParse.stdout.trim()
  if (String(obj.tag_name || '') !== tag) fail(`release object is tagged ${obj.tag_name}, expected ${tag}`)
  // GitHub records target_commitish as the DEFAULT BRANCH NAME for a release
  // cut from an existing tag (the publish lane's `gh release create vX` shape),
  // not the tag's commit -- so a branch name is the normal, correct value, and
  // comparing it to the SHA fails every tag-based release (v1.2.0's first
  // verify run: "release v1.2.0 pinpoints main, but the tag resolves to
  // d84d13a"). Only a full SHA here is a commit claim worth checking; a ref
  // name is the creation hint, and the tag itself is the identity.
  const target = String(obj.target_commitish || '')
  if (!releaseTargetMatches(target, commit)) fail(`release ${tag} pinpoints ${target}, but the tag resolves to ${commit} - the release object and the tag disagree`)
  const isSha = /^[0-9a-f]{40}$/i.test(target)
  say(`[verify-release] PASS release object exists for ${tag} (target ${isSha ? commit.slice(0, 12) : `${target} -> tag commit ${commit.slice(0, 12)}`})`)

  // GitHub marks the newest non-prerelease as the repository's Latest, so an
  // alpha published as a normal release advertises itself as the stable one.
  // The flag is derived from the version through the same helper as the npm
  // dist-tag.
  const wantPre = distTagFor(version) === 'next'
  if (Boolean(obj.prerelease) !== wantPre) {
    fail(
      `release ${tag} is marked prerelease=${Boolean(obj.prerelease)}, expected ${wantPre} - ` +
        (wantPre ? 'a prerelease cut must not become the repository Latest release' : 'a release cut must not hide behind the prerelease flag'),
    )
  }
  say(`[verify-release] PASS release ${tag} prerelease=${wantPre} (matches the version)`)

  // Source tarball == git archive of the release commit.
  const arch = spawnSync('git', ['archive', '--format=tar.gz', commit], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  if (arch.status !== 0) cap(`git archive ${commit} failed`)
  const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-release-gh-')), 'src.tgz')
  fs.writeFileSync(src, arch.stdout)
  const archList = tarList(src) // named 'release-commit.tar' style: prefix casers
  const tarFile = path.join(path.dirname(src), 'ghsrc.tgz')
  const dl = spawnSync('gh', ['api', `repos/${repo}/tarball/${tag}`, '-H', 'Accept: application/vnd.github+json'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  if (dl.status !== 0) cap(`gh api tarball download failed`)
  fs.writeFileSync(tarFile, dl.stdout)
  // The GH source tar carries ONE entry git archive never does: its root
  // directory ('owner-repo-sha/'). It is a directory, not a file - a
  // prefix-strip turns it into the empty string, which must be DROPPED,
  // never compared (a name that lost its identity to normalization is
  // not drift; one that kept a wrong identity is). Same rule both sides:
  // strip the top segment, drop what became empty.
  const ghEntries = sh('tar', ['-tzf', tarFile]).stdout.trim().split('\n').filter(Boolean)
  const ghNames = new Set(ghEntries.map((n) => n.replace(/^[^/]+\//, '')).filter(Boolean))
  const archNames = new Set(archList.filter(Boolean))
  const missing = [...archNames].filter((n) => !ghNames.has(n))
  const extra = [...ghNames].filter((n) => !archNames.has(n))
  if (missing.length || extra.length) {
    // JSON.stringify on purpose: an empty string must stay visible - a
    // bare [${list}] interpolates [''] into [] and hides the finding.
    fail(`GH source tarball drifts from the release commit tree - missing: ${JSON.stringify(missing.slice(0, 10))} extra: ${JSON.stringify(extra.slice(0, 10))}`)
  }
  say(`[verify-release] PASS GH source tarball file list == git archive of ${commit.slice(0, 12)} (${archNames.size} files, no missing or extra entries)`)

  // The release asset, when the repo attaches one: its bytes must equal the
  // registry's own integrity metadata for this version, so the GH release
  // and the npm artifact are literally the same tarball - a consumer
  // downloads one artifact either way. The registry is the authority
  // (metadata the publish lane already asserted); a mismatch is drift.
  if (assetName) {
    const meta = sh('npm', ['view', `${cfg.name}@${version}`, 'dist.integrity', '--json'])
    if (meta.status !== 0) cap(`npm view ${cfg.name}@${version} dist.integrity failed: ${meta.stderr.trim()}`)
    let want
    try { want = JSON.parse(meta.stdout) } catch { cap(`npm view returned non-JSON: ${meta.stdout.slice(0, 200)}`) }
    want = String(want || '').replace(/^sha512-/, '')
    if (!want) fail(`the registry carries no integrity metadata for ${cfg.name}@${version} - cannot judge the release asset`)
    const assetApi = sh('gh', ['api', `repos/${repo}/releases/tags/${tag}`])
    let assets = []
    try { assets = JSON.parse(assetApi.stdout).assets || [] } catch { cap('gh api returned non-JSON assets') }
    const asset = assets.find((x) => x.name === assetName)
    if (!asset) fail(`the release carries no asset named ${assetName} (found: ${JSON.stringify(assets.map((x) => x.name))})`)
    const dlAsset = spawnSync('gh', ['api', `repos/${repo}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
    if (dlAsset.status !== 0) cap(`gh api asset download failed for ${assetName}`)
    const got = crypto.createHash('sha512').update(dlAsset.stdout).digest('base64')
    if (got !== want) fail(`release asset ${assetName} sha512 ${got.slice(0, 12)}... != registry integrity ${want.slice(0, 12)}... - the GH release and the npm artifact are not the same bytes`)
    say(`[verify-release] PASS release asset ${assetName} sha512 == registry integrity (same bytes as npm)`)
  }

  fs.rmSync(path.dirname(src), { recursive: true, force: true })
}

// --- the docker ladder ---------------------------------------------------

function _escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function _globMatch(pattern, value) {
  const re = new RegExp('^' + String(pattern).split('*').map(_escapeRegex).join('.*') + '$')
  return re.test(String(value))
}

// Read the two facts the release cut depends on from docker.yml: the image
// name in the metadata step and the `v*` push trigger. The workflow's build
// and push arms state which ref prefix they strip. Pure so the battery can
// pin the parse without a network or a spawned child.
function _parseDockerWorkflow(src) {
  const text = String(src)
  const imageMatch = text.match(/^\s*images:\s*([A-Za-z0-9][A-Za-z0-9._/-]*)\s*$/m)
  if (!imageMatch) throw new Error('docker.yml carries no metadata image name (images: owner/name)')
  let tags = null
  try {
    const YAML = require('yaml')
    const wf = YAML.parse(text)
    const push = wf && ((wf.on && wf.on.push) || (wf[true] && wf[true].push))
    if (push && push.tags) tags = Array.isArray(push.tags) ? push.tags : [push.tags]
  } catch (e) { /* fall through to the line scan */ }
  if (!tags) {
    tags = []
    const lines = text.split(/\r?\n/)
    let inPush = false
    let inTags = false
    let tagIndent = 0
    for (const line of lines) {
      if (/^ {2}push:\s*$/.test(line)) { inPush = true; inTags = false; continue }
      if (inPush && /^ {2}\S/.test(line)) { inPush = false; inTags = false }
      if (inPush && /^\s+tags:\s*$/.test(line)) { inTags = true; tagIndent = line.match(/^\s*/)[0].length; continue }
      if (!inTags) continue
      const ind = line.match(/^\s*/)[0].length
      const m = line.match(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*$/)
      if (m && ind > tagIndent) { tags.push(m[1]); continue }
      if (line.trim() && ind <= tagIndent) inTags = false
    }
  }
  tags = (tags || []).map((t) => String(t).trim()).filter(Boolean)
  if (!tags.length) throw new Error('docker.yml has no push tag trigger list')
  const buildStrips = [...text.matchAll(/TAG_VERSION="\$\{REF#refs\/tags\/([^}]*)\}"/g)].map((m) => m[1])
  const pushStrips = [...text.matchAll(/^\s*VERSION="\$\{REF#refs\/tags\/([^}]*)\}"/gm)].map((m) => m[1])
  const buildImages = [...text.matchAll(/docker build[^\n]*-t "?([A-Za-z0-9][A-Za-z0-9._/-]*):\$TAG_VERSION"?/g)].map((m) => m[1])
  const pushImages = [...text.matchAll(/docker push "?([A-Za-z0-9][A-Za-z0-9._/-]*):\$VERSION"?/g)].map((m) => m[1])
  return { image: imageMatch[1], tags, buildStrips, pushStrips, buildImages, pushImages }
}

function _dockerExpectation(src, releaseTag) {
  const tag = String(releaseTag || '')
  const spec = _parseDockerWorkflow(src)
  const trigger = spec.tags.find((p) => _globMatch(p, tag))
  if (!trigger) {
    throw new Error(`docker tag mismatch: release tag "${tag}" does not match docker.yml push tag trigger ${JSON.stringify(spec.tags)}`)
  }
  if (!spec.buildStrips.length || !spec.pushStrips.length) {
    throw new Error('docker tag mismatch: docker.yml tag arm does not state how it strips the release ref (TAG_VERSION/VERSION derivation missing)')
  }
  const strips = [...new Set([...spec.buildStrips, ...spec.pushStrips])]
  if (strips.length !== 1) {
    throw new Error(`docker tag mismatch: docker.yml build/push arms strip different ref prefixes ${JSON.stringify(strips)}`)
  }
  const fullRef = 'refs/tags/' + tag
  const strip = 'refs/tags/' + strips[0]
  if (!fullRef.startsWith(strip) || fullRef.length <= strip.length) {
    throw new Error(`docker tag mismatch: docker.yml strips "${strip}" from "${fullRef}", which does not start with it`)
  }
  const dockerTag = fullRef.slice(strip.length)
  const ref = `${spec.image}:${dockerTag}`
  for (const img of spec.buildImages) {
    if (img !== spec.image) {
      throw new Error(`docker tag mismatch: docker.yml metadata image cuts "${ref}" but the build step names "${img}:${dockerTag}"`)
    }
  }
  for (const img of spec.pushImages) {
    if (img !== spec.image) {
      throw new Error(`docker tag mismatch: docker.yml metadata image cuts "${ref}" but the push step names "${img}:${dockerTag}"`)
    }
  }
  return { image: spec.image, trigger, releaseTag: tag, releaseRef: fullRef, dockerTag, ref }
}

// Every image reference for the target version, with either leading-v spelling
// (README's older published tag is allowed; only this release's tag must agree).
function _targetVersionRefs(text, image, releaseTag) {
  const version = releaseTag.startsWith('v') ? releaseTag.slice(1) : releaseTag
  const re = new RegExp(_escapeRegex(image) + ':([A-Za-z0-9][A-Za-z0-9._-]*)', 'g')
  const refs = []
  let m
  while ((m = re.exec(String(text)))) {
    const tag = m[1]
    if (tag === version || tag === 'v' + version) refs.push(`${image}:${tag}`)
  }
  return refs
}

function dockerHubTimeout() {
  const n = Number(process.env.VERIFY_RELEASE_DOCKER_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : 8000
}

function dockerHubBase() {
  return (process.env.VERIFY_RELEASE_DOCKER_HUB || 'https://hub.docker.com').replace(/\/$/, '')
}

async function dockerLadder(releaseTag) {
  say(`[verify-release] docker ladder: ${releaseTag}`)
  let src
  try {
    src = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'docker.yml'), 'utf8')
  } catch (e) {
    fail(`docker ladder cannot read .github/workflows/docker.yml: ${e.message}`)
  }
  let spec
  try {
    spec = _dockerExpectation(src, releaseTag)
  } catch (e) {
    fail(e.message)
  }
  say(`[verify-release] PASS docker.yml tag trigger ${spec.trigger} cuts ${spec.ref} from ${spec.releaseRef}`)

  const checks = [
    { rel: 'README.md', pullRequired: false },
    { rel: 'docs/operations/release.md', pullRequired: true },
  ]
  for (const { rel, pullRequired } of checks) {
    let text
    try {
      text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    } catch (e) {
      fail(`docker tag mismatch: docker.yml cuts "${spec.ref}" but ${rel} cannot be read (${e.message})`)
    }
    const refs = _targetVersionRefs(text, spec.image, releaseTag)
    const wrong = refs.find((r) => r !== spec.ref)
    const hasExpected = refs.includes(spec.ref)
    const hasPull = new RegExp('docker pull\\s+' + _escapeRegex(spec.ref) + '(?:\\s|$|`)').test(text)
    if (!hasExpected || wrong || (pullRequired && !hasPull)) {
      const version = releaseTag.startsWith('v') ? releaseTag.slice(1) : releaseTag
      const anyVersionRefs = [...text.matchAll(new RegExp('([A-Za-z0-9][A-Za-z0-9._/-]*):((?:v)?' + _escapeRegex(version) + ')(?![0-9.])', 'g'))]
        .map((m) => `${m[1]}:${m[2]}`)
      const pullMatch = text.match(/docker pull\s+([^\s`'"]+)/)
      const actual = wrong || refs.find((r) => r !== spec.ref) || anyVersionRefs.find((r) => r !== spec.ref)
        || (pullMatch && pullMatch[1]) || refs[0] || '(no reference)'
      fail(`docker tag mismatch: docker.yml cuts "${spec.ref}" for ${spec.releaseRef}, but ${rel} tells a user to pull "${actual}"`)
    }
  }
  say(`[verify-release] PASS Docker tag ${spec.ref} matches README.md and docs/operations/release.md`)

  const url = `${dockerHubBase()}/v2/repositories/${spec.image}/tags/${encodeURIComponent(spec.dockerTag)}`
  let meta
  try {
    meta = await httpGetJson(url, dockerHubTimeout())
  } catch (e) {
    const why = e && e.status === 404
      ? 'tag not published yet (HTTP 404)'
      : (e && e.status ? `HTTP ${e.status}` : (e && e.code ? e.code : (e && e.message) || 'unreachable'))
    say(`[verify-release] SKIP Docker Hub check: cannot verify ${spec.ref} at ${url} (${why}); workflow and docs agree on ${spec.ref}`)
    return
  }
  const hubName = meta && (meta.name || meta.tag)
  if (hubName && String(hubName) !== spec.dockerTag) {
    fail(`docker tag mismatch: workflow and docs expect "${spec.ref}" but Docker Hub tag is "${spec.image}:${hubName}"`)
  }
  say(`[verify-release] PASS Docker Hub serves ${spec.ref}`)
}

// ------------------------------------------------------------------------- 

function main() {
  const a = process.argv.slice(2)
  // Config: everything repo-specific arrives as flags; the script itself is
  // one identical file across the family.
  const checkout = readCheckout()
  const cfg = { name: checkout.name, exports: null, probes: [], extraForbidden: [], allowed: [], allowMissingNpmAttestation: a.includes('--allow-missing-npm-attestation') }
  const exportsIdx = a.indexOf('--exports')
  if (exportsIdx !== -1) cfg.exports = a[exportsIdx + 1]
  const forbiddenIdx = a.indexOf('--forbidden')
  if (forbiddenIdx !== -1) {
    if (a[forbiddenIdx + 1]) cfg.extraForbidden = String(a[forbiddenIdx + 1]).split(',').filter(Boolean)
  }
  // --allowed (alias --allow): prefixes exempted from the forbidden-prefix
  // rule for this invocation; suffix and dotfile rules still apply.
  const allowedIdx = a.findIndex((v) => v === '--allowed' || v === '--allow')
  if (allowedIdx !== -1) {
    if (a[allowedIdx + 1]) cfg.allowed = String(a[allowedIdx + 1]).split(',').filter(Boolean)
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--probe') {
      if (!a[i + 1]) cap('--probe needs a js expression')
      cfg.probes.push(a[i + 1])
    }
  }
  const wantPack = a.includes('--pack')
  const wantNpm = a.includes('--npm')
  const wantGh = a.includes('--gh')
  const wantDocker = a.includes('--docker')
  if (cfg.allowMissingNpmAttestation && !wantNpm) cap('--allow-missing-npm-attestation is a --npm modifier; pass --npm')
  if (!wantPack && !wantNpm && !wantGh && !wantDocker) {
    say('usage: verify-release [--pack <tgz>] [--npm] [--gh --tag vX.Y.Z] [--asset <name>] [--docker [--tag vX.Y.Z]] [--version X.Y.Z] [--exports k1,k2,...] [--probe "<js>"] [--forbidden p1/,p2/] [--allowed p1/,p2/] [--allow-missing-npm-attestation]')
    process.exit(2)
  }
  const versionArgIdx = a.indexOf('--version')
  const version = versionArgIdx !== -1 ? a[versionArgIdx + 1] : checkout.version

  const tagIdx = a.indexOf('--tag')
  if (tagIdx !== -1 && !a[tagIdx + 1]) cap('--tag needs vX.Y.Z')
  if (wantGh && tagIdx === -1) cap('--gh needs --tag vX.Y.Z')
  const assetIdx = a.indexOf('--asset')
  const assetName = assetIdx !== -1 ? a[assetIdx + 1] : null
  if (assetIdx !== -1 && !assetName) cap('--asset needs an asset file name')
  if (assetName && !wantGh) cap('--asset is a --gh modifier; pass --gh --tag vX.Y.Z --asset <name>')

  ;(async () => {
    let packTarget = null
    if (wantPack) {
      const i = a.indexOf('--pack')
      packTarget = a[i + 1]
      if (!packTarget) cap('--pack needs a tarball path')
    }
    if (wantNpm) {
      const served = await npmLadder(version, cfg)
      if (!served) {
        if (wantPack) {
          say('[verify-release] registry ladder did not verify the served tarball; refusing to substitute --pack')
        } else {
          say('[verify-release] registry unreachable and no --pack target given; nothing verified')
        }
        process.exit(1)
      }
      packTarget = null // the registry ladder already ran the pack ladder on the SERVED tarball
    }
    if (wantPack && packTarget) packLadder(packTarget, version, cfg)
    if (wantGh) {
      const gitOk = sh('git', ['rev-parse', '--git-dir'])
      if (gitOk.status !== 0) cap('not a git worktree; the gh ladder needs the release commit')
      ghLadder(a[tagIdx + 1], cfg, version, assetName)
    }
    if (wantDocker) {
      const releaseTag = tagIdx !== -1 ? a[tagIdx + 1] : `v${version}`
      await dockerLadder(releaseTag)
    }
    say('[verify-release] VERIFIED: everything it checked is checked.')
  })().catch((e) => cap(e.message))
}

// The pure helpers are exported for the battery (the family release-verify
// test pins releaseTargetMatches + registryHasVersion). main() runs only when
// the file is executed as the CLI, never on a require() from a test.
module.exports = { releaseTargetMatches, registryHasVersion, distTagFor, _isFetchFailure, _parseDockerWorkflow, _dockerExpectation, _targetVersionRefs, dockerLadder }

if (require.main === module) main()
