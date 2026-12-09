#!/usr/bin/env node
/**
 * Round 68 pins - the noticeboard's send verdicts and the cron heartbeat's fire.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round68-cronnotice.test.js
 *
 * THE DEFECTS
 *
 * 1. `notices.push()` returned `{pushed:true, ok, handlers}` for ANY send that
 *    resolved. crew-bus answers `ok:false` for an envelope the peer refused and
 *    `handlers:0` when no subscriber ran on it, so a refused or dropped push
 *    was reported as a landed one. (The same class round 67 fixed in
 *    `lib/agora-sync.js`.)
 * 2. `notices.pull()` left a refused ask sitting out the whole timeout and then
 *    answered `reason:'timeout'` - a refusal misnamed as silence.
 * 3. The catch-up ack resolved `{ok:true, pulled:n}` even when the adoption could
 *    not be persisted (`_persistIfDirty().persisted === false`), so a pull that
 *    lived only in memory read as durable.
 * 4. `startContextHeartbeat()`'s handler caught a failed `context.ping()`, emitted
 *    `context:error` and RESOLVED - so the cron fire recorded `runs:1`,
 *    `failures:0`, `lastOutcome:'ok'` for a pulse that failed.
 *
 *   T1  push: a resolved `ok:false` send answers pushed:false/refused  (DISCRIMINATING)
 *   T2  push: a delivered but unhandled send answers not_handled      (DISCRIMINATING)
 *   T3  push: a stub bus with no counters keeps the old reading       (CONTROL)
 *   T4  pull: a refused ask fails fast as 'refused', not 'timeout'    (DISCRIMINATING)
 *   T5  pull: an ack whose adoption cannot persist answers ok:false   (DISCRIMINATING)
 *   T6  heartbeat: a failed ping is a FAILED fire                     (DISCRIMINATING)
 *   T7  heartbeat: a successful ping is a clean fire                   (CONTROL)
 *
 * The bus is a fake: this suite grades the module's verdict maths, never the
 * wire. Nothing touches the repo's models/ - the process chdirs into a temp
 * dir before any module loads.
 */

'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

process.env.VANT_BRAIN = '';
process.env.VANT_GATE_QUIET = '1';

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r68-cronnotice-'));
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');
process.chdir(TMP);

const notices = require(path.join(ROOT, 'lib', 'notices'));
const cron = require(path.join(ROOT, 'lib', 'cron'));
const event = require(path.join(ROOT, 'lib', 'event'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

let passed = 0;
let failed = 0;

function check(name, fn) {
    let r;
    try {
        r = fn();
    } catch (e) {
        r = { error: e.message };
    }
    if (r === true || (r && r.success)) {
        passed++;
        console.log('  \u2713 ' + name);
        return;
    }
    failed++;
    console.log('  \u2717 ' + name + ': ' + ((r && r.error) || 'assertion failed'));
}

const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

/** A bus stub with the three members notices uses. */
function fakeBus({ sendResult, nodes = ['peer'], onSend } = {}) {
    const handlers = new Map();
    return {
        onDispatch(type, fn) { handlers.set(type, fn); },
        nodes() { return nodes.map((name) => ({ name })); },
        status() { return { name: 'node-a' }; },
        async send(nodeName, type, payload) {
            if (onSend) return onSend(nodeName, type, payload, handlers);
            return sendResult;
        }
    };
}

(async () => {
    console.log('\n\ud83d\udcec ROUND 68 - NOTICE VERDICTS AND THE HEARTBEAT FIRE\n');

    // ---- T1/T2/T3: push grades the send answer --------------------------
    {
        const r = await notices.push(
            fakeBus({ sendResult: { ok: false, delivered: false, handlers: 0, handlersFailed: 0 } }),
            'peer');
        check('R68-L5-T1 push: a refused envelope is not a landed push', () =>
            r && r.pushed === false && r.reason === 'refused' && r.ok === false && r.handlers === 0
                ? ok() : bad(JSON.stringify(r)));
    }
    {
        const r = await notices.push(
            fakeBus({ sendResult: { ok: true, delivered: true, handlers: 0, handlersFailed: 0 } }),
            'peer');
        check('R68-L5-T2 push: delivered but no handler ran = not_handled', () =>
            r && r.pushed === false && r.reason === 'not_handled' && r.delivered === true
                ? ok() : bad(JSON.stringify(r)));
    }
    {
        const r = await notices.push(fakeBus({ sendResult: { ok: true } }), 'peer');
        check('R68-L5-T3 CONTROL: a stub bus with no counters keeps pushed:true', () =>
            r && r.pushed === true && r.ok === true && r.reason === undefined
                ? ok() : bad(JSON.stringify(r)));
    }

    // ---- T4: pull names a refusal instead of waiting out the timeout ----
    {
        const t0 = Date.now();
        const r = await notices.pull(
            fakeBus({ sendResult: { ok: false, delivered: false, handlers: 0 } }),
            'peer', { timeoutMs: 3000 });
        const ms = Date.now() - t0;
        check('R68-L5-T4 pull: a refused ask answers reason:refused, fast', () =>
            r && r.pulled === 0 && r.reason === 'refused' && ms < 1000
                ? ok() : bad(JSON.stringify(r) + ' ms=' + ms));
    }

    // ---- T5: an ack whose adoption cannot be persisted is not durable ---
    {
        const realPersist = stateStore.persist;
        stateStore.persist = () => false;
        let r;
        try {
            const bus = fakeBus({
                onSend: (node, type, payload, handlers) => {
                    // The peer's board ack, delivered on the same tick.
                    handlers.get('notice.board')({
                        from: 'peer',
                        payload: {
                            reqId: payload.reqId,
                            from: 'peer',
                            notes: [{ id: 'r68-note-1', from: 'peer', title: 'hello', ts: Date.now(), ttlMs: 0 }]
                        }
                    });
                    return { ok: true, delivered: true, handlers: 1 };
                }
            });
            r = await notices.pull(bus, 'peer', { timeoutMs: 500 });
        } finally {
            stateStore.persist = realPersist;
        }
        check('R68-L5-T5 pull: in-memory adoption answers ok:false/persist_refused', () =>
            r && r.pulled === 1 && r.ok === false && r.persisted === false && r.reason === 'persist_refused'
                ? ok() : bad(JSON.stringify(r)));
    }

    // ---- T6/T7: the heartbeat fire records the ping's own verdict -------
    {
        const ctx = require(path.join(ROOT, 'lib', 'context'));
        const realPing = ctx.ping;
        const seen = [];
        const onErr = (e) => seen.push(e);
        event.on('context:error', onErr);
        ctx.ping = async () => { const e = new Error('ping refused (pin)'); e.code = 'PROBE_PING'; throw e; };
        let r;
        let st;
        try {
            cron.startContextHeartbeat({ interval: 60000 });
            r = await cron.run('context-heartbeat');
            st = cron.status('context-heartbeat');
        } finally {
            cron.stopContextHeartbeat();
            ctx.ping = realPing;
            event.off('context:error', onErr);
        }
        check('R68-L5-T6 heartbeat: a failed ping is a failed fire', () =>
            r && /ping refused/.test(r.error || '')
                && st && st.failures === 1 && st.runs === 0 && st.lastOutcome === 'error'
                && seen.length === 1
                ? ok() : bad(JSON.stringify({ r, st, events: seen.length })));
    }
    {
        const ctx = require(path.join(ROOT, 'lib', 'context'));
        const realPing = ctx.ping;
        let r;
        let st;
        ctx.ping = async () => ({ ok: true });
        try {
            cron.startContextHeartbeat({ interval: 60000 });
            r = await cron.run('context-heartbeat');
            st = cron.status('context-heartbeat');
        } finally {
            cron.stopContextHeartbeat();
            ctx.ping = realPing;
        }
        check('R68-L5-T7 CONTROL: a successful ping is a clean fire', () =>
            r && r.error === undefined && st && st.runs === 1 && st.failures === 0 && st.lastOutcome === 'ok'
                ? ok() : bad(JSON.stringify({ r, st })));
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE FAILED: ' + (e && e.stack || e));
    process.exit(1);
});
