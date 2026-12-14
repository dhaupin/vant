'use strict';
/**
 * `vant brain delete <name>` pins (vant#579)
 *
 * THE GAP. `vant brain pop` leaves the stack and keeps the files, and the
 * documented way to remove a brain was a manual `rm -rf` of
 * `models/private/<name>` and `models/public/<name>`. Nothing checked the
 * name, nothing repaired the stack, and nothing proved the delete left no
 * residue - so the deletion story in docs/about/data-minimization.md was
 * prose over a shell command.
 *
 * Each case runs the real CLI in a scratch root (cwd-anchored `models/`), so
 * the operator's tree is never touched.
 *
 * Run: node tests/brain-delete.test.js   (picked up by tests/run-all.js)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const CLI = path.join(REPO, 'bin', 'brain.js');
let failures = 0;

function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + detail}`);
}

function makeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brain-delete-'));
    for (const rel of ['models/private/vant', 'models/private/echo', 'models/public/echo']) {
        fs.mkdirSync(path.join(root, rel), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'models/private/vant/identity.md'), 'vant\n');
    fs.writeFileSync(path.join(root, 'models/private/echo/notes.md'), 'private note\n');
    fs.writeFileSync(path.join(root, 'models/public/echo/shared.md'), 'public note\n');
    fs.writeFileSync(path.join(root, 'models/state.json'), JSON.stringify({ stack: ['vant', 'echo'], currentBrain: 'vant' }));
    return root;
}

function run(root, argv) {
    return spawnSync(process.execPath, [CLI, ...argv], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
}

/** Every path under models/ whose name mentions the brain - the residue probe. */
function residue(root, name) {
    const out = [];
    (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.includes(name) || path.basename(path.dirname(p)).includes(name)) out.push(p);
        }
    })(path.join(root, 'models'));
    return out;
}

// ---- plan: nothing is deleted without --yes ----
{
    const root = makeRoot();
    const r = run(root, ['delete', 'echo']);
    const plan = r.stdout.indexOf('PLAN') !== -1;
    check('plan prints PLAN and the paths', r.status === 0 && plan && r.stdout.indexOf('models/private/echo') !== -1, `exit=${r.status} ${r.stdout}${r.stderr}`.slice(0, 300));
    check('plan deletes nothing', fs.existsSync(path.join(root, 'models/private/echo')) && fs.existsSync(path.join(root, 'models/public/echo')), 'a directory vanished on a plan');
    check('plan states the file count', /files:\s+2,\s+\d+ B/.test(r.stdout), r.stdout.slice(0, 300));
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- --yes: both trees go, the stack is repaired, no residue ----
{
    const root = makeRoot();
    const r = run(root, ['delete', 'echo', '--yes']);
    const gone = !fs.existsSync(path.join(root, 'models/private/echo')) && !fs.existsSync(path.join(root, 'models/public/echo'));
    check('--yes removes the private and the public directory', r.status === 0 && gone, `exit=${r.status} ${r.stdout}${r.stderr}`.slice(0, 300));
    const state = JSON.parse(fs.readFileSync(path.join(root, 'models/state.json'), 'utf8'));
    check('the deleted brain leaves the persisted stack', JSON.stringify(state.stack) === JSON.stringify(['vant']), JSON.stringify(state));
    check('the active brain is untouched', state.currentBrain === 'vant', state.currentBrain);
    check('residue probe finds no file named after the brain', residue(root, 'echo').length === 0, residue(root, 'echo').join(', '));
    check('the report says residue: none', /residue: none/.test(r.stdout), r.stdout.slice(0, 300));
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- a second delete refuses: the brain is not there ----
{
    const root = makeRoot();
    run(root, ['delete', 'echo', '--yes']);
    const r = run(root, ['delete', 'echo', '--yes']);
    check('a second delete refuses BRAIN_NOT_FOUND', r.status === 1 && /BRAIN_NOT_FOUND/.test(r.stderr), `exit=${r.status} ${r.stderr}`);
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- the active brain refuses: the pointer must not name a missing directory ----
{
    const root = makeRoot();
    const r = run(root, ['delete', 'vant', '--yes']);
    check('the active brain refuses E_BRAIN_ACTIVE', r.status === 1 && /E_BRAIN_ACTIVE/.test(r.stderr), `exit=${r.status} ${r.stderr}`);
    check('the active brain stays on disk', fs.existsSync(path.join(root, 'models/private/vant/identity.md')), 'identity.md was removed');
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- a traversal name refuses before any filesystem work ----
{
    const root = makeRoot();
    for (const bad of ['../private/vant', 'echo/../../vant', '..', '.', 'echo/notes.md']) {
        const r = run(root, ['delete', bad, '--yes']);
        check('refuses the unsafe name "' + bad + '"', r.status === 1 && fs.existsSync(path.join(root, 'models/private/vant/identity.md')), `exit=${r.status} ${r.stderr}`);
    }
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- a brain on the stack but missing from disk still refuses ----
{
    const root = makeRoot();
    fs.rmSync(path.join(root, 'models/private/echo'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'models/public/echo'), { recursive: true, force: true });
    const r = run(root, ['delete', 'echo', '--yes']);
    check('a brain with no directory refuses BRAIN_NOT_FOUND', r.status === 1 && /BRAIN_NOT_FOUND/.test(r.stderr), `exit=${r.status} ${r.stderr}`);
    fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n' + (failures ? failures + ' FAILED' : 'all brain-delete pins passed'));
process.exit(failures ? 1 : 0);

