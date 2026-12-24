#!/usr/bin/env node
/**
 * Release verify ladder battery (vant#275, wave 17 continuation)
 *
 * The trust ladder (scripts/verify-release.cjs) used to run only in the
 * publish lane — a leg that refuses on the day it matters had no
 * every-push regression net. This suite runs the ladder's honest
 * failure states EVERY PUSH, offline-first:
 *
 *   1. Capability states (exit 2, named): missing mode flags, --gh
 *      without --tag, --gh without GITHUB_REPOSITORY, --pack without
 *      a tarball path.
 *   2. The pack ladder on the TREE'S OWN npm pack output (exit 0,
 *      VERIFIED) — the contents leg, no registry needed.
 *   3. The pack ladder's named refusals: a doctored tarball carrying a
 *      forbidden path (models/) and a version-lying tarball.
 *   4. The registry ladder's honest failures, each patched ladder child
 *      carrying its OWN in-process fixture registry (a spawned child's
 *      loopback fetches against another process's listener are dropped in
 *      this sandbox; in-process ones are not): packument without provenance
 *      attestations (exit 1, named), honest packument + honest served
 *      bytes (VERIFIED, exit 0), tampered served tarball vs mint-truth
 *      metadata (exit 1, integrity named).
 *
 * The registry ladder in the TREE copy defaults to the npmjs URL through
 * registryBase()'s env knob, so case 4 runs a byte-patched copy built IN THIS
 * SUITE by the asserted patch contract (three ops): the registry default URL
 * inside registryBase() -> an in-child loopback URL reading BATTERY_PORT (the
 * protocol-aware fetches need no patch: a http:// URL selects require('http')
 * by itself), the chaining tail .catch(...) -> + .then(batteryMidnight), and
 * the trailing `if (require.main === module) main()` -> a bind-gated start.
 * If the tree file drifts from that contract, the suite refuses with a
 * NAMED error instead of testing a half-patched script - the method the
 * gantry walk proved (tmp/scratch/verify-release.scratch.cjs); the tree
 * file stays pristine.
 *
 * The fixture registry answers GETs only; every other verb is a hard 405,
 * so the battery lane cannot mint anything.
 *
 * Exit contract mirrors the repo suites: 0 = every named state held,
 * 1 = at least one lied.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LADDER = path.join(ROOT, 'scripts', 'verify-release.cjs');
const checkout = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const NAME = checkout.name;
const VERSION = checkout.version;

const results = { passed: 0, failed: 0 };
function pass(name) {
    results.passed++;
    console.log(`  ✓ ${name}`);
}
function flunk(name, msg) {
    results.failed++;
    console.log(`  ✗ ${name}: ${msg}`);
}

// --- shared seeds --------------------------------------------------------

const seeds = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-seeds-'));

function packTree() {
    // maxBuffer: the --json file inventory scales with the tree's built
    // frontends (web/*/dist lands in the pack under its parent files /
    // allowlist), and the stock 1MiB spawnSync cap truncated the JSON
    // mid-blob - the parse then faulted with a shifting 'Expected ...'
    // position instead of an honest size complaint. A local dev tree that
    // has ever run a frontend build packs ~3.3MiB of inventory; give the
    // pipe real room.
    const r = spawnSync('npm', ['pack', '--json', '--pack-destination', seeds], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024
    });
    if (r.status !== 0 || !r.stdout) {
        throw new Error(`npm pack failed (exit ${r.status}): ${(r.stderr || '').trim().slice(-200)}`);
    }
    const out = JSON.parse(r.stdout);
    // npm <=11 answers an array; npm 12 (bundled with Node 24) answers an
    // object keyed by package name.
    const row = Array.isArray(out) ? out[0] : (out && out.filename ? out : Object.values(out || {})[0]);
    if (!row) throw new Error(`npm pack --json answered no pack row: ${String(r.stdout).slice(0, 200)}`);
    const tgz = path.join(seeds, row.filename);
    if (!fs.existsSync(tgz)) throw new Error(`npm pack produced no tarball: ${r.stderr.trim().slice(-200)}`);
    return tgz;
}

// The battery's ladder invocation args. vant ships the POD (bin/, lib/,
// index.js) and keeps its dev rigs (models/, tmp/, labs/, tests/, packs/) AND
// its frontends (web/, vant#782: the apps deploy separately and the pod reads
// only their dist/ builds) off the runtime tar.
// (T1063) docs/security/known-gaps.md RIDES the package by owner decision
// (package.json files), so the one page the operator needs offline is exempt
// from the family's docs/ default. The exemption is a full file name, so the
// rest of docs/ stays forbidden.
const ALLOWED_DOC = 'docs/security/known-gaps.md';
const LADDER_ARGS = ['--forbidden', 'models/,tmp/,labs/,tests/,packs/,web/', '--allowed', ALLOWED_DOC];

function run(copyPath, args, env) {
    return spawnSync(process.execPath, [copyPath, ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024,
        env: env ? { ...process.env, ...env } : process.env
    });
}

// A files-only tar (npm-pack shape): retraring an extracted tree drags in
// DIRECTORY entries the original never carried, and the ladder's
// expected-set check - correctly - refuses extras before identity runs.
function filesOnlyTar(dir, out) {
    const list = path.join(dir, 'files.txt');
    fs.writeFileSync(list, '');
    const build = spawnSync('bash', ['-c', `find package -type f -print0 | sort -z | tr '\\0' '\\n' > files.txt && tar -czf '${out}' -T files.txt`], { cwd: dir, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`files-only tar failed: ${build.stderr.trim().slice(-200)}`);
    return out;
}

// --- the registry patch (the walk's method, asserted) --------------------

// The tree ladder's registry pull: fetches https://registry.npmjs.org from
// a spawned child. Spawned children in this host sandbox can reach the
// outside world but a loopback listener held by another process drops
// their SYNs (the bench: a bare http.get child timed out against a
// listening sibling; in-process loopback answers 200). So the registry
// cases give each patched ladder child its OWN in-process fixture
// registry, via a prepended bootstrap - the fetch then never crosses a
// process boundary.
//
// The patch contract, asserted against the tree file before building (if
// the counts drift, the suite refuses by name instead of testing a
// half-patched script):
//   1. one registry URL prefix -> an in-child loopback URL that reads its
//      port from BATTERY_PORT (the placeholder interpolates inside the
//      tree's own template literal),
//   2. two require('https').get -> require('http').get,
//   3. the chain tail .catch(...) -> + .then(batteryMidnight): the tree
//      main() returns SYNCHRONOUSLY (its async chain is detached), so a
//      process.exit after the call would cut the chain before the first
//      fetch resolves; the hook instead exits when the chain actually
//      completes, dropping the fixture server. Without a seed,
//      batteryMidnight is undefined and .then(undefined) is a plain no-op
//      (natural drain preserved),
//   4. the trailing bare main() -> a bind-gated start (the bootstrap
//      publishes its chosen port only inside the listen callback, so the
//      tree main() must wait for it; without a seed it starts as usual).

const BOOTSTRAP = [
  ";(function batteryRegistryFixture() {",
  "  const seedPath = process.env.BATTERY_SEED",
  "  if (!seedPath) return // plain copy: no bootstrap at all",
  "  const http = require('http')",
  "  const fs = require('fs')",
  "  const crypto = require('crypto')",
  "  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))",
  "  const NAME = pkg.name, VERSION = pkg.version",
  "  const mode = process.env.BATTERY_MODE || 'honest'",
  "  if (!['honest', 'noattest', 'tampered'].includes(mode)) {",
  "    process.stderr.write('[battery-boot] FAIL: unknown fixture mode ' + mode + '\\n'); process.exit(2)",
  "  }",
  "  const honest = fs.readFileSync(seedPath)",
  "  const integrity = 'sha512-' + crypto.createHash('sha512').update(honest).digest('base64')",
  "  let served = honest",
  "  if (mode === 'tampered') { served = Buffer.from(honest); served[Math.floor(served.length * 0.4)] ^= 0xff }",
  "  const attest = mode !== 'noattest'",
  "  const srv = http.createServer((req, res) => {",
  "    if (req.url === '/' + NAME) {",
  "      const packument = {",
  "        name: NAME, 'dist-tags': { latest: VERSION },",
  "        versions: { [VERSION]: { name: NAME, version: VERSION, dist: {",
  "          tarball: 'http://127.0.0.1:' + process.env.BATTERY_PORT + '/' + NAME + '/-/' + NAME + '-' + VERSION + '.tgz',",
  "          integrity: integrity,",
  "          ...(attest ? { attestations: { provider: 'npm', statement: { type: 'https://slsa.dev/provenance/v1' } } } : {})",
  "        } } }",
  "      }",
  "      res.writeHead(200, { 'content-type': 'application/json' })",
  "      return res.end(JSON.stringify(packument))",
  "    }",
  "    if (req.url === '/' + NAME + '/-/' + NAME + '-' + VERSION + '.tgz') {",
  "      res.writeHead(200, { 'content-type': 'application/octet-stream' })",
  "      return res.end(served)",
  "    }",
  "    res.writeHead(405, { 'content-type': 'text/plain' })",
  "    res.end('read-only')",
  "  })",
  "  srv.listen(0, '127.0.0.1', () => { process.env.BATTERY_PORT = String(srv.address().port) })",
  "  // Exits the battery child when main()'s chain COMPLETES - the sync-ish main()",
  "  // call would otherwise keep the fixture server's loop alive forever.",
  "  globalThis.batteryMidnight = () => process.exit(0)",
  "})()",
].join('\n');

// --- the battery ---------------------------------------------------------

(async () => {
    console.log(`\n🧪 release-verify battery — ${NAME}@${VERSION}\n`);

    let honestTgz = null;
    try {
        honestTgz = packTree();
    } catch (e) {
        console.log(`  ✗ seed: npm pack of the tree failed: ${e.message}`);
        console.log(`\nPassed: 0\nFailed: 1`);
        process.exit(1);
    }

    // 1. capability states: named exit-2 refusals, no network, no fixtures.
    const caps = [
        { name: 'capability: no mode flags -> usage, exit 2', args: [], check: (r) => r.status === 2 && /usage: verify-release/.test(r.stdout), hint: 'usage text' },
        { name: 'capability: --gh without --tag -> exit 2, named', args: ['--gh'], env: { GH_TOKEN: '', GITHUB_REPOSITORY: '' }, check: (r) => r.status === 2 && /needs --tag vX\.Y\.Z/.test(r.stderr), hint: 'tag refusal' },
        { name: 'capability: --gh without GITHUB_REPOSITORY -> exit 2, named', args: ['--gh', '--tag', `v${VERSION}`], env: { GH_TOKEN: '', GITHUB_REPOSITORY: '' }, check: (r) => r.status === 2 && /--gh needs GITHUB_REPOSITORY/.test(r.stderr), hint: 'repo refusal' },
        { name: 'capability: --pack without a tarball path -> exit 2, named', args: ['--pack'], check: (r) => r.status === 2 && /--pack needs a tarball path/.test(r.stderr), hint: 'tarball refusal' },
        { name: 'capability: --allow-missing-npm-attestation without --npm -> exit 2, named', args: ['--pack', honestTgz, '--allow-missing-npm-attestation'], check: (r) => r.status === 2 && /is a --npm modifier; pass --npm/.test(r.stderr), hint: 'modifier refusal' },
    ];
    for (const c of caps) {
        const r = run(LADDER, c.args, c.env);
        if (c.check(r)) pass(c.name);
        else flunk(c.name, `exit ${r.status}, wrong refusal surface`);
    }

    // 2. the honest pack ladder on the tree's own tar, tree copy, no patch.
    {
        const name = `pack ladder: VERIFIED on the tree's honest tar (exit 0)`;
        const r = run(LADDER, ['--pack', honestTgz, ...LADDER_ARGS]);
        if (r.status === 0
            && /VERIFIED: everything it checked is checked\./.test(r.stdout)
            && /PASS forbidden scan \(\d+ entries, 0 forbidden\)/.test(r.stdout)
            && /PASS served set == npm pack of this tree \(\d+ files\)/.test(r.stdout)
            && /PASS identity: /.test(r.stdout)) pass(name);
        else flunk(name, `exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    }

    // 3. the pack ladder's named refusals - the doctor and the liar.
    {
        const name = 'pack ladder: doctored tar carrying models/ -> exit 1, file named';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-doctor-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            fs.mkdirSync(path.join(d, 'package', 'models'), { recursive: true });
            fs.writeFileSync(path.join(d, 'package', 'models', 'secret.md'), 'must never ship');
            const bad = path.join(d, 'doctored.tgz');
            if (spawnSync('tar', ['-czf', bad, 'package'], { cwd: d }).status !== 0) throw new Error('doctored tar build failed');
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (the doctor must be refused)`);
            if (!/FORBIDDEN contents in the tarball/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            if (!/models\/secret\.md/.test(r.stderr)) throw new Error('the forbidden file was not NAMED');
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'pack ladder: a tar carrying web/ -> exit 1, file named (vant#782)';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-web-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            fs.mkdirSync(path.join(d, 'package', 'web', 'home', 'src'), { recursive: true });
            fs.writeFileSync(path.join(d, 'package', 'web', 'home', 'src', 'App.jsx'), '// frontend source must not ship');
            const bad = path.join(d, 'web.tgz');
            if (spawnSync('tar', ['-czf', bad, 'package'], { cwd: d }).status !== 0) throw new Error('web tar build failed');
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (frontend source must be refused)`);
            if (!/FORBIDDEN contents in the tarball/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            if (!/web\/home\/src\/App\.jsx/.test(r.stderr)) throw new Error('the frontend file was not NAMED');
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'pack ladder: version-lying tar -> exit 1, named';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-liar-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            const pj = path.join(d, 'package', 'package.json');
            const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
            pkg.version = '9.9.9';
            fs.writeFileSync(pj, JSON.stringify(pkg, null, 2));
            const bad = path.join(d, 'liar.tgz');
            filesOnlyTar(d, bad);
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (the liar must be refused)`);
            if (!/tarball version 9\.9\.9 != expected/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // 4. registry-ladder honest failures, each ladder child carrying its
    //    OWN fixture registry over in-child loopback (bootstrap prepended;
    //    tree file never changes; installs forced offline so the suite is
    //    deterministic - a cold cache yields the ladder's named SKIP, not
    //    a hang).
    const registryCases = [
        { mode: 'noattest', want: 1, re: /carries no provenance attestations - the OIDC trust chain did not stamp this cut/, name: 'registry: unattested cut -> exit 1, named' },
        { mode: 'noattest', extraArgs: ['--allow-missing-npm-attestation'], want: 0, re: /NOTE: published .+ carries no npm registry provenance attestation[\s\S]*VERIFIED: everything it checked is checked\./, name: 'registry: unattested cut + explicit manual-first flag -> VERIFIED (exit 0)' },
        { mode: 'honest', want: 0, re: /VERIFIED: everything it checked is checked\./, name: 'registry: honest packument + honest bytes -> VERIFIED (exit 0)' },
        { mode: 'tampered', want: 1, re: /served tarball integrity .+ != registry metadata/, name: 'registry: tampered served tar -> exit 1, integrity named' },
        { mode: 'tampered', extraArgs: ['--allow-missing-npm-attestation'], want: 1, re: /served tarball integrity .+ != registry metadata/, name: 'registry: explicit flag still refuses tampered served bytes -> exit 1' },
    ];
    let patch = null;
    try {
        const src = fs.readFileSync(LADDER, 'utf8');
        // The family ladder is protocol-aware (httpGetJson/httpsBuffer pick
        // their module from the URL), so a loopback http:// fixture needs NO
        // require('https') patching -- the contract asserts there is none to
        // bother with.
        const REG = "|| 'https://registry.npmjs.org'";
        const PROTO_AWARE = "url.startsWith('http://') ? require('http') : require('https')";
        const regHits = src.split(REG).length - 1;
        const protoHits = src.split(PROTO_AWARE).length - 1;
        const CHAIN_TAIL = '  })().catch((e) => cap(e.message))';
        const chainHits = src.split(CHAIN_TAIL).length - 1;
        const MAIN_TAIL = 'if (require.main === module) main()';
        const mainTailHits = src.split(MAIN_TAIL).length - 1;
        if (regHits !== 1 || protoHits !== 2 || chainHits !== 1 || mainTailHits !== 1) {
            throw new Error(`the tree ladder drifted from the patch contract (registry default hits: ${regHits}, want 1; protocol-aware fetch sites: ${protoHits}, want 2; chain-tail hits: ${chainHits}, want 1; gated main() call: ${mainTailHits}, want 1) - refusing to test a half-patched copy`);
        }
        // Pure interpolation: the tree's regUrl default is a template literal,
        // so the patch must slot a ${...} placeholder inside it - not a
        // concatenation expression, which would print literally and yield an
        // Invalid URL.
        // The hook string: typeof, not a bare identifier reference - in a
        // plain (no-seed) copy batteryMidnight is undeclared, and a bare
        // identifier would throw ReferenceError at work time; typeof never does.
        const MIDNIGHT_HOOK = ".then(typeof batteryMidnight === 'function' ? batteryMidnight : undefined)";
        const gatedMain = [
            '',
            ';(function batteryStartWhenBound() {',
            '  if (process.env.BATTERY_PORT || !process.env.BATTERY_SEED) { main() }',
            '  else { setTimeout(batteryStartWhenBound, 25) }',
            '})()',
            '',
        ].join('\n');
        patch = BOOTSTRAP + '\n' + src
            .replace(REG, "|| `http://127.0.0.1:" + '$' + "{process.env.BATTERY_PORT || 4873}`")
            .replace(CHAIN_TAIL, CHAIN_TAIL + MIDNIGHT_HOOK)
            .replace(MAIN_TAIL, gatedMain) + '\n';
    } catch (e) {
        for (const c of registryCases) flunk(c.name, `patch contract unavailable: ${e.message}`);
    }
    if (patch) {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-reg-'));
        const patched = path.join(work, 'verify-release.registry-battery.cjs');
        fs.writeFileSync(patched, patch);
        for (const c of registryCases) {
            try {
                const r = run(patched, ['--npm', ...(c.extraArgs || []), ...LADDER_ARGS], {
                    BATTERY_SEED: honestTgz,
                    BATTERY_MODE: c.mode,
                    npm_config_offline: 'true',
                    GH_TOKEN: '', GITHUB_REPOSITORY: '',
                });
                // FAIL lines die() to stderr, VERIFIED says() to stdout: the
                // named-surface check reads BOTH, the exit contract stays exact.
                const told = `${r.stdout}\n${r.stderr}`;
                if (r.status !== c.want) throw new Error(`exit ${r.status}, wanted ${c.want}: ${told.trim().slice(-300)}`);
                if (!c.re.test(told)) throw new Error(`named line missing: ${told.trim().slice(-400)}`);
                pass(c.name);
            } catch (e) {
                flunk(c.name, e.message);
            }
        }
        fs.rmSync(work, { recursive: true, force: true });
    }

    // 5. the pure helpers the ladder exports for the battery (the family
    //    canon gates main() behind require.main, so requiring the file is
    //    side-effect free and the pins can run against the tree copy).
    {
        const { releaseTargetMatches, registryHasVersion } = require(LADDER);
        const ok =
            releaseTargetMatches('main', 'd84d13a') === true &&          // branch name is not a commit claim
            releaseTargetMatches('d84d13a0', 'd84d13a') === true &&      // 40-hex branch-length 8 < 40: still not a commit claim
            releaseTargetMatches('a'.repeat(40), 'b'.repeat(40)) === false && // a REAL SHA that disagrees refuses
            releaseTargetMatches('b'.repeat(40), 'b'.repeat(40)) === true &&  // a real SHA that agrees passes
            registryHasVersion({ 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': {} } }, '1.2.0') === true &&
            registryHasVersion({ 'dist-tags': { latest: '1.2.0' }, versions: {} }, '1.2.0') === false &&  // dist-tag without the version entry = not settled
            registryHasVersion({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.2.0': {} } }, '1.2.0') === false;
        if (ok) pass('pure helpers: releaseTargetMatches + registryHasVersion pin the propagation/target_commitish fixes');
        else flunk('pure helpers: releaseTargetMatches + registryHasVersion', 'a helper answered a case it must not');
    }

    // 6. the lane <-> battery binding. The pack ladder above rehearses
    //    LADDER_ARGS; the LANE passes its own copy of those flags. Two copies
    //    of one rule is how a green rehearsal certifies a lane that says
    //    something else, so the workflow is read here and the two must agree
    //    in BOTH directions (this is the family's "the battery is the receipt"
    //    posture, made checkable). The bootstrap gate is not just grepped for -
    //    its shell is EXTRACTED from the workflow and RUN against a stub npm,
    //    so the branch that refuses a first-ever cut is graded, not assumed.
    {
        const name = 'workflow binding: release.yml verify args == this battery\'s LADDER_ARGS';
        try {
            const YAML = require('yaml');
            const wfPath = path.join(ROOT, '.github', 'workflows', 'release.yml');
            const wfSrc = fs.readFileSync(wfPath, 'utf8');
            const wf = YAML.parse(wfSrc);
            const verifyRun = (wf.jobs.verify.steps || []).map((s) => s.run || '').join('\n');
            const forbidden = /--forbidden\s+'([^']*)'/.exec(verifyRun);
            if (!forbidden) {
                throw new Error('the verify step no longer passes --forbidden - the lane stopped stating vant\'s own tarball rules');
            }
            // LADDER_ARGS = ['--forbidden', 'models/,tmp/,labs/,tests/,packs/,web/']
            if (forbidden[1] !== LADDER_ARGS[1]) throw new Error(`--forbidden drifted: lane '${forbidden[1]}' != battery '${LADDER_ARGS[1]}'`);
            // (vant#782) web/ is FORBIDDEN now: an --allowed exemption that
            // covers it would silently re-open the decision.
            const allowed = /--allowed\s+'([^']*)'/.exec(verifyRun);
            if (allowed && allowed[1].split(',').some((p) => p && 'web/'.startsWith(p.trim()))) {
                throw new Error(`the lane still exempts web/ from the forbidden scan: --allowed '${allowed[1]}'`);
            }
            // (T1063) the battery and the lane must agree on the allowed doc too,
            // or the rehearsal certifies a tarball the lane would refuse.
            if (!allowed || allowed[1] !== ALLOWED_DOC) {
                throw new Error(`--allowed drifted: lane '${allowed ? allowed[1] : '(none)'}' != battery '${ALLOWED_DOC}'`);
            }
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'workflow binding: no publish token, gated publish step, bounded jobs, one asset name';
        try {
            const YAML = require('yaml');
            const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8'));
            const problems = [];

            // The family law: trusted publishing only. A token secret in ANY
            // step's env/with is the regression (the header comment naming the
            // law is not).
            for (const [job, def] of Object.entries(wf.jobs)) {
                for (const step of def.steps || []) {
                    const surfaces = [step.run || '', JSON.stringify(step.env || {}), JSON.stringify(step.with || {})].join('\n');
                    if (/NODE_AUTH_TOKEN|secrets\.NPM_TOKEN|secrets\.NODE_AUTH_TOKEN/.test(surfaces)) {
                        problems.push(`${job}: a publish token secret reappeared (the OIDC lane has none)`);
                    }
                }
                if (!def['timeout-minutes']) problems.push(`${job}: no timeout-minutes (a hung cut burns the runner default)`);
            }

            // The publish must stay behind both halves of the gate: a manual-first
            // version never pushes, an already-served version never re-pushes.
            const publishStep = (wf.jobs.publish.steps || []).find((s) => /npm publish --provenance/.test(s.run || ''));
            if (!publishStep) problems.push('publish: the npm publish step is gone');
            else {
                const cond = publishStep.if || '';
                if (!/steps\.gate\.outputs\.publishable/.test(cond)) problems.push('publish: the step is no longer gated on publishable (a manual-first version would push)');
                if (!/steps\.served\.outputs\.served/.test(cond)) problems.push('publish: the step is no longer gated on served (a re-run would fight the claim)');
            }

            // The release attaches vant-os-<version>.tgz; verify judges --asset
            // with the same name. A drift there only shows up on cut day.
            const releaseRun = (wf.jobs.release.steps || []).map((s) => s.run || '').join('\n');
            const verifyRun = (wf.jobs.verify.steps || []).map((s) => s.run || '').join('\n');
            if (!/vant-os-\$BLOCK_VERSION\.tgz/.test(releaseRun)) problems.push('release: the attached asset is no longer vant-os-$BLOCK_VERSION.tgz');
            if (!/--asset "vant-os-\$V\.tgz"/.test(verifyRun)) problems.push('verify: --asset no longer names vant-os-$V.tgz (the two would disagree)');

            if (problems.length) throw new Error(problems.join('; '));
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'workflow binding: the bootstrap gate refuses a first-ever cut, exempts the manual-first one';
        try {
            const YAML = require('yaml');
            const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8'));
            const served = (wf.jobs.publish.steps || []).find((s) => s.id === 'served');
            if (!served || !served.run) throw new Error('the served step is gone');
            const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-npmstub-'));
            fs.mkdirSync(path.join(stub, 'bin'), { recursive: true });
            // The stub answers the shapes the gate discriminates between:
            // E404 (the name has never been published), a network failure
            // (NOT the name's absence), served, and a version that appears
            // on the second view (registry read-replica lag).
            fs.writeFileSync(path.join(stub, 'bin', 'npm'), [
                '#!/bin/bash',
                'if [ "$NPM_MODE" = "lag" ]; then',
                '  n="$(cat "$NPM_COUNT_FILE" 2>/dev/null || echo 0)"',
                '  n="$((n + 1))"; echo "$n" > "$NPM_COUNT_FILE"',
                '  if [ "$n" -ge 2 ]; then echo "0.0.0-stub"; exit 0; fi',
                '  exit 1',
                'fi',
                'case "$NPM_MODE" in',
                '  absent) echo "npm error code E404" >&2; exit 1 ;;',
                '  netfail) echo "npm error network request failed, reason: ETIMEDOUT" >&2; exit 1 ;;',
                '  served) echo "0.0.0-stub"; exit 0 ;;',
                'esac', 'exit 1', ''].join('\n'), { mode: 0o755 });
            fs.writeFileSync(path.join(stub, 'bin', 'sleep'), '#!/bin/bash\necho sleep >> "$SLEEP_LOG"\n', { mode: 0o755 });
            const stepPath = path.join(stub, 'served.sh');
            fs.writeFileSync(stepPath, served.run);
            const cases = [
                { label: 'package absent + publishable -> named refusal, exit 1', mode: 'absent', publishable: 'true', wantStatus: 1, want: /npm\/cli#8544/ },
                { label: 'package absent + manual-first -> registry wait, named refusal, exit 1', mode: 'absent', publishable: 'false', wantStatus: 1, want: /never served vant-os@.+ after 300s - publish it by hand before pushing/ },
                { label: 'network failure -> no false refusal, exit 0', mode: 'netfail', publishable: 'true', wantStatus: 0, want: /not served/ },
                { label: 'already served -> served=true, exit 0', mode: 'served', publishable: 'true', wantStatus: 0, want: /already-served/ },
                { label: 'manual-first registry lag -> waits, then served=true, exit 0', mode: 'lag', publishable: 'false', wantStatus: 0, want: /appeared on the registry/ },
                { label: 'manual-first already served -> note and served=true, exit 0', mode: 'served', publishable: 'false', wantStatus: 0, want: /manual-first cut/ },
            ];
            for (const c of cases) {
                const outFile = path.join(stub, `out-${c.mode}-${c.publishable}.txt`);
                fs.writeFileSync(outFile, '');
                const sleepLog = path.join(stub, `sleep-${c.mode}-${c.publishable}.txt`);
                fs.writeFileSync(sleepLog, '');
                const countFile = path.join(stub, 'npm-count.txt');
                if (fs.existsSync(countFile)) fs.unlinkSync(countFile);
                const r = spawnSync('bash', [stepPath], {
                    cwd: ROOT, encoding: 'utf8', timeout: 30000,
                    env: { ...process.env, PATH: path.join(stub, 'bin') + path.delimiter + process.env.PATH, NPM_MODE: c.mode, PUBLISHABLE: c.publishable, GITHUB_OUTPUT: outFile, SLEEP_LOG: sleepLog, NPM_COUNT_FILE: countFile },
                });
                const told = `${r.stdout}\n${r.stderr}`;
                if (r.status !== c.wantStatus) throw new Error(`${c.label}: exit ${r.status}, wanted ${c.wantStatus}: ${told.trim().slice(-200)}`);
                if (!c.want.test(told)) throw new Error(`${c.label}: expected surface missing: ${told.trim().slice(-200)}`);
                const gotOut = fs.readFileSync(outFile, 'utf8');
                if ((c.mode === 'served' || c.mode === 'lag') && !/served=true/.test(gotOut)) {
                    throw new Error(`${c.label}: the served output was not written`);
                }
                if (c.mode === 'netfail' && !/served=false/.test(gotOut)) {
                    throw new Error(`${c.label}: the not-served output was not written`);
                }
                if (c.mode === 'lag' && !/sleep/.test(fs.readFileSync(sleepLog, 'utf8'))) {
                    throw new Error(`${c.label}: the wait never slept`);
                }
                if (c.mode === 'absent' && c.publishable === 'false') {
                    const waits = fs.readFileSync(sleepLog, 'utf8').trim().split('\n').filter(Boolean).length;
                    if (waits !== 60) throw new Error(`${c.label}: expected 60 waits, saw ${waits}`);
                }
            }
            fs.rmSync(stub, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // --- the dependency-fetch retry class (CI, 2026-12-04) -----------------

    {
        const name = 'consumer install: a dependency 404 is fetch-shaped, our own tarball is not';
        try {
            // The classifier lives in the ladder (exported for exactly this
            // pin). It decides whether the consumer install gets its ONE
            // retry: a registry/CDN condition for a DEPENDENCY is not the
            // artifact's verdict, but our tarball's own defect never gets a
            // second chance. The literal below is what CI answered while the
            // same version's tarball URL was served to `npm view`.
            const ladder = require(path.join(ROOT, 'scripts', 'verify-release.cjs'));
            if (typeof ladder._isFetchFailure !== 'function') throw new Error('the fetch-failure classifier is not exported');
            const fetchShaped = [
                "npm ERR! 404 'gamestruct@1.7.0' is not in this registry.",
                'npm ERR! code EINTEGRITY',
                'npm ERR! 404 Not Found - GET https://registry.npmjs.org/gamestruct/-/gamestruct-1.7.0.tgz',
                'npm ERR! code EAI_AGAIN',
            ];
            for (const line of fetchShaped) {
                if (ladder._isFetchFailure(line) !== true) throw new Error('not classified as fetch-shaped: ' + line);
            }
            const ours = [
                'npm ERR! code ENOENT unable to read package.json from the tarball',
                'npm ERR! code ELIFECYCLE',
                '',
            ];
            for (const line of ours) {
                if (ladder._isFetchFailure(line) !== false) throw new Error('wrongly excused by the retry: ' + JSON.stringify(line));
            }
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // --- summary -----------------------------------------------------------

    fs.rmSync(seeds, { recursive: true, force: true });
    console.log(`\nPassed: ${results.passed}\nFailed: ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
