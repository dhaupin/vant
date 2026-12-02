'use strict';

/**
 * Shared pilot harness.
 *
 * Every pilot script puts REAL pod processes on the wire, so every pilot needs
 * the same three seams: a free loopback port, a scratch brain that cannot touch
 * the operator's, and a way to drive a child pod. They were copied into each
 * script (reservePort lived in three of them, byte-identical) — this module is
 * the one home. A pilot should be a SCENARIO over this harness, not another
 * private copy of the plumbing.
 *
 * What this deliberately does NOT own: the acts. A scenario's assertions are
 * the point of that scenario; only the pod/port/brain mechanics are shared.
 *
 * Usage:
 *   const { reservePort, mintBrain, Pod } = require('./pilot/pods');
 *   const port = await reservePort();
 *   const pod = new Pod({ name: 'mesh-1', script: __filename,
 *       args: ['--node', 'mesh-1', String(port)], brain: mintBrain('mesh') });
 *   await pod.start();            // resolves on the child's ready line
 *   const r = await pod.call('topic', { topic: 't' });
 *   pod.stop();
 *
 * Brains are run-scoped (`<label>-<runId>-<n>`) and reaped on process exit, so
 * parallel pilots and repeated runs never collide or leave residue.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RUN_ID = Date.now().toString(36) + '-' + process.pid.toString(36);
let _seq = 0;
const _brains = new Set();
// Brains whose PUBLIC counterpart (models/public/<name>) already existed when
// minted. Boot writes public assets for the active brain even when the brain
// lives in models/private, and models/public is TRACKED, so a reap that only
// removed the private dir left committed-looking residue behind.
const _publicSeen = new Map();
let _armed = false;

/** A loopback port that answers free right now (bind-then-release). */
function reservePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const p = srv.address().port;
            srv.close(() => resolve(p));
        });
        srv.on('error', reject);
    });
}

/**
 * Mint a run-scoped scratch brain under models/private and arm its reap.
 * `opts.name` exists for the residue pin (prove a pre-existing public brain
 * is never reaped); production callers pass only the label.
 */
function mintBrain(label, opts = {}) {
    const name = opts.name || `${label}-${RUN_ID}-${++_seq}`;
    fs.mkdirSync(path.join(ROOT, 'models', 'private', name), { recursive: true });
    _brains.add(name);
    _publicSeen.set(name, fs.existsSync(path.join(ROOT, 'models', 'public', name)));
    if (!_armed) {
        _armed = true;
        process.once('exit', reapBrains);
    }
    return name;
}

function reapBrains() {
    for (const name of _brains) {
        try { fs.rmSync(path.join(ROOT, 'models', 'private', name), { recursive: true, force: true }); } catch (_e) { /* residue is the sweep's to find */ }
        if (!_publicSeen.get(name)) {
            try { fs.rmSync(path.join(ROOT, 'models', 'public', name), { recursive: true, force: true }); } catch (_e) { /* residue is the sweep's to find */ }
        }
    }
    _brains.clear();
    _publicSeen.clear();
}

/**
 * One child pod driven by JSON lines on stdin/stdout. The child answers
 * `{id, payload}` prefixed with `mark`; id 0 is its ready line.
 */
class Pod {
    constructor({ name, script, args = [], brain, env = {}, mark = '@@PILOT@@', timeoutMs = 20000 }) {
        this.name = name;
        this.script = script;
        this.args = args;
        this.brain = brain;
        this.env = env;
        this.mark = mark;
        this.timeoutMs = timeoutMs;
        this.seq = 0;
        this.pending = new Map();
    }

    start() {
        return new Promise((resolve, reject) => {
            this.child = spawn(process.execPath, [this.script, ...this.args], {
                env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }, this.brain ? { VANT_BRAIN: this.brain } : {}, this.env),
                stdio: ['pipe', 'pipe', 'pipe']
            });
            const dead = setTimeout(() => reject(new Error(`${this.name} never came up`)), this.timeoutMs);
            let buf = '';
            this.child.stdout.on('data', (d) => {
                buf += d.toString();
                let i;
                while ((i = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, i);
                    buf = buf.slice(i + 1);
                    if (!line.startsWith(this.mark)) continue;
                    const msg = JSON.parse(line.slice(this.mark.length));
                    if (msg.id === 0) { clearTimeout(dead); resolve(msg.payload); continue; }
                    const p = this.pending.get(msg.id);
                    if (p) { this.pending.delete(msg.id); p(msg.payload); }
                }
            });
            this.child.stderr.on('data', () => { /* library chatter */ });
            this.child.on('exit', (code) => {
                clearTimeout(dead);
                for (const p of this.pending.values()) p({ ok: false, error: 'pod exited ' + code });
                this.pending.clear();
            });
        });
    }

    call(cmd, args = {}) {
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${this.name}.${cmd} timed out`));
            }, this.timeoutMs);
            this.pending.set(id, (payload) => { clearTimeout(timer); resolve(payload); });
            this.child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n');
        });
    }

    stop() {
        try { this.child.stdin.end(); this.child.kill(); } catch (_e) { /* already gone */ }
    }
}

module.exports = { ROOT, RUN_ID, reservePort, mintBrain, reapBrains, Pod };
