#!/usr/bin/env node
/**
 * getStackSkills() must not invent a per-brain row for a stack entry whose
 * brain directory is gone.
 *
 * The stack in models/state.json is persisted state, so it can name a brain
 * that was later deleted (or residue another suite left behind). For such an
 * entry getStackSkills() used to emit `byBrain[<name>]` anyway - an object
 * with no `skills` array - and any consumer that iterates byBrain (the
 * async-called-sync pin is one) broke on the phantom.
 *
 * The fix skips a stack name when brain.resolveBrainPath() finds no
 * private/public tree, and pushes with the side that DOES exist: pushBrain()
 * defaults to private and throws for a brain that only lives in
 * models/public (a fresh checkout has no models/private/vant). This suite
 * builds both states in a throwaway cwd (its own models/) and runs lib/skills
 * in a child, so the operator's brain and the active stack are never
 * touched.
 *
 * Run: node tests/skills-stack-phantom.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const PHANTOM = 'phantom-' + process.pid;
const REAL = 'real-' + process.pid;
const PUBONLY = 'pubonly-' + process.pid;

function buildTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-skills-phantom-'));
    fs.mkdirSync(path.join(dir, 'models', 'private', REAL), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', PUBONLY), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: [PHANTOM, REAL, PUBONLY], currentBrain: REAL })
    );
    return dir;
}

async function main() {
    console.log('\n🧠 getStackSkills() SKIPS A PHANTOM STACK ENTRY\n');

    const tree = buildTree();
    let byBrain = null;
    let brains = null;

    try {
        const script = `
            const skills = require(process.env.SKILLS_MODULE);
            skills.getStackSkills().then(r => {
                process.stdout.write('__RESULT__' + JSON.stringify(r) + '\\n');
            }).catch(e => {
                process.stderr.write('ERR ' + e.message);
                process.exit(1);
            });
        `;
        // Drop any ambient pin: the stack is read from this throwaway tree's
        // state.json, and the child must not inherit the runner's scratch brain.
        const env = { ...process.env, SKILLS_MODULE: path.join(ROOT, 'lib', 'skills'), VANT_BRAIN_QUIET: '1' };
        delete env.VANT_BRAIN;
        delete env.VANT_BRAIN_STRICT;

        const out = await runNode(script, { cwd: tree, env, timeoutMs: 20000, label: 'skills-stack-phantom' });
        const line = out.split('\n').find(l => l.startsWith('__RESULT__'));
        if (!line) throw new Error('child printed no result marker: ' + out.slice(0, 300));
        const parsed = JSON.parse(line.slice('__RESULT__'.length));
        byBrain = parsed.byBrain || {};
        brains = parsed.brains || [];
    } finally {
        fs.rmSync(tree, { recursive: true, force: true });
    }

    await testAsync('a stack entry with no brain directory is absent from byBrain', async () => {
        if (PHANTOM in byBrain) return bad('phantom ' + PHANTOM + ' leaked into byBrain: ' + JSON.stringify(byBrain[PHANTOM]));
        return ok();
    });

    await testAsync('a real brain is still present with an array of skills (control)', async () => {
        if (!(REAL in byBrain)) return bad('real brain ' + REAL + ' missing from byBrain: ' + JSON.stringify(Object.keys(byBrain)));
        if (!Array.isArray(byBrain[REAL].skills)) return bad('byBrain.' + REAL + '.skills is not an array');
        return ok();
    });

    await testAsync('a brain that exists only on the public side still yields skills', async () => {
        const v = byBrain[PUBONLY];
        if (!v) return bad('public-only brain ' + PUBONLY + ' missing from byBrain');
        if (!Array.isArray(v.skills)) return bad('byBrain.' + PUBONLY + ' is ' + JSON.stringify(v).slice(0, 120));
        return ok();
    });

    await testAsync('the reported stack is unchanged (skip applies only to byBrain)', async () => {
        if (JSON.stringify(brains) !== JSON.stringify([PHANTOM, REAL, PUBONLY])) {
            return bad('brains changed: ' + JSON.stringify(brains));
        }
        return ok();
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('harness error:', e); process.exit(1); });
