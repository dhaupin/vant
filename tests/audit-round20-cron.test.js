#!/usr/bin/env node
/**
 * Audit round 20, lane C — the gates that were read as values.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-cron.test.js
 *
 *   R20C-1  vant.act() returned an ERROR after a completed operation: it called
 *           audit.log(<object>) where the ledger requires a STRING action
 *   R20C-2  vant.computeEval's QoS gate tested a Promise (always truthy), so
 *           the 10/min cap never refused
 *   R20C-3  msg.post's QoS gate had the same shape (500/min never refused)
 *   R20C-4  the zen breath gate had the same shape (1/min never refused)
 *   R20C-5  cron.schedule's QoS gate had the same shape (100/min never refused)
 *   R20C-6  cron.restoreState() restored handler-less jobs as ENABLED, and
 *           run() answered a raw TypeError for them
 *   R20C-7  cron.run() counted a REJECTING async handler as a success and let
 *           the rejection escape as an unhandledRejection
 *   R20C-8  transform.restore() restored nine systems only when the payload
 *           ALSO carried `market`, and restored agents2 twice
 *
 * The cron rate pin (R20C-5) runs LAST: the gate is a process-wide 60s window
 * with no reset, so every later schedule() in this file would be refused.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round20cron');

let passed = 0, failed = 0;
const failures = [];
const rejections = [];

// A rejecting handler must fail a PIN, never kill the runner with node's
// default --unhandled-rejections=throw.
process.on('unhandledRejection', (e) => {
    rejections.push(e && e.message ? e.message : String(e));
});

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function fresh(name) { const d = path.join(SCRATCH, name); rmrf(d); fs.mkdirSync(d, { recursive: true }); return d; }

async function main() {
    console.log('\n\u23f0 AUDIT ROUND 20 (CRON/TRANSFORM) PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    // The agent/audit pins write brain state: point the whole run at a
    // throwaway brain (auto-reaped on exit) instead of models/private/vant.
    const BRAIN = require('./scratch-brain').scratchBrain('r20c-' + process.pid);

    const cron = require('../lib/cron');
    const vant = require('../lib/vant');

    // ---------------------------------------------------------------- R20C-1

    await check('R20C-1: vant.act() reports the operation it completed', async () => {
        const r = await vant.act(() => 'round20-result');
        assert(!r.error, 'act() answered an error after the operation ran: ' + JSON.stringify(r));
        assert(r.success === true, 'act() did not answer success: ' + JSON.stringify(r));
        assert(r.result === 'round20-result', 'act() lost the result: ' + JSON.stringify(r));
    });

    // ---------------------------------------------------------------- R20C-2

    await check('R20C-2: computeEval refuses past its 10/min QoS window', async () => {
        let refusedAt = null;
        let lastErr = null;
        for (let i = 0; i < 12; i++) {
            try {
                await vant.computeEval('1+1', { lang: 'node' });
            } catch (e) {
                lastErr = e;
                if (e && e.code === 'RATE_LIMIT_EXCEEDED') { refusedAt = i; break; }
                throw new Error('call ' + i + ' failed for another reason: ' + (e && e.message));
            }
        }
        assert(refusedAt !== null, '12 computeEval calls were never rate limited (last error: ' + (lastErr && lastErr.message) + ')');
    });

    // ---------------------------------------------------------------- R20C-3

    await check('R20C-3: msg.post refuses past its 500/min QoS window', () => {
        // post() gates on sandbox.canWrite BEFORE the rate check; grant the
        // operator caps the bin/org.js way (the msg-sync suites do the same).
        const sb = require('../lib/sandbox').defaultSandbox;
        sb.setCapabilities({ canRead: true, canWrite: true });
        const msg = require('../lib/msg');

        let refusedAt = null;
        for (let i = 0; i < 505; i++) {
            // A missing conversation keeps the call cheap: the rate gate is
            // consumed before the conversation lookup.
            const r = msg.post('round20-no-such-conv', 'x');
            if (r && typeof r.error === 'string' && /Rate limit/.test(r.error)) { refusedAt = i; break; }
            assert(r && /Conversation not found/.test(r.error || ''), 'unexpected post() result at ' + i + ': ' + JSON.stringify(r));
        }
        assert(refusedAt !== null, '505 posts were accepted; the 500/min cap never refused');
        assert(refusedAt === 500, 'refused at call ' + refusedAt + ' (expected the 501st, index 500)');
    });

    // ---------------------------------------------------------------- R20C-4

    await check('R20C-4: a zen breath past its 1/min window does not think', async () => {
        const Ohm = require('../lib/zen').Ohm;
        const ohm = new Ohm({ thinkEnabled: true });
        const original = vant.think;
        let calls = 0;
        vant.think = async () => { calls++; return 'ok'; };
        try {
            ohm.breath = 3;
            await ohm._breathe();           // breath 4 -> allowed
            ohm.breath = 7;
            await ohm._breathe();           // breath 8 -> refused by the limiter
        } finally {
            vant.think = original;
        }
        assert(calls === 1, 'think() ran ' + calls + ' times across two breaths (expected 1)');
    });

    // ---------------------------------------------------------------- R20C-6

    await check('R20C-6: a handler-less restored job is dormant, not enabled', async () => {
        cron.stop();
        cron.schedule({ id: 'r20c-json', interval: 60000, handler: () => 'x', enabled: true });
        const wire = JSON.parse(JSON.stringify(cron.gatherState()));
        assert(wire.jobs.length === 1, 'gatherState did not serialize the job');
        assert(!('handler' in wire.jobs[0]), 'gatherState leaked a handler function into JSON-able state');

        const r = cron.restoreState(wire);
        assert(r && r.restored === true, 'restoreState refused: ' + JSON.stringify(r));
        assert(r.dormant === 1, 'restoreState reported dormant=' + r.dormant + ' (expected 1)');

        const st = cron.status('r20c-json');
        assert(st && st.enabled === false, 'a job with no handler was restored enabled: ' + JSON.stringify(st));

        cron.enable('r20c-json', true);
        const out = cron.run('r20c-json');
        assert(out && out.code === 'E_CRON_NO_HANDLER', 'run() on a handler-less job answered ' + JSON.stringify(out));
        cron.cancel('r20c-json');
    });

    // ---------------------------------------------------------------- R20C-7

    await check('R20C-7: cron.run settles an async handler instead of counting it', async () => {
        // Long interval + immediate cancel: the timer never fires in this run.
        cron.schedule({ id: 'r20c-async-ok', interval: 60000, handler: async () => 'done', enabled: true });
        const ok = await cron.run('r20c-async-ok');
        assert(ok.error === undefined, 'a resolving async handler failed: ' + JSON.stringify(ok));
        assert(ok.result === 'done' && ok.runs === 1, 'resolving async run answered ' + JSON.stringify(ok));
        cron.cancel('r20c-async-ok');

        cron.schedule({ id: 'r20c-async-boom', interval: 60000, handler: async () => { throw new Error('boom'); }, enabled: true });
        const bad = await cron.run('r20c-async-boom');
        assert(bad.error === 'boom', 'a rejecting async handler answered ' + JSON.stringify(bad));
        const st = cron.status('r20c-async-boom');
        assert(st && st.runs === 0, 'a failed async run was counted as a run: ' + JSON.stringify(st));
        cron.cancel('r20c-async-boom');

        // Give the microtask queue a turn: an escaping rejection would land here.
        await new Promise((resolve) => setImmediate(resolve));
        assert(rejections.length === 0, 'a rejection escaped as unhandledRejection: ' + rejections.join(', '));
    });

    // ---------------------------------------------------------------- R20C-8

    await check('R20C-8: transform.restore restores each section on its own presence', () => {
        const tree = fresh('transform-tree');
        fs.mkdirSync(path.join(tree, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(tree, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));

        const script = `
            const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform.js'))});
            (async () => {
                const agents = { agents: [], count: 0 };
                const cronSection = { jobs: [['cm', { id: 'cm', enabled: true }]], count: 1 };
                const out = {};
                for (const [label, extra] of [
                    ['noMarket', { cron: cronSection }],
                    // (round 51) market.restoreState now answers whether rows LANDED, so
                    // the control needs a real market section (listings/bids/trades) with
                    // a real listing - an items-only section was a presence fixture that
                    // the old label-on-presence transform counted as a restore.
                    ['withMarket', { market: { listings: [['lst_r20c8', { id: 'lst_r20c8', seller: 'okname', price: 1, status: 'open' }]], bids: [], trades: [], count: 1 }, agents2: { agents: [{ id: 'agent_x', name: 'okname', role: 'Agent', state: 'idle', created: Date.now() }] }, cron: cronSection }]
                ]) {
                    const r = await transform.restore(JSON.parse(JSON.stringify({ agents, ...extra })));
                    out[label] = r.restored;
                }
                console.log('R20C8:' + JSON.stringify(out));
                process.exit(0);
            })().catch(e => { console.log('R20C8-ERROR:' + (e && e.message)); process.exit(1); });
        `;
        const run = spawnSync(process.execPath, ['-e', script], {
            cwd: tree,
            encoding: 'utf8',
            timeout: 60000,
            env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
        });
        const out = String(run.stdout || '');
        assert(out.includes('R20C8:'), 'child restore failed: ' + (run.stderr || '').split('\n').slice(-3).join(' | '));
        const line = out.split('\n').find((l) => l.startsWith('R20C8:'));
        const restored = JSON.parse(line.slice('R20C8:'.length));

        assert(restored.noMarket.indexOf('cron') !== -1,
            'cron was NOT restored without a market section: ' + JSON.stringify(restored.noMarket));
        assert(restored.noMarket.some((x) => /^cron:dormant\(1 /.test(x)),
            'the dormant (handler-less) restore was not named: ' + JSON.stringify(restored.noMarket));
        // (round 51) a landed section is labelled with its count - market(1) - so the
        // control grades the section, not one exact spelling of it.
        assert(restored.withMarket.some((x) => /^market\(/.test(x)),
            'control: market did not restore: ' + JSON.stringify(restored.withMarket));
        assert(restored.withMarket.indexOf('agents2') === -1,
            'agents2 was restored twice (section 6 already restores it): ' + JSON.stringify(restored.withMarket));
    });

    // ---------------------------------------------------------------- R20C-9

    await check('R20C-9: pause()/resume() reach the roster on disk', async () => {
        const sb = require('../lib/sandbox').defaultSandbox;
        sb.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });
        const agents = require('../lib/agents');
        const roster = path.join(ROOT, 'models', 'private', BRAIN, 'orgchart', 'agents.json');

        const readState = (id) => {
            const raw = JSON.parse(fs.readFileSync(roster, 'utf8'));
            // The roster is an array of [id, agent] pairs (older shapes used a
            // plain object/array) - normalize all three.
            const list = Array.isArray(raw)
                ? raw.map((x) => (Array.isArray(x) ? x[1] : x))
                : (Array.isArray(raw.agents) ? raw.agents : Object.values(raw.agents || raw));
            const row = list.find((x) => x && x.id === id);
            return row ? row.state : null;
        };

        const a = await agents.spawn({ name: 'r20c-pauser', role: 'Agent' });
        assert(a && a.id, 'spawn refused: ' + JSON.stringify(a));
        try {
            const p = await agents.pause(a.id);
            assert(p && p.paused === true, 'pause refused: ' + JSON.stringify(p));
            if (agents.flush) await agents.flush();
            assert(fs.existsSync(roster), 'no roster was written at ' + roster);
            assert(readState(a.id) === 'paused', 'pause() did not reach the disk (state ' + readState(a.id) + ')');

            const r = await agents.resume(a.id);
            assert(r && r.resumed === true, 'resume refused: ' + JSON.stringify(r));
            if (agents.flush) await agents.flush();
            assert(readState(a.id) === 'idle', 'resume() did not reach the disk (state ' + readState(a.id) + ')');
        } finally {
            try { await agents.kill(a.id); } catch (e) { /* already gone */ }
            if (agents.flush) { try { await agents.flush(); } catch (e) { /* best effort */ } }
        }
    });

    // ---------------------------------------------------------------- R20C-5
    // LAST: this consumes the process-wide 100/min scheduling window.

    await check('R20C-5: cron.schedule refuses past its 100/min QoS window', () => {
        cron.stop();
        const ids = [];
        let refusedAt = null;
        let refusedCode = null;
        try {
            // Earlier pins in this file already spent a few slots, so schedule
            // until the gate refuses rather than assuming a fresh window.
            for (let i = 0; i < 130; i++) {
                const id = 'r20c-gate-' + i;
                try {
                    cron.schedule({ id, interval: 60000, handler: () => {}, enabled: false });
                    ids.push(id);
                } catch (e) {
                    refusedAt = i;
                    refusedCode = e.code;
                    break;
                }
            }
            assert(refusedAt !== null, '130 schedules in a minute were all accepted; the 100/min cap never refused');
            assert(refusedAt <= 100, 'refused only at call ' + refusedAt + ' (the cap is 100/min)');
            assert(refusedCode === 'RATE_LIMIT_EXCEEDED', 'refusal carried code ' + refusedCode + ' (expected RATE_LIMIT_EXCEEDED)');
            assert(cron.status('r20c-gate-' + refusedAt) === null, 'the refused task was still registered');
        } finally {
            for (const id of ids) cron.cancel(id);
        }
    });

    cron.stop();
    rmrf(SCRATCH);

    console.log('\n=== audit round 20 (cron/transform): ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('audit round 20 (cron/transform) crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
