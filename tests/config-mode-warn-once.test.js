// The loose-secret-mode WARN printed twice per command on a fresh install:
// bin/vant.js loaded the config (warn), then dispatched bin/<cmd>.js, which
// loaded the same config in its own process (warn again).
//
// The latch lives at the SOURCE (lib/config.js warnLooseSecretFile), keyed by
// path AND mode, and the keys ride VANT_SECRET_MODE_WARNED into the child, so
// the child is muted per reported key - never wholesale. That is why these pins
// grade both directions: a repeat is silent, a CHANGED mode and a DIFFERENT file
// still speak.
//
// Run: node tests/config-mode-warn-once.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const LINE = /carries secrets but is mode/g;

let pass = 0;
let fail = 0;
function pin(name, fn) {
    try {
        fn();
        pass += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail += 1;
        console.log('  \u2717 ' + name + ' :: ' + (e && e.message));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

let seq = 0;
function fixture() {
    seq += 1;
    const dir = path.join(ROOT, '.agent_tmp', 'config-warn-' + process.pid + '-' + seq);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', 'wb'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['wb'], currentBrain: 'wb' }));
    return dir;
}
function looseConfig(dir, mode, brain) {
    const p = path.join(dir, 'models', 'private', brain || 'wb', 'config.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ github: { token: 'not-a-real-token' } }));
    fs.chmodSync(p, mode);
    return p;
}
function reap(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

// Both streams: a warn may land on either, and a pin that reads only stdout
// grades the channel rather than the latch.
function ran(argv, dir, env) {
    const r = spawnSync(process.execPath, argv, { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
    if (r.error) throw new Error('spawn failed: ' + r.error.message);
    return String(r.stdout || '') + String(r.stderr || '');
}
function cleanEnv() {
    const env = { ...process.env, VANT_BRAIN: 'wb' };
    delete env.VANT_LOG_LEVEL;                 // an inherited level silences WARN
    delete env.VANT_SECRET_MODE_WARNED;        // the latch must start empty per command
    return env;
}
// A dispatched command: bin/vant.js loads config, then spawns the subcommand.
function runCliAll(dir) {
    return ran([VANT, 'onboard', 'read', 'identity.md'], dir, cleanEnv());
}

pin('W1 a dispatched command warns ONCE for a loose config (was twice)', () => {
    const dir = fixture();
    try {
        looseConfig(dir, 0o644);
        const text = runCliAll(dir);
        const hits = text.match(LINE) || [];
        assert(hits.length === 1, 'expected 1 warning line, got ' + hits.length);
        assert(/is mode 0644/.test(text), 'the warning must name the mode it found');
    } finally { reap(dir); }
});

pin('W2 a CHANGED mode still warns after the latch', () => {
    const dir = fixture();
    try {
        const p = looseConfig(dir, 0o644);
        const first = runCliAll(dir);
        assert((first.match(LINE) || []).length === 1, 'baseline run must warn once');
        fs.chmodSync(p, 0o660);
        const second = runCliAll(dir);
        const hits = second.match(LINE) || [];
        assert(hits.length === 1, 'a changed mode is a NEW warning: got ' + hits.length);
        assert(/is mode 0660/.test(second), 'the second warning must name 0660');
    } finally { reap(dir); }
});

pin('W3 an owner-only config warns at all (control: 0600)', () => {
    const dir = fixture();
    try {
        looseConfig(dir, 0o600);
        const text = runCliAll(dir);
        assert((text.match(LINE) || []).length === 0, 'an owner-only file must not warn');
    } finally { reap(dir); }
});

pin('W4 a second FILE still warns in the same process (the latch is per key)', () => {
    const dir = fixture();
    try {
        const a = looseConfig(dir, 0o644, 'wb');
        const b = looseConfig(dir, 0o644, 'wb2');
        const script = 'const c=require(' + JSON.stringify(path.join(ROOT, 'lib', 'config.js')) + ');'
            + 'for (const f of ' + JSON.stringify([a, b]) + ') c.warnLooseSecretFile(f);'
            + 'for (const f of ' + JSON.stringify([a, b]) + ') c.warnLooseSecretFile(f);';
        const text = ran(['-e', script], dir, cleanEnv());
        const hits = text.match(LINE) || [];
        assert(hits.length === 2, 'two files warn once each and never twice: got ' + hits.length);
    } finally { reap(dir); }
});

pin('W5 the same file+mode twice in one process warns once', () => {
    const dir = fixture();
    try {
        const a = looseConfig(dir, 0o644);
        const script = 'const c=require(' + JSON.stringify(path.join(ROOT, 'lib', 'config.js')) + ');'
            + 'const r1=c.warnLooseSecretFile(' + JSON.stringify(a) + ');'
            + 'const r2=c.warnLooseSecretFile(' + JSON.stringify(a) + ');'
            + 'process.stderr.write("VANTRESULT " + JSON.stringify({first:r1.loose, second:r2.loose, suppressed:r2.suppressed||null}) + "\\n");';
        const text = ran(['-e', script], dir, cleanEnv());
        assert((text.match(LINE) || []).length === 1, 'one warning for a repeated key');
        assert(/VANTRESULT \{"first":true,"second":true,"suppressed":"already-warned"\}/.test(text),
            'the second call still reports loose:true (the verdict is unchanged, only the print is latched)');
    } finally { reap(dir); }
});

console.log('\n' + (fail === 0 ? '\u2713 ' : '\u2717 ') + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail === 0 ? 0 : 1;
