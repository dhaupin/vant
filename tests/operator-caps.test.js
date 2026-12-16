#!/usr/bin/env node
/**
 * Operator caps + flush e2e (pass 88) — prime's issues #105–#110.
 *
 * Covers:
 *   #108  canSpawn deny-by-default + process-local grant made CLI spawn
 *         unreachable. ROOT FIX: boot hydrates persisted
 *         orgchart.operatorCapabilities (widen-only) — fresh processes
 *         inherit the operator grant. Negative control FIRST (no caps
 *         persisted -> boot+spawn denied), then persist + positive.
 *   #105  org capability grants don't persist across processes — same fix,
 *         verified by a real cold child process.
 *   #106  bin/agents.js spawn/kill were stubs — now real; spawn round-trip
 *         via CLI must persist and list in a SECOND process.
 *   #107  subcommand-level --help must print usage (not "Spawning: --help").
 *   #109  fire-and-forget saves raced process exit — CLI flows flush; the
 *         cold-process spawn list is itself the flush proof.
 *   #110  audit.healthCheck() contract drift (validate always failed).
 *   habitat CLI grant flush: vant habitat grant persists across processes.
 *
 * ISOLATION: scratch brain (VANT_BRAIN) + scratch config namespace;
 * subprocesses inherit VANT_BRAIN via env.
 */

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('op-test-' + Date.now().toString(36));

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const ok = await fn();
        if (ok === false) throw new Error('assertion failed');
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function lib(name) { return path.join(ROOT, 'lib', name); }

/** Run a node snippet as a REAL child process sharing the scratch brain. */
function coldRun(script, label, extraEnv = {}) {
    const r = spawnSync('node', ['-e', script], { timeout: 30000,
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN, ...extraEnv }
    });
    if (r.status !== 0) throw new Error(label + ' child exit ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 400));
    return r.stdout;
}

async function main() {
    console.log('\n\ud83d\udd12 OPERATOR CAPS + FLUSH TESTS (pass 88)\n');
    console.log('  (scratch brain: ' + SCRATCH_BRAIN + ')\n');

    const brain = require(lib('brain'));
    const config = require(lib('config'));

    // ---------- #108/#105: persisted caps hydrate at boot (cold) ----------
    console.log('  #108/#105 persisted operator capabilities:');

    await test('negative control: boot scopes lacking spawn + NO persisted caps -> canSpawn denied', () => {
        // The boot task's own scopes satisfy can() via sudo linkage, so the
        // sharp negative control grants read/write scopes only: without a
        // persisted capabilities row, canSpawn stays deny-by-default.
        const out = coldRun(`
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'neg', scopes: ['read','write'], debug: false });
            const sb = require(${JSON.stringify(lib('sandbox'))});
            console.log('CAPS=' + JSON.stringify({ spawn: sb.can('canSpawn'), write: sb.can('canWrite') }));
        `, 'negative');
        const m = out.match(/CAPS=(\{.*\})/);
        assert(m, 'caps line missing: ' + out.slice(0, 200));
        const caps = JSON.parse(m[1]);
        assert(caps.spawn === false, 'expected canSpawn false without persisted grant: ' + m[1]);
    });

    // (pass 123) THE CI-FAILURE PIN, inverted into an assertion: with
    // operator caps persisted in the DEFAULT ('vant') brain but NOT in the
    // VANT_BRAIN-active brain, a scoped cold child must stay denied. The old
    // hydrate resolved via brain.getCurrentBrain() (ignores VANT_BRAIN,
    // falls to 'vant'), so pollution of the default brain leaked across the
    // brain boundary — this exact scenario failed CI on pass 122. This pin
    // FAILS if hydrate ever stops honoring VANT_BRAIN, or if any grant has
    // already leaked into this checkout (diagnostic lists the offenders).
    await test('default-brain caps do NOT leak into a VANT_BRAIN-scoped boot', () => {
        // Plant via the RESOLVED vant path (private-leaning trees resolve
        // private; bare CI trees fall back to the tracked public brain —
        // resolveBrainPath is exactly what loadBrainConfig consults). It
        // returns { path, type } (or null), matching config.js's use.
        const resolved = brain.resolveBrainPath('vant');
        const vantConfigPath = resolved && resolved.path ? path.join(resolved.path, 'config.json') : null;
        let priorRaw = null;
        if (vantConfigPath) { try { priorRaw = fs.readFileSync(vantConfigPath, 'utf8'); } catch (e) { priorRaw = null; } }
        try {
            if (vantConfigPath) {
                let prior = null;
                try { prior = JSON.parse(priorRaw); } catch (e) { prior = null; }
                const merged = { ...(prior || {}), orgchart: { ...((prior && prior.orgchart) || {}), operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true } } };
                assert(config.saveBrainConfig('vant', merged), 'plant: saveBrainConfig(vant) failed');
            }
            const out = coldRun(`
                require(${JSON.stringify(lib('boot'))}).init({ taskId: 'leak', scopes: ['read','write'], debug: false });
                const sb = require(${JSON.stringify(lib('sandbox'))});
                console.log('CAPS=' + JSON.stringify({ spawn: sb.can('canSpawn'), write: sb.can('canWrite') }));
            `, 'leak-pin');
            const m = out.match(/CAPS=(\{.*\})/);
            assert(m, 'caps line missing: ' + out.slice(0, 200));
            const caps = JSON.parse(m[1]);
            // canSpawn is the discriminating signal: 'spawn' is NOT among the
            // boot task's scopes, so spawn:true here could only come from the
            // hydrate (the leak). canWrite stays true LEGITIMATELY — the boot
            // task's own ['read','write'] scopes satisfy can('canWrite') via
            // sudo linkage (see the negative control above).
            assert(caps.spawn === false,
                'default-brain operator caps leaked into the VANT_BRAIN-scoped child: ' + m[1]);
        } catch (e) {
            // Diagnostic pass over every brain config: name likely leak vectors.
            const offenders = [];
            const stack = [path.join(ROOT, 'models')];
            while (stack.length) {
                const dir = stack.pop();
                let entries;
                try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e2) { continue; }
                for (const ent of entries) {
                    const p = path.join(dir, ent.name);
                    if (ent.isDirectory()) stack.push(p);
                    else if (ent.name === 'config.json') {
                        try {
                            const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
                            if (cfg && cfg.orgchart && cfg.orgchart.operatorCapabilities) offenders.push(p);
                        } catch (e2) { /* unreadable */ }
                    }
                }
            }
            const hint = offenders.length
                ? ' — configs carrying operatorCapabilities: ' + offenders.join(', ')
                    + ' (a grant leaked into this checkout; old bare `vant org` default was grant)'
                : '';
            throw new Error(e.message + hint);
        } finally {
            // Restore the exact prior state (or absence) even on failure.
            if (vantConfigPath) {
                try {
                    if (priorRaw === null) fs.rmSync(vantConfigPath, { force: true });
                    else fs.writeFileSync(vantConfigPath, priorRaw);
                } catch (e) { /* surfaced by the leak-pin's next run */ }
            }
        }
    });

    await test('persist operatorCapabilities -> cold boot inherits them (#108 root fix)', () => {
        // Persist exactly like `vant org config --set-operator-caps` does.
        const existing = config.loadBrainConfig(SCRATCH_BRAIN) || {};
        const merged = { ...existing, orgchart: { ...(existing.orgchart || {}), operatorCapabilities: { canWrite: true, canSpawn: true } } };
        assert(config.saveBrainConfig(SCRATCH_BRAIN, merged), 'saveBrainConfig failed');
        const out = coldRun(`
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'pos', scopes: ['read','write','spawn'], debug: false });
            const sb = require(${JSON.stringify(lib('sandbox'))});
            const agents = require(${JSON.stringify(lib('agents'))});
            const r = agents.spawn({ name: 'caps-child-probe' });
            console.log('SPAWN=' + JSON.stringify(r));
            agents.flush().then(() => console.log('FLUSHED'));
        `, 'positive');
        assert(/SPAWN=\{"id":"agent_/.test(out), 'spawn must succeed in cold child with persisted caps: ' + out.slice(0, 300));
        assert(/FLUSHED/.test(out), 'flush must complete');
    });

    await test('legacy operatorCapabilities without canDelete upgrades on cold boot (Round 177 path)', () => {
        // Existing installs persisted only canRead/canWrite/canSpawn. Boot must
        // hydrate canDelete so shared tmp delete/clear stop refusing.
        const existing = config.loadBrainConfig(SCRATCH_BRAIN) || {};
        const merged = { ...existing, orgchart: { ...(existing.orgchart || {}), operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true } } };
        assert(config.saveBrainConfig(SCRATCH_BRAIN, merged), 'saveBrainConfig failed');
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-opcaps-'));
        try {
            const out = coldRun(`
                process.env.VANT_TMP_ROOT = ${JSON.stringify(tmpRoot)};
                (async () => {
                    require(${JSON.stringify(lib('boot'))}).init({ taskId: 'upgrade', scopes: ['read','write'], debug: false });
                    const sb = require(${JSON.stringify(lib('sandbox'))});
                    const tmp = require(${JSON.stringify(lib('tmp'))});
                    const put = await tmp.put('shared', 'legacy-upgrade.txt', 'x');
                    const del = await tmp.delete('shared', 'legacy-upgrade.txt');
                    const listed = await tmp.list('shared');
                    console.log('UPGRADE=' + JSON.stringify({ canDelete: sb.can('canDelete'), saved: put.saved, deleted: del.deleted, files: listed.files.length }));
                })().catch(e => console.log('UPGRADE-ERR=' + (e.code || e.name) + ':' + e.message));
            `, 'canDelete upgrade');
            const m = out.match(/UPGRADE=(\{.*\})/);
            assert(m, 'upgrade line missing: ' + out.slice(0, 300));
            const got = JSON.parse(m[1]);
            assert(got.canDelete === true, 'legacy canDelete must hydrate true: ' + m[1]);
            assert(got.saved === 'legacy-upgrade.txt' && got.deleted === 'legacy-upgrade.txt' && got.files === 0,
                'tmp shared put/delete must work after upgrade: ' + m[1]);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    await test('explicit canDelete:false is not widened by the upgrade rule', () => {
        const existing = config.loadBrainConfig(SCRATCH_BRAIN) || {};
        const merged = { ...existing, orgchart: { ...(existing.orgchart || {}), operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true, canDelete: false } } };
        assert(config.saveBrainConfig(SCRATCH_BRAIN, merged), 'saveBrainConfig failed');
        const out = coldRun(`
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'explicit-deny', scopes: ['read','write'], debug: false });
            const sb = require(${JSON.stringify(lib('sandbox'))});
            console.log('EXPLICIT=' + JSON.stringify({ canDelete: sb.can('canDelete') }));
        `, 'explicit canDelete false');
        const m = out.match(/EXPLICIT=(\{.*\})/);
        assert(m, 'explicit line missing: ' + out.slice(0, 200));
        assert(JSON.parse(m[1]).canDelete === false, 'explicit canDelete:false must stay false: ' + m[1]);
    });

    await test('legacy operatorCapabilities without canTrade upgrades on cold boot', () => {
        // Existing installs persisted only canRead/canWrite/canSpawn. Boot must
        // hydrate canTrade so dashboard market trades stop refusing.
        const existing = config.loadBrainConfig(SCRATCH_BRAIN) || {};
        const merged = { ...existing, orgchart: { ...(existing.orgchart || {}), operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true } } };
        assert(config.saveBrainConfig(SCRATCH_BRAIN, merged), 'saveBrainConfig failed');
        const out = coldRun(`
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'trade-upgrade', scopes: ['read','write'], debug: false });
            const sb = require(${JSON.stringify(lib('sandbox'))});
            console.log('TRADE=' + JSON.stringify({ canTrade: sb.can('canTrade'), canDelete: sb.can('canDelete') }));
        `, 'canTrade upgrade');
        const m = out.match(/TRADE=(\{.*\})/);
        assert(m, 'trade line missing: ' + out.slice(0, 300));
        const got = JSON.parse(m[1]);
        assert(got.canTrade === true, 'legacy canTrade must hydrate true: ' + m[1]);
        assert(got.canDelete === true, 'legacy canDelete must also hydrate true: ' + m[1]);
    });

    await test('explicit canTrade:false is not widened by the upgrade rule', () => {
        const existing = config.loadBrainConfig(SCRATCH_BRAIN) || {};
        const merged = { ...existing, orgchart: { ...(existing.orgchart || {}), operatorCapabilities: { canRead: true, canWrite: true, canSpawn: true, canDelete: true, canTrade: false } } };
        assert(config.saveBrainConfig(SCRATCH_BRAIN, merged), 'saveBrainConfig failed');
        const out = coldRun(`
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'explicit-trade-deny', scopes: ['read','write'], debug: false });
            const sb = require(${JSON.stringify(lib('sandbox'))});
            console.log('EXPLICIT_TRADE=' + JSON.stringify({ canTrade: sb.can('canTrade') }));
        `, 'explicit canTrade false');
        const m = out.match(/EXPLICIT_TRADE=(\{.*\})/);
        assert(m, 'explicit trade line missing: ' + out.slice(0, 300));
        assert(JSON.parse(m[1]).canTrade === false, 'explicit canTrade:false must stay false: ' + m[1]);
    });

    await test('widen-only: boot never NARROWS a host-configured sandbox', () => {
        const out = coldRun(`
            const sb = require(${JSON.stringify(lib('sandbox'))});
            sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });
            require(${JSON.stringify(lib('boot'))}).init({ taskId: 'host', scopes: ['read'], debug: false });
            console.log('HOSTCAPS=' + JSON.stringify({ spawn: sb.can('canSpawn') }));
        `, 'widen-only');
        assert(/HOSTCAPS=\{"spawn":true\}/.test(out), 'host authority must survive boot: ' + out.slice(0, 200));
    });

    // ---------- #106/#109: CLI spawn round-trip (real, cold-persisted) ----------
    console.log('\n  #106/#109 agents CLI is real + flush persists:');

    await test('vant agents spawn CLI persists; SECOND process lists the agent', () => {
        const r1 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'spawn', 'cli-cold-probe'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r1.status === 0, 'spawn exit ' + r1.status + ': ' + (r1.stderr || r1.stdout).slice(0, 300));
        assert(/✓ Spawned agent: agent_/.test(r1.stdout), 'spawn output: ' + r1.stdout.slice(0, 200));
        assert(/persisted/.test(r1.stdout), 'flush confirmation missing');
        const r2 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'list'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r2.status === 0, 'list exit ' + r2.status + ': ' + (r2.stderr || r2.stdout).slice(0, 300));
        assert(/cli-cold-probe/.test(r2.stdout), 'agent must survive the process boundary (flush proof): ' + r2.stdout.slice(0, 300));
    });

    await test('vant agents kill CLI terminates + persists (second process sees it gone)', () => {
        const r1 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'spawn', 'cli-kill-probe'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        const id = (r1.stdout.match(/agent_[a-z0-9]+/) || [])[0];
        assert(id, 'spawned id not found: ' + r1.stdout.slice(0, 200));
        const r2 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'kill', id], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r2.status === 0, 'kill exit ' + r2.status + ': ' + (r2.stderr || r2.stdout).slice(0, 300));
        const r3 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'info', id], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r3.status !== 0, 'killed agent must be gone in a fresh process');
    });

    await test('subcommand-level --help prints usage, never acts (#107)', () => {
        const r = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'spawn', '--help'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r.status === 0, 'help exit ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 200));
        assert(/Usage:/.test(r.stdout), 'usage text missing: ' + r.stdout.slice(0, 200));
        assert(!/Spawning/.test(r.stdout), 'help must not spawn');
        const r2 = spawnSync('node', [path.join(ROOT, 'bin', 'agents.js'), 'kill', '--help'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r2.status === 0 && /Usage:/.test(r2.stdout), 'kill --help must print usage');
        assert(!/Terminated/.test(r2.stdout), 'help must not kill');
    });

    // ---------- bare `vant org` must not grant (pass 123; ci.js smoke bug) ----------
    console.log('\n  bare vant org is read-only (pass 123):');

    await test('bare `vant org` shows status and persists nothing', () => {
        // Snapshot every brain config.json under models/private (path + bytes)
        // before/after: the bare run must not create, modify, or delete any.
        // (Ordering-proof: earlier tests in this suite legitimately persisted
        // configs — e.g. the positive test's scratch grant — so existence
        // alone proves nothing; byte equality does. Runtime state like the
        // lazy escrow ledger (orgchart/escrow.json) is allowed to appear.)
        const modelsPrivate = path.join(ROOT, 'models', 'private');
        const configSnapshot = () => {
            const found = [];
            const stack = [modelsPrivate];
            while (stack.length) {
                const dir = stack.pop();
                let entries;
                try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
                for (const ent of entries) {
                    const p = path.join(dir, ent.name);
                    if (ent.isDirectory()) stack.push(p);
                    else if (ent.name === 'config.json') {
                        try { found.push(p + ':' + fs.readFileSync(p, 'utf8')); } catch (e) { found.push(p + ':<unreadable>'); }
                    }
                }
            }
            return found.sort().join('\n');
        };
        const before = configSnapshot();
        const r = spawnSync('node', [path.join(ROOT, 'bin', 'org.js')], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r.status === 0, 'bare org exit ' + r.status + ': ' + (r.stderr || r.stdout).slice(0, 300));
        assert(/Org operator status/.test(r.stdout), 'bare default must be read-only status: ' + r.stdout.slice(0, 200));
        assert(!/granted for this process/.test(r.stdout), 'bare default must never grant');
        assert(configSnapshot() === before, 'bare org must not create or modify any brain config.json');
    });

    // ---------- issue #119: persisted grant is REAL end-to-end ----------
    console.log('\n  issue #119: the persisted grant answers the teams write path:');

    await test('exactly `vant org grant` then a SEPARATE-process teams write succeeds (#119 repro) + org status shows hydrated truth', () => {
        // Step 1: the reporter's exact grant command (fresh process).
        const g = spawnSync('node', [path.join(ROOT, 'bin', 'org.js'), 'grant', '--capabilities', 'canWrite,canAdmin,canDelete'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(g.status === 0, 'grant exit ' + g.status + ': ' + (g.stderr || g.stdout).slice(0, 300));
        assert(/persisted to brain config/.test(g.stdout), 'grant must persist (no --session-only): ' + g.stdout.slice(0, 300));

        // Step 2: `vant org status` in a fresh process now reports the HYDRATED
        // authority (boots read-scope exactly like the write path), not a
        // pre-boot denial next to a persisted config (the reporter's step-2
        // complaint that the two contradicted each other).
        const s = spawnSync('node', [path.join(ROOT, 'bin', 'org.js'), 'status'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(s.status === 0, 'status exit ' + s.status);
        assert(/canWrite: true/.test(s.stdout), 'status must show the hydrated canWrite (issue #119 step-2): ' + s.stdout.slice(0, 300));

        // Step 3: the reported step-3 DENIED write, in a fresh process via the
        // real CLI: `vant teams create` boots read-scope, hydrates, writes.
        const orgName = 'issue119-org-' + Date.now().toString(36);
        const w = spawnSync('node', [path.join(ROOT, 'bin', 'teams.js'), 'create', orgName], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(w.status === 0, 'teams create exit ' + w.status + ': ' + (w.stderr || w.stdout).slice(0, 300));
        assert(new RegExp('Org created: ' + orgName).test(w.stdout), 'write must succeed with the persisted grant: ' + w.stdout.slice(0, 300));
    });

    // ---------- bare `vant org` must not grant... but still AFTER the #119
    // test the read-only guarantee must hold (guarded in the bare test
    // above by byte-equality; a plus-up below keeps the grant path itself
    // from leaking into `org status`).

    // ---------- #110: audit healthCheck contract ----------
    console.log('\n  #110 audit.healthCheck contract:');

    await test('healthCheck returns {healthy, issues, entries} (validate reads this)', () => {
        const audit = require(lib('audit'));
        const h = audit.healthCheck();
        assert(h.healthy === true, 'healthy must be a real boolean: ' + JSON.stringify(h));
        assert(Array.isArray(h.issues) && h.issues.length === 0, 'issues array: ' + JSON.stringify(h.issues));
        assert(typeof h.entries === 'number', 'entries count: ' + JSON.stringify(h));
        assert(h.status === 'ok', 'status: ' + JSON.stringify(h));
    });

    // ---------- habitat CLI flush (#109 class) ----------
    console.log('\n  habitat CLI grant flush:');

    await test('vant habitat grant persists across processes (flush before exit)', () => {
        const ws = 'org-flush-' + Date.now().toString(36);
        const r1 = spawnSync('node', [path.join(ROOT, 'bin', 'habitat.js'), 'init', ws], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r1.status === 0, 'init exit ' + r1.status + ': ' + (r1.stderr || r1.stdout).slice(0, 300));
        const r2 = spawnSync('node', [path.join(ROOT, 'bin', 'habitat.js'), 'grant', ws, 'editor', 'flush-user'], { timeout: 30000,
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
        });
        assert(r2.status === 0, 'grant exit ' + r2.status + ': ' + (r2.stderr || r2.stdout).slice(0, 300));
        // COLD read: roles must be on disk already (grant used to race exit).
        const out = coldRun(`
            require(${JSON.stringify(lib('habitat'))}).getSharedReady().then(h => {
                console.log('ROLES=' + JSON.stringify(h.getUserRoles('${ws}', 'flush-user')));
            });
        `, 'cold roles');
        const m = out.match(/ROLES=(\[.*\])/);
        assert(m, 'roles line missing: ' + out.slice(0, 300));
        assert(JSON.parse(m[1]).includes('editor'), 'editor role must persist: ' + m[1]);
    });

    // ---------- Summary ----------
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch(e => {
    console.error('SUITE ERROR:', e.stack || e.message);
    process.exit(1);
});
