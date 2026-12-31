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
 *   - release takes the tarball from the publish artifact (no registry poll)
 *     and verifies the provenance digest before attaching;
 *   - release.yml serializes per ref, publishes prereleases under `next`,
 *     and publishes/refuses draft releases instead of leaving one unshipped;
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

test('the release job attaches the publish artifact directly (no registry poll)', () => {
    const YAML = require('yaml');
    const parsed = YAML.parse(wf);
    const rel = parsed.jobs.release.steps || [];
    const attach = rel.find((s) => s.name === 'attach the served tarball to the release (idempotent)');
    assert(attach && attach.run, 'release attach step missing');
    assert(!/npm pack/.test(attach.run), 'release attach must not poll npm pack; publish already packed the tarball');
    assert(!/seq 1 60/.test(attach.run), 'release attach must not carry a registry poll loop');
    assert(/\/provenance/.test(attach.run) && /cp "\$SRC"/.test(attach.run), 'attach must take the tarball from the downloaded artifact');
    const dlIdx = rel.findIndex((s) => /actions\/download-artifact/.test(s.uses || ''));
    const digestIdx = rel.findIndex((s) => s.name === "the provenance artifact must match the publish job's digest");
    const cutIdx = rel.findIndex((s) => s.name === 'cut the GH release from the tag (idempotent)');
    const attachIdx = rel.findIndex((s) => s.name === attach.name);
    assert(dlIdx >= 0 && digestIdx > dlIdx && cutIdx > digestIdx && attachIdx > cutIdx,
        'release order must be download artifact, verify digest/files, cut release, then attach');
    const dl = rel[dlIdx];
    assert(dl.with && dl.with.name === 'release-provenance', 'download-artifact must name release-provenance');
    assert(!dl['continue-on-error'], 'release-provenance is required now; no silent skip');
    const digest = rel[digestIdx];
    assert(digest.env && digest.env.EXPECT === '${{ needs.publish.outputs.provenanceDigest }}',
        'digest step must pin the publish job output');
    assert(!digest.if, 'digest check must run unconditionally (publish always emits provenanceDigest)');
    assert(/for f in .*vant-os-\$BLOCK_VERSION\.tgz.*provenance\.json.*sbom\.json.*sigstore\.json/.test(digest.run || '') && /!\s+-s/.test(digest.run || ''),
        'digest step must require the tarball and all three provenance files');
    const attachProv = rel.find((s) => s.name === 'attach provenance, SBOM and cosign bundle to the release');
    assert(attachProv && /gh release upload/.test(attachProv.run || ''), 'provenance attachment step is gone');
});

test('release lane serializes per ref and wires the gate dist-tag into publish and release', () => {
    const YAML = require('yaml');
    const parsed = YAML.parse(wf);
    assert(parsed.concurrency && parsed.concurrency.group === 'release-${{ github.ref }}' &&
        parsed.concurrency['cancel-in-progress'] === false,
        'release must serialize per ref and never cancel an in-flight cut');
    const gate = (parsed.jobs.publish.steps || []).find((s) => s.id === 'gate');
    assert(gate && /DIST_TAG="next"/.test(gate.run || '') && /DIST_TAG="latest"/.test(gate.run || ''),
        'gate must derive next for prerelease versions and latest for stable ones');
    assert(parsed.jobs.publish.outputs && /steps\.gate\.outputs\.dist-tag/.test(parsed.jobs.publish.outputs.distTag || ''),
        'publish job must expose the derived dist-tag');
    const publish = (parsed.jobs.publish.steps || []).find((s) => /npm publish --provenance/.test(s.run || ''));
    assert(publish && /--tag "\$DIST_TAG"/.test(publish.run || ''), 'npm publish must use the derived dist-tag');
    assert(publish.env && /steps\.gate\.outputs\.dist-tag/.test(publish.env.DIST_TAG || ''), 'publish dist-tag env missing');
    const cut = (parsed.jobs.release.steps || []).find((s) => /gh release create/.test(s.run || ''));
    assert(cut && cut.env && /needs\.publish\.outputs\.distTag/.test(cut.env.BLOCK_DIST_TAG || ''),
        'release cut must consume the gate dist-tag output');
    assert(cut && /if \[ "\$BLOCK_DIST_TAG" = "next" \]; then PRE\+=\(--prerelease\)/.test(cut.run || ''),
        'release cut must mark prereleases from the dist-tag output');
    const verifySrc = fs.readFileSync(VERIFY, 'utf8');
    assert(/exists but is a DRAFT/.test(verifySrc), 'verify-release must refuse draft releases by name');
    assert(/marked prerelease=/.test(verifySrc), 'verify-release must pin the prerelease flag');
    assert(/distTagFor\(version\) === 'next'/.test(verifySrc), 'verify-release must derive prerelease from distTagFor');
});

test('publish gate derives latest/next from the version (runtime)', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const gate = (parsed.jobs.publish.steps || []).find((s) => s.id === 'gate');
    assert(gate && gate.run, 'publish gate step missing');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-gate-'));
    try {
        const cases = [
            { version: '0.9.0', tag: 'v0.9.0', wantTag: 'latest', wantStatus: 0 },
            { version: '0.9.0-rc.1', tag: 'v0.9.0-rc.1', wantTag: 'next', wantStatus: 0 },
            { version: '0.9.0-rc.1', tag: 'v0.9.0', wantTag: null, wantStatus: 1 },
        ];
        for (const c of cases) {
            fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: c.version }));
            const out = path.join(root, `out-${c.tag}.txt`);
            fs.writeFileSync(out, '');
            const r = spawnSync('bash', ['-e', '-c', gate.run], {
                cwd: root, encoding: 'utf8', timeout: 30000,
                env: {
                    ...process.env, TAG_REF: c.tag, EVENT_NAME: 'push', MANUAL_FIRST_VERSION: '0.8.6',
                    GITHUB_OUTPUT: out, GITHUB_REF: `refs/tags/${c.tag}`,
                },
            });
            assert(r.status === c.wantStatus,
                `${c.version} @ ${c.tag}: exit ${r.status}, wanted ${c.wantStatus}: ${(r.stderr || r.stdout).slice(-200)}`);
            if (c.wantStatus === 0) {
                const written = fs.readFileSync(out, 'utf8');
                const v = c.version.replace(/\./g, '\\.');
                assert(new RegExp(`^version=${v}$`, 'm').test(written), `version output missing: ${written}`);
                assert(new RegExp(`^tag=v${v}$`, 'm').test(written), `tag output missing: ${written}`);
                assert(new RegExp(`^dist-tag=${c.wantTag}$`, 'm').test(written), `dist-tag output missing: ${written}`);
                assert(/^publishable=true$/m.test(written), `publishable output missing: ${written}`);
            } else {
                assert(/does not equal the packaged version/.test(r.stdout + r.stderr), 'mismatched tag refusal missing');
            }
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('release cut step marks prereleases and handles drafts (runtime)', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const cut = (parsed.jobs.release.steps || []).find((s) => s.name === 'cut the GH release from the tag (idempotent)');
    assert(cut && cut.run, 'release cut step missing');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-cut-'));
    try {
        fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(root, 'notes.md'), 'notes\n');
        const log = path.join(root, 'gh.log');
        fs.writeFileSync(path.join(root, 'bin', 'gh'), [
            '#!/bin/bash',
            'printf "%s\\n" "$*" >> "$GH_LOG"',
            'if [ "$1" = "release" ] && [ "$2" = "view" ]; then',
            '  if [[ "$*" == *"--json isDraft"* ]]; then',
            '    if grep -q "^release create" "$GH_LOG"; then echo "${STUB_NEW_DRAFT:-false}"; else echo "${STUB_EXISTING_DRAFT:-false}"; fi',
            '    exit 0',
            '  fi',
            '  [ "${STUB_EXISTS:-false}" = "true" ] && exit 0',
            '  exit 1',
            'fi',
            'if [ "$1" = "release" ] && { [ "$2" = "create" ] || [ "$2" = "edit" ]; }; then exit 0; fi',
            'exit 1', '', ''
        ].join('\n'), { mode: 0o755 });
        const cases = [
            {
                name: 'existing draft is published', version: '0.9.0', tag: 'v0.9.0', distTag: 'latest',
                exists: 'true', existingDraft: 'true', wantStatus: 0,
                check: (lines) => lines.some((l) => l.startsWith('release edit v0.9.0 --draft=false')) && !lines.some((l) => l.startsWith('release create')),
            },
            {
                name: 'existing published release is left alone', version: '0.9.0', tag: 'v0.9.0', distTag: 'latest',
                exists: 'true', existingDraft: 'false', wantStatus: 0,
                check: (lines) => !lines.some((l) => /^release (create|edit)\b/.test(l)),
            },
            {
                name: 'absent prerelease gets --prerelease', version: '0.9.0-rc.1', tag: 'v0.9.0-rc.1', distTag: 'next',
                exists: 'false', wantStatus: 0,
                check: (lines) => lines.some((l) => /^release create v0\.9\.0-rc\.1 .*--prerelease$/.test(l)),
            },
            {
                name: 'absent stable release has no --prerelease', version: '0.9.0', tag: 'v0.9.0', distTag: 'latest',
                exists: 'false', wantStatus: 0,
                check: (lines) => lines.some((l) => /^release create v0\.9\.0 /.test(l) && !/--prerelease/.test(l)),
            },
            {
                name: 'newly created draft is refused', version: '0.9.0', tag: 'v0.9.0', distTag: 'latest',
                exists: 'false', newDraft: 'true', wantStatus: 1,
                check: (lines, r) => /created as a draft/.test(r.stderr + r.stdout),
            },
        ];
        for (const c of cases) {
            fs.writeFileSync(log, '');
            const r = spawnSync('bash', ['-e', '-c', cut.run], {
                cwd: root, encoding: 'utf8', timeout: 30000,
                env: {
                    ...process.env,
                    PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
                    RUNNER_TEMP: root, GH_LOG: log, GH_TOKEN: 'stub-token',
                    BLOCK_VERSION: c.version, BLOCK_TAG: c.tag, BLOCK_DIST_TAG: c.distTag,
                    BLOCK_TARGET: 'a'.repeat(40),
                    STUB_EXISTS: c.exists, STUB_EXISTING_DRAFT: c.existingDraft || 'false', STUB_NEW_DRAFT: c.newDraft || 'false',
                },
            });
            assert(r.status === c.wantStatus, `${c.name}: exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
            const lines = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
            assert(c.check(lines, r), `${c.name}: unexpected gh calls: ${lines.join(' | ')}`);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('all workflow YAML parses with unique keys and local reusable calls resolve', () => {
    const YAML = require('yaml');
    const dir = path.join(ROOT, '.github', 'workflows');
    const rows = fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).map((n) => ({
        n,
        src: fs.readFileSync(path.join(dir, n), 'utf8'),
    }));
    assert(rows.length > 0, 'no workflows found');
    const uploads = [];
    for (const row of rows) {
        let parsed;
        try { parsed = YAML.parse(row.src, { uniqueKeys: true }); }
        catch (e) { throw new Error(`${row.n}: workflow YAML does not parse: ${e.message}`); }
        assert(parsed && typeof parsed === 'object', `${row.n}: workflow is not a mapping`);
        for (const job of Object.values(parsed.jobs || {})) {
            for (const step of (job.steps || [])) {
                if (typeof step.uses === 'string' && step.uses.startsWith('./')) {
                    const target = path.join(ROOT, step.uses);
                    assert(fs.existsSync(target), `${row.n}: local uses target does not exist: ${step.uses}`);
                    const targetDoc = YAML.parse(fs.readFileSync(target, 'utf8'), { uniqueKeys: true });
                    assert(targetDoc && targetDoc.on && targetDoc.on.workflow_call,
                        `${row.n}: local uses target lacks workflow_call: ${step.uses}`);
                }
                if (/actions\/upload-artifact/.test(step.uses || '') && step.with && step.with.name) {
                    uploads.push(`${row.n}:${step.with.name}`);
                }
            }
        }
    }
    assert(new Set(uploads).size === uploads.length, 'duplicate artifact upload names: ' + uploads.join(', '));
    const npmPublishers = rows.filter((r) => /npm publish\b/.test(r.src)).map((r) => r.n);
    assert(npmPublishers.length === 1 && npmPublishers[0] === 'release.yml',
        'exactly one workflow may publish npm: ' + npmPublishers.join(', '));
    const releaseMinters = rows.filter((r) => /gh release create\b/.test(r.src)).map((r) => r.n);
    assert(releaseMinters.length === 1 && releaseMinters[0] === 'release.yml',
        'exactly one workflow may mint GH releases: ' + releaseMinters.join(', '));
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
    assert(rel.some((s) => s.env && /needs\.publish\.outputs\.provenanceDigest/.test(s.env.EXPECT || '')),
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
        assert(manual.some((l) => /verify-release\.cjs --docker --tag v0\.8\.6/.test(l)), 'the docker ladder must run for 0.8.6');
        assert(later.some((l) => /verify-release\.cjs --docker --tag v1\.0\.0/.test(l)), 'the docker ladder must run for later cuts');
    } finally {
        fs.rmSync(stub, { recursive: true, force: true });
    }
});

test('verify digest-manifest gate: verify-only warns, lane mode refuses, manifest must match (runtime)', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const step = (parsed.jobs.verify.steps || []).find((s) => s.name === 'the release asset must match its digest manifest');
    assert(step && step.run, 'the digest-manifest verify step is gone');
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-digest-'));
    try {
        const bin = path.join(stub, 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'gh'), [
            '#!/bin/bash',
            'if [ "$1" = "release" ] && [ "$2" = "download" ]; then',
            '  shift 2; pattern=""; dir=""',
            '  while [ $# -gt 0 ]; do',
            '    case "$1" in',
            '      --pattern) pattern="$2"; shift 2 ;;',
            '      --dir) dir="$2"; shift 2 ;;',
            '      *) shift ;;',
            '    esac',
            '  done',
            '  if [ "$pattern" = "vant-os-0.8.6.tgz" ]; then',
            '    printf "tarball-bytes" > "$dir/$pattern"; exit 0',
            '  fi',
            '  if [ "$pattern" = "vant-os-0.8.6.tgz.sha256" ]; then',
            '    case "$STUB_MANIFEST" in',
            '      valid) sha="$(printf "tarball-bytes" | sha256sum | cut -d" " -f1)"; printf "%s  vant-os-0.8.6.tgz\\n" "$sha" > "$dir/$pattern"; exit 0 ;;',
            '      tampered) printf "%064d  vant-os-0.8.6.tgz\\n" 0 > "$dir/$pattern"; exit 0 ;;',
            '    esac',
            '  fi',
            'fi',
            'exit 1', ''
        ].join('\n'), { mode: 0o755 });
        const cases = [
            { label: 'missing manifest + verify-only warns and passes', mode: 'verify-only', manifest: 'absent', want: 0,
                res: [/::warning::release v0\.8\.6 carries no digest manifest/], notRes: /::error::/ },
            { label: 'missing manifest + lane refuses', mode: 'publish', manifest: 'absent', want: 1,
                res: [/::error::release v0\.8\.6 carries no digest manifest/, /must publish vant-os-0\.8\.6\.tgz\.sha256/] },
            { label: 'matching manifest verifies', mode: 'publish', manifest: 'valid', want: 0,
                res: [/PASS 1 file\(s\) match/], notRes: /::(?:warning|error)::/ },
            { label: 'tampered manifest refuses', mode: 'publish', manifest: 'tampered', want: 1,
                res: [/artifact-digest: FAIL vant-os-0\.8\.6\.tgz changed/] },
        ];
        for (const c of cases) {
            const runner = path.join(stub, 'runner-' + c.manifest + '-' + c.mode);
            fs.mkdirSync(runner, { recursive: true });
            const r = spawnSync('bash', ['-c', step.run], {
                cwd: ROOT, encoding: 'utf8', timeout: 30000,
                env: {
                    ...process.env,
                    PATH: bin + path.delimiter + process.env.PATH,
                    RUNNER_TEMP: runner, MODE: c.mode, STUB_MANIFEST: c.manifest,
                    GH_TOKEN: 'stub-token',
                },
            });
            const told = `${r.stdout}\n${r.stderr}`;
            assert(r.status === c.want, `${c.label}: exit ${r.status}, wanted ${c.want}: ${told.trim().slice(-200)}`);
            for (const re of c.res) assert(re.test(told), `${c.label}: expected surface missing (${re}): ${told.trim().slice(-300)}`);
            if (c.notRes) assert(!c.notRes.test(told), `${c.label}: unexpected surface: ${told.trim().slice(-300)}`);
            assert(fs.existsSync(path.join(runner, 'asset', 'vant-os-0.8.6.tgz')), `${c.label}: the asset was not downloaded first`);
        }
    } finally {
        fs.rmSync(stub, { recursive: true, force: true });
    }
});

test('verify provenance gate: verify-only warns, lane mode refuses, present files run vant verify (runtime)', () => {
    const YAML = require('yaml');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const parsed = YAML.parse(wf);
    const step = (parsed.jobs.verify.steps || []).find((s) => s.name === 'release provenance gate (vant verify)');
    assert(step && step.run, 'the release provenance gate step is gone');
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-prov-'));
    try {
        const bin = path.join(stub, 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'node'), [
            '#!/bin/bash',
            'if [ "$1" = "-p" ]; then printf "0.8.6\\n"; exit 0; fi',
            'printf "%s\\n" "$*" >> "$NODE_LOG"',
            'exit "${STUB_VERIFY_EXIT:-0}"', ''
        ].join('\n'), { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'gh'), [
            '#!/bin/bash',
            'if [ "$1" = "release" ] && [ "$2" = "download" ]; then',
            '  shift 2; pattern=""; dir=""',
            '  while [ $# -gt 0 ]; do',
            '    case "$1" in',
            '      --pattern) pattern="$2"; shift 2 ;;',
            '      --dir) dir="$2"; shift 2 ;;',
            '      *) shift ;;',
            '    esac',
            '  done',
            '  if [ "$STUB_PRESENT" = "all" ]; then printf "x" > "$dir/$pattern"; exit 0; fi',
            '  if [ "$STUB_PRESENT" = "partial" ] && [[ "$pattern" != *.sigstore.json ]]; then printf "x" > "$dir/$pattern"; exit 0; fi',
            'fi',
            'exit 1', ''
        ].join('\n'), { mode: 0o755 });
        const cases = [
            { label: 'no provenance files + verify-only warns and passes', mode: 'verify-only', present: 'none', want: 0,
                res: [/::warning::release v0\.8\.6 carries no provenance bundle/], notRes: /::error::/ },
            { label: 'no provenance files + lane refuses', mode: 'publish', present: 'none', want: 1,
                res: [/::error::release v0\.8\.6 carries no provenance bundle or SBOM/] },
            { label: 'one missing provenance file + verify-only warns', mode: 'verify-only', present: 'partial', want: 0,
                res: [/::warning::release v0\.8\.6 carries no provenance bundle/], notRes: /::error::/ },
            { label: 'one missing provenance file + lane refuses', mode: 'publish', present: 'partial', want: 1,
                res: [/::error::release v0\.8\.6 carries no provenance bundle or SBOM/] },
            { label: 'all present runs vant verify against the asset', mode: 'publish', present: 'all', want: 0,
                notRes: /::(?:warning|error)::/,
                check: (log) => /bin\/verify\.js \S*asset\/vant-os-0\.8\.6\.tgz --provenance \S*provenance\.json --sbom \S*sbom\.json --bundle \S*sigstore\.json/.test(log) },
            { label: 'all present + vant verify failure fails the step', mode: 'publish', present: 'all', want: 1, verifyExit: 1,
                notRes: /::warning::/, check: (log) => /bin\/verify\.js/.test(log) },
        ];
        for (const c of cases) {
            const runner = path.join(stub, 'runner-' + c.present + '-' + c.mode + (c.verifyExit ? '-fail' : ''));
            fs.mkdirSync(runner, { recursive: true });
            const nodeLog = path.join(runner, 'node.log');
            fs.writeFileSync(nodeLog, '');
            const r = spawnSync('bash', ['-c', step.run], {
                cwd: ROOT, encoding: 'utf8', timeout: 30000,
                env: {
                    ...process.env,
                    PATH: bin + path.delimiter + process.env.PATH,
                    RUNNER_TEMP: runner, MODE: c.mode, STUB_PRESENT: c.present,
                    STUB_VERIFY_EXIT: String(c.verifyExit || 0),
                    NODE_LOG: nodeLog, GH_TOKEN: 'stub-token',
                },
            });
            const told = `${r.stdout}\n${r.stderr}`;
            assert(r.status === c.want, `${c.label}: exit ${r.status}, wanted ${c.want}: ${told.trim().slice(-200)}`);
            for (const re of (c.res || [])) assert(re.test(told), `${c.label}: expected surface missing (${re}): ${told.trim().slice(-300)}`);
            if (c.notRes) assert(!c.notRes.test(told), `${c.label}: unexpected surface: ${told.trim().slice(-300)}`);
            const log = fs.readFileSync(nodeLog, 'utf8');
            if (c.check) assert(c.check(log), `${c.label}: unexpected node calls: ${log.trim().slice(-300)}`);
            else assert(log === '', `${c.label}: vant verify must not run when provenance is incomplete: ${log.trim().slice(-200)}`);
        }
    } finally {
        fs.rmSync(stub, { recursive: true, force: true });
    }
});

console.log(`\nPassed: ${results.passed}\nFailed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
