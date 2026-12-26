#!/usr/bin/env node
/**
 * The security auto-merge lane must not go RED for a PR that no longer exists
 * (round 356, T1080-VANT-36QRM)
 *
 * Measured on `main` at 080d089: `dependabot security automerge` FAILED twice
 * with "Process completed with exit code 1" on the step that enables
 * auto-merge. The gate's own exit table documents `0` for every VERDICT
 * (ELIGIBLE, INELIGIBLE, AUTO-MERGE-UNAVAILABLE), so `1` could only come from
 * `readPr` throwing - and the lane learns its PR number from a finished CI run,
 * so a `workflow_run` can name a PR Dependabot has since closed and recreated.
 * A vanished PR is "nothing to gate", not an error: the difference is a red
 * check on the release commit versus a green one.
 *
 * The gate shells out to `gh`, so each pin puts a FAKE `gh` first on PATH and
 * grades the real CLI's exit code and verdict - no network, no token.
 *
 * G1 (404 -> PR-GONE, exit 0) and G4 (410 -> PR-GONE, exit 0) fail against the
 * pre-fix script. G2 (a bad token is still exit 1) and G3 (a live PR still
 * reaches a verdict) are the controls: the fix must not turn every error green.
 *
 * Run: node tests/security-update-gate-cli.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'security-update-gate.js');

let passed = 0, failed = 0;
const failures = [];

async function pin(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; failures.push({ name, error: e }); console.log('  \u2717 ' + name + ': ' + e.message); }
}

/** A fake `gh` whose answer is chosen by the PR number and the token. */
function makeFakeGh(dir, body) {
    const file = path.join(dir, 'gh');
    fs.writeFileSync(file, '#!/bin/sh\n' + body, { mode: 0o755 });
    return dir;
}

const FAKE = `#!/bin/sh
case "$*" in
  *pulls/777/files*) printf '[{"filename":"package.json"},{"filename":"package-lock.json"}]';;
  *pulls/777*) printf '{"number":777,"title":"x","draft":false,"mergeable":true,"base":{"ref":"axolotl"},"labels":[],"user":{"login":"dependabot[bot]"}}';;
  *pulls/401*) echo "gh: Bad credentials (HTTP 401)" >&2; exit 1;;
  *pulls/404*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
  *pulls/410*) echo "gh: Gone (HTTP 410)" >&2; exit 1;;
  *pulls/500*) echo "gh: Server Error (HTTP 500)" >&2; exit 1;;
  *) printf '{}';;
esac
`;

async function runGate(pr, extraEnv) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sug-'));
    try {
        makeFakeGh(dir, FAKE);
        const env = Object.assign({}, process.env, { PATH: dir + path.delimiter + process.env.PATH, GH_TOKEN: 'x' }, extraEnv || {});
        try {
            const ok = await spawnCollect(process.execPath, [GATE, '--repo', 'o/r', '--pr', String(pr)], { env, label: 'security-update-gate', timeoutMs: 60000 });
            return { status: ok.code, stdout: ok.stdout, stderr: ok.stderr };
        } catch (e) {
            return { status: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

(async () => {
    await pin('G1 a PR that no longer exists (404) is a VERDICT, exit 0', async () => {
        const r = await runGate(404);
        assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.stderr.slice(0, 120));
        assert.ok(/PR-GONE/.test(r.stdout), 'no PR-GONE verdict: ' + r.stdout.slice(0, 120));
    });

    await pin('G4 a 410 answers the same verdict', async () => {
        const r = await runGate(410);
        assert.strictEqual(r.status, 0, 'exit ' + r.status);
        assert.ok(/PR-GONE/.test(r.stdout), 'no PR-GONE verdict');
    });

    await pin('G2 control: a bad token is still a FAILURE (exit 1), never a verdict', async () => {
        const r = await runGate(401);
        assert.strictEqual(r.status, 1, 'a credential failure must not be swallowed');
        assert.ok(/cannot read PR/.test(r.stderr), 'the refusal does not name the read: ' + r.stderr.slice(0, 120));
        assert.ok(!/PR-GONE/.test(r.stdout), 'a 401 was reported as a vanished PR');
    });

    await pin('G5 control: a 500 is still a FAILURE', async () => {
        const r = await runGate(500);
        assert.strictEqual(r.status, 1, 'a server failure must not be read as "nothing to gate"');
    });

    await pin('G3 control: a live PR still reaches a verdict (exit 0)', async () => {
        const r = await runGate(777);
        assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.stderr.slice(0, 120));
        assert.ok(/NOT-SECURITY|INELIGIBLE|ELIGIBLE/.test(r.stdout), 'no verdict: ' + r.stdout.slice(0, 120));
    });

    console.log('\n=== security update gate CLI: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) { for (const f of failures) console.log('  - ' + f.name + ': ' + f.error.message); process.exit(1); }
})();
