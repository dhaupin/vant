#!/usr/bin/env node
/**
 * Release workflow receipt (vant#343).
 *
 * The publish lane (`.github/workflows/release.yml`) red-flagged a cut that
 * had already landed: `verify` declared `needs: publish` only, so it ran
 * CONCURRENTLY with `release` and judged the registry + GH release before
 * either had settled (first seen on packstruct's v1.1.0 pilot). The family
 * fix - `needs: [publish, release]` - plus a widened poll budget is the law
 * this receipt pins, so a regression fails by name instead of in review.
 *
 * Every assertion below fails on the pre-fix shape (verified by reverting the
 * three edits locally):
 *   - verify.needs must be [publish, release] (the race);
 *   - the attach step must interpolate its env with ${{ ... }} - the pre-fix
 *     single-brace `${ needs... }` printed the expression LITERALLY, so the
 *     attach step could never pack and exited 1 on every cut;
 *   - the attach step must carry GH_TOKEN (the `gh release upload` it ends on
 *     authenticates with it);
 *   - the attach poll budget is the family's 60 x 5s = 300s;
 *   - verify-release.cjs's registry poll default is the family's 60 x 6s = 360s.
 *
 * The same file now carries the checkpoint-memo receipts (labs/checkpoint-0.8.6.md
 * G5/G6) - the two workflow defects that produced a GREEN job with no artefact:
 *   - docker.yml named `checkpoint-*` in its trigger list and metadata pattern
 *     but had no build/push arm, so a checkpoint tag built and pushed nothing;
 *   - release.yml's tag==version gate only ran for push events, so a publish
 *     dispatch minted the version tag at the default branch's head.
 *
 * Run: node tests/release-workflow.test.js
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WF = path.join(ROOT, '.github', 'workflows', 'release.yml');
const DOCKER_WF = path.join(ROOT, '.github', 'workflows', 'docker.yml');
const VERIFY = path.join(ROOT, 'scripts', 'verify-release.cjs');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

const wf = fs.readFileSync(WF, 'utf8');
const dockerWf = fs.readFileSync(DOCKER_WF, 'utf8');

// One named step of a workflow, bounded by the next `- name:` at step indent.
function workflowStep(src, name) {
    const start = src.indexOf(`- name: ${name}`);
    assert(start > -1, `no "${name}" step`);
    const next = src.indexOf('\n      - name:', start + 10);
    return src.slice(start, next > -1 ? next : undefined);
}

test('verify waits for release (the ladder dependency that closes the cut race)', () => {
    const verifyJob = wf.slice(wf.indexOf('\n  verify:'));
    assert(verifyJob.length > 0, 'release.yml has no verify job');
    assert(
        /needs: \[publish, release\]/.test(verifyJob),
        'verify must declare needs: [publish, release] - a bare needs: publish let it race release (vant#343)'
    );
    assert(
        /verify-only/.test(verifyJob),
        'verify must still stand alone in verify-only mode (the if: keeps publish/release skippable)'
    );
});

test('no single-brace ${{ }}-class typo anywhere in the workflow', () => {
    // `${{ needs.x }}` is correct; `${ needs.x }` prints literally. The typo
    // that shipped in the attach step is a `${` followed by whitespace and an
    // identifier - never a valid GitHub expression.
    const typos = wf.match(/\$\{\s+[a-zA-Z_]/g) || [];
    assert(typos.length === 0, `single-brace expression(s) will interpolate literally: ${typos.join(', ')}`);
});

test('the attach step interpolates its env with real expressions', () => {
    const start = wf.indexOf('attach the served tarball');
    assert(start > -1, 'release.yml has no "attach the served tarball" step');
    const attach = wf.slice(start, wf.indexOf('gh release upload', start));
    assert(
        /BLOCK_VERSION: \$\{\{ needs\.publish\.outputs\.version \}\}/.test(attach),
        'BLOCK_VERSION must be ${{ needs.publish.outputs.version }} (not a literal ${ ... })'
    );
    assert(
        /BLOCK_TAG: \$\{\{ needs\.publish\.outputs\.tag \}\}/.test(attach),
        'BLOCK_TAG must be ${{ needs.publish.outputs.tag }} (not a literal ${ ... })'
    );
    assert(
        /GH_TOKEN: \$\{\{ github\.token \}\}/.test(attach),
        'the attach step ends on `gh release upload`, which authenticates with GH_TOKEN'
    );
});

test('the attach poll budget is the family 60 x 5s = 300s', () => {
    const start = wf.indexOf('attach the served tarball');
    const attach = wf.slice(start, wf.indexOf('gh release upload', start));
    assert(/seq 1 60/.test(attach), 'attach poll must run seq 1 60 (was 24 = 120s, too short on a slow registry day)');
    assert(/"60"\]/.test(attach) || /attempt \$i\/60/.test(attach), 'attach poll must name its 60-attempt budget in the failure line');
});

test('the registry poll default is the family 60 x 6s = 360s', () => {
    const src = fs.readFileSync(VERIFY, 'utf8');
    assert(
        /function registryPollAttempts\(\)[\s\S]*?: 60\n/.test(src),
        'verify-release.cjs registryPollAttempts must default to 60 (was 20 = 120s)'
    );
    assert(
        /VERIFY_RELEASE_ATTEMPTS/.test(src) && /VERIFY_RELEASE_DELAY_MS/.test(src),
        'the env knobs VERIFY_RELEASE_ATTEMPTS / VERIFY_RELEASE_DELAY_MS must stay overridable'
    );
});

test('a checkpoint-* tag builds AND pushes its own image (memo G5)', () => {
    // The defect was a GREEN job: the trigger list and the metadata pattern
    // both named the tag, the if/elif chain had no arm, so the step ran to
    // `fi` and exited 0 having built nothing.
    for (const step of [workflowStep(dockerWf, 'Build VANT'), workflowStep(dockerWf, 'Push to Hub')]) {
        const verb = step.includes('docker push') ? 'push' : 'tag';
        assert(/refs\/tags\/checkpoint-\*/.test(step), `${verb} chain must handle a refs/tags/checkpoint-* ref`);
        assert(/CHECKPOINT="\$\{REF#refs\/tags\/checkpoint-\}"/.test(step), `${verb} chain must derive the label from the ref (not a literal)`);
        assert(/dhaupin\/vant:checkpoint-\$CHECKPOINT/.test(step), `${verb} chain must name dhaupin/vant:checkpoint-<label>`);
        assert(/::error title=No docker/.test(step) && /exit 1/.test(step), `${verb} chain needs a fail-loud else: a chain with no arm is how this shipped a green no-op`);
    }
    assert(
        /type=match,pattern=\(checkpoint-\.\*\),group=1/.test(dockerWf),
        'the metadata pattern must keep the checkpoint-<label> name the chains publish (a bare group=1 named a tag nothing shipped)'
    );
});

test('the docker chains never use a bash-parameter lookalike on the github context', () => {
    // `${github.ref#refs/tags/v}` is NOT a bash parameter expansion (bash has
    // no dotted names) - it died as "bad substitution", so every v* tag build
    // failed before docker ran. The ref must arrive through env.
    const bad = dockerWf.match(/\$\{github\.[^}]*\}/g) || [];
    assert(bad.length === 0, 'the github ref must arrive through env, never a bash-parameter lookalike: ' + bad.join(', '));
    assert(/REF: \$\{\{ github\.ref \}\}/.test(workflowStep(dockerWf, 'Build VANT')), 'Build VANT must take REF from env');
    assert(/REF: \$\{\{ github\.ref \}\}/.test(workflowStep(dockerWf, 'Push to Hub')), 'Push to Hub must take REF from env');
});

test('a publish dispatch cannot mint the tag at the default-branch head (memo G6)', () => {
    const gate = wf.slice(wf.indexOf('the gate - tag == packaged version'), wf.indexOf('\n  release:'));
    assert(gate.length > 0, 'release.yml has no publish gate step');
    assert(/refs\/tags\/v\$V/.test(gate), 'the gate must pin a dispatch to refs/tags/v$V');
    assert(/publish dispatch must run from/.test(gate), 'a branch dispatch in publish mode must refuse with an explicit message');
    assert(/verify-only/.test(gate), 'the refusal must name verify-only as the safe re-run mode');

    const cut = wf.slice(wf.indexOf('gh release create'));
    assert(/--target "\$BLOCK_TARGET"/.test(cut), 'gh release create must pass --target rather than guessing the default branch');
    assert(/BLOCK_TARGET: \$\{\{ github\.sha \}\}/.test(wf), 'BLOCK_TARGET must be github.sha, through env');
});

test('verify-only dispatch keeps its path (the G6 guard must not close it)', () => {
    const publishJob = wf.slice(wf.indexOf('\n  publish:'), wf.indexOf('\n  release:'));
    assert(/if: github\.event_name == 'push' \|\| inputs\.mode != 'verify-only'/.test(publishJob),
        'publish must still skip in verify-only mode - the guard lives inside the publish job, not in its if:');
});

test('manual-first served cut attests the registry tarball and attaches provenance', () => {
    const YAML = require('yaml');
    const parsed = YAML.parse(wf);
    const pub = (parsed.jobs.publish.steps || []);
    const byName = (name) => pub.find((s) => s.name === name);
    const pack = byName('pack the exact tarball for attestation');
    assert(pack, 'the pack-for-attestation step is gone');
    assert(!pack.if, 'the pack step must run for every publish that passes the gate, including a served manual-first cut');
    assert(pack.env && pack.env.SERVED === '${{ steps.served.outputs.served }}',
        'the pack step must know whether the version is already served');
    assert(/npm pack "vant-os@\$BLOCK_VERSION" --pack-destination/.test(pack.run || ''),
        'a served cut must pack the exact tarball from the registry, not just the local tree');
    assert(/npm pack --pack-destination/.test(pack.run || ''), 'the lane-publish path must still pack the local tree');

    for (const name of [
        'install cosign (keyless)',
        'SBOM for the tarball',
        'SLSA build provenance for the tarball',
        'cosign sign-blob (bundle beside the tarball)',
        'digest the provenance artifact for the handoff',
    ]) {
        const step = byName(name);
        assert(step, `missing publish step: ${name}`);
        assert(!step.if, `${name} must run for every publish that passes the gate, including a served manual-first cut`);
    }
    const upload = pub.find((s) => /actions\/upload-artifact/.test(s.uses || ''));
    assert(upload && !upload.if, 'upload-artifact must run for every publish that passes the gate');
    const served = pub.find((s) => s.id === 'served');
    assert(served && /seq 1 60/.test(served.run || '') && /sleep 5/.test(served.run || '') && /\$PUBLISHABLE" = "false"/.test(served.run || ''),
        'the served step must wait for the manual-first hand publish (60 x 5s) instead of skipping provenance on registry lag');
    assert(!/cosign attest-blob/.test(wf), 'the unused cosign attest-blob call should stay removed');

    const npmGate = byName('provenance gate - a cut without registry attestations fails');
    assert(npmGate, 'the npm registry provenance gate is gone');
    assert(/steps\.gate\.outputs\.publishable == 'true' && steps\.served\.outputs\.served == 'false'/.test(npmGate.if || ''),
        'the npm registry attestation gate must apply to lane publishes, never to the manual-first hand publish');

    const rel = (parsed.jobs.release.steps || []);
    const attach = rel.find((s) => s.name === 'attach provenance, SBOM and cosign bundle to the release');
    assert(attach && /\$TAR\.provenance\.json/.test(attach.run || '') && /\$TAR\.sbom\.json/.test(attach.run || '') && /\$TAR\.sigstore\.json/.test(attach.run || ''),
        'the release must still attach all three provenance files');
    assert(rel.some((s) => /needs\.publish\.outputs\.provenanceDigest != ''/.test(s.if || '')),
        'the release provenance digest handoff check must remain');
});

test('the SBOM step binds the tarball sha512 for vant verify', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const step = (parsed.jobs.publish.steps || []).find((s) => s.name === 'SBOM for the tarball');
    assert(step && step.run, 'the SBOM step is gone');
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-sbom-'));
    try {
        fs.mkdirSync(path.join(stub, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(stub, 'runner', 'provenance'), { recursive: true });
        fs.writeFileSync(path.join(stub, 'bin', 'npm'),
            '#!/bin/bash\nprintf \'%s\' \'{"bomFormat":"CycloneDX","metadata":{"component":{"name":"vant-os","version":"0.8.6"}}}\'\n',
            { mode: 0o755 });
        const tar = path.join(stub, 'runner', 'provenance', 'vant-os-0.8.6.tgz');
        fs.writeFileSync(tar, 'release tarball bytes');
        const r = spawnSync('bash', ['-c', step.run], {
            cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000,
            env: {
                ...process.env,
                PATH: path.join(stub, 'bin') + path.delimiter + process.env.PATH,
                RUNNER_TEMP: path.join(stub, 'runner'),
                BLOCK_VERSION: '0.8.6',
            },
        });
        assert(r.status === 0, `SBOM step failed: ${(r.stderr || r.stdout).trim().slice(-200)}`);
        const doc = JSON.parse(fs.readFileSync(tar + '.sbom.json', 'utf8'));
        const want = crypto.createHash('sha512').update('release tarball bytes').digest('hex');
        const rv = require(path.join(__dirname, '..', 'lib', 'release-verify.js'));
        assert(rv.sbomDigests(doc).some((d) => d.hex === want), 'the generated SBOM must declare the tarball sha512');
    } finally {
        fs.rmSync(stub, { recursive: true, force: true });
    }
});

test('verify passes the manual-first exception only for MANUAL_FIRST_VERSION', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const step = (parsed.jobs.verify.steps || []).find((s) => s.name === 'the post-publish trust ladder (npm + GH release)');
    assert(step && step.run, 'the verify trust-ladder step is gone');
    assert(parsed.env && parsed.env.MANUAL_FIRST_VERSION === '0.8.6', 'the workflow must define MANUAL_FIRST_VERSION 0.8.6');
    const manualDefs = wf.match(/^\s*MANUAL_FIRST_VERSION:/gm) || [];
    assert(manualDefs.length === 1, 'MANUAL_FIRST_VERSION must be defined once at workflow level');

    const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-npmstub-'));
    try {
        fs.mkdirSync(path.join(stub, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(stub, 'bin', 'node'), [
            '#!/bin/bash',
            'if [ "$1" = "-p" ]; then printf "%s\\n" "$STUB_VERSION"; exit 0; fi',
            'printf "%s\\n" "$*" >> "$ARGS_LOG"',
            'exit 0', ''].join('\n'), { mode: 0o755 });
        const runFor = (version) => {
            const log = path.join(stub, `args-${version}.txt`);
            fs.writeFileSync(log, '');
            const r = spawnSync('bash', ['-c', step.run], {
                cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000,
                env: {
                    ...process.env,
                    PATH: path.join(stub, 'bin') + path.delimiter + process.env.PATH,
                    STUB_VERSION: version,
                    ARGS_LOG: log,
                    MANUAL_FIRST_VERSION: parsed.env.MANUAL_FIRST_VERSION,
                    GH_TOKEN: '',
                    GITHUB_REPOSITORY: 'dhaupin/vant',
                },
            });
            assert(r.status === 0, `verify step shell failed for ${version}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
            return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
        };
        const manual = runFor('0.8.6');
        const later = runFor('1.0.0');
        assert(manual.some((l) => /verify-release\.cjs --npm/.test(l) && /--allow-missing-npm-attestation/.test(l)),
            '0.8.6 verify must pass --allow-missing-npm-attestation to the npm ladder');
        assert(later.some((l) => /verify-release\.cjs --npm/.test(l)), 'the npm ladder must still run for later cuts');
        assert(!later.some((l) => /--allow-missing-npm-attestation/.test(l)),
            'a lane-published version must never receive the manual-first exception flag');
        assert(manual.some((l) => /verify-release\.cjs --gh --tag v0\.8\.6/.test(l)), 'the gh ladder must still run for 0.8.6');
    } finally {
        fs.rmSync(stub, { recursive: true, force: true });
    }
});

console.log(`\nPassed: ${results.passed}\nFailed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
