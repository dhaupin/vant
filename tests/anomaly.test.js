#!/usr/bin/env node
/**
 * Anomaly signals over the event stream (vant#608).
 *
 * THE GAP. Nothing in the tree computed "this is unusual". A grant that widens
 * authority, a burst of brain writes and a first-ever outbound host look like
 * ordinary rows, and no gate refuses them because none of them is an error.
 * Detection was the missing surface, not a missing check.
 *
 * DISCRIMINATION, stated honestly. `lib/anomaly.js` is a NEW module, so on the
 * pre-fix tree every pin below fails at require time (`MODULE_NOT_FOUND`) -
 * which is the whole finding: there was no detector. That is weaker evidence
 * than a behavioural flip, and this header says so instead of pretending. The
 * pins are behavioural against the FIXED tree: each one names the event it
 * feeds, the threshold it crosses, and the signal it expects, so a regression
 * in a rule fails a named pin rather than a require.
 *
 * The controls matter as much: A1 (normal traffic) and A3 (an ordinary,
 * non-elevated grant) must raise NOTHING, and A5's 99 writes must stay silent
 * one event below the threshold.
 *
 * Pins:
 *   A1  CONTROL: a normal workload raises nothing
 *   A2  an elevated grant raises ANOMALY_GRANT_ESCALATION (high)
 *   A3  CONTROL: an ordinary grant, below the burst, raises nothing
 *   A4  a burst of ordinary grants raises the burst signal (medium, count 3)
 *   A5  write.burst is exact at the threshold (99 silent, 100 raises, 101 silent)
 *   A6  the next window raises again (a counter, not a one-shot)
 *   A7  egress: warmup learns silently; a new host after warmup raises once
 *   A8  auth failures: 4 silent, 5 raise
 *   A9  the traveler rule fires on its event (dormant until one exists)
 *   A10 every row is audit-shaped and is the same row `onSignal` received
 *   A11 the state stays bounded under 3000 hosts and 3000 subjects
 *   A12 stop() detaches; a direct feed needs no bus
 *   A13 a bad bus is a typed refusal
 *
 * WIRING (vant#608's named gap, added after the library):
 *   A14 the BOOT SEAM attaches the default detector and the process bus
 *       feeds it (DISCRIMINATING: pre-fix, wire() left started:false / fed:0
 *       and an elevated grant produced no signal)
 *   A15 one signal is one durable audit row; a second wire() adds no handler
 *   A16 the durable row carries the audit schema (code/severity/subject/detail)
 *       and a normal workload writes none (control)
 *   A17 `vant security signals --json` reads the durable rows in a fresh
 *       process, and stdout is exactly one JSON object
 *   A18 attach() primes the cooldown from the chain: a restart inside the
 *       window does not repeat a signal (DISCRIMINATING: pre-fix there was
 *       no attach(), so the require failed)
 *
 * Run: node tests/anomaly.test.js
 */

'use strict';

const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('r608anomaly' + Date.now().toString(36));
process.env.VANT_BRAIN = SCRATCH_BRAIN;

const anomaly = require(path.join(ROOT, 'lib', 'anomaly'));
const { SignalDetector, CODES, SEVERITIES } = anomaly;
const { Event } = require(path.join(ROOT, 'lib', 'event'));
const eventBus = require(path.join(ROOT, 'lib', 'event'));
const audit = require(path.join(ROOT, 'lib', 'audit'));

/** The durable anomaly rows, oldest first. */
function anomalyRows() {
    let entries = [];
    try { entries = audit.getLedger().entries || []; } catch (e) { entries = []; }
    return entries.filter((r) => String((r && r.action) || '').startsWith('anomaly:'));
}

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** A detector on its own bus, with a clock the pin moves by hand. */
function rig(options = {}) {
    let t = 1000000;
    const rows = [];
    const det = new SignalDetector(Object.assign({
        now: () => t,
        onSignal: (row) => rows.push(row)
    }, options));
    const bus = new Event();
    det.start(bus);
    return { det, bus, rows, advance: (ms) => { t += ms; }, at: () => t };
}

function codes(rows) {
    return rows.map((r) => r.data.code);
}

(async () => {
    console.log('\n=== anomaly signals (#608) ===\n');

    await pin('A1 (control) a normal workload raises nothing', () => {
        const { det, bus } = rig();
        // A working session: some writes, a few stats, and the first outbound
        // calls of a fresh install (all inside warmup).
        for (let i = 0; i < 20; i++) bus.emit('storage:saved', { brain: 'vant', category: 'notes', key: 'k' + i });
        bus.emit('memory:stated', { key: 'state:one', brain: 'vant' });
        bus.emit('network:request:start', { url: 'https://api.github.com/repos/x/y', method: 'GET' });
        bus.emit('network:request:success', { url: 'https://api.github.com/repos/x/y', status: 200 });
        bus.emit('anomaly:signal', { code: 'ANOMALY_LOOP' });   // its own event is not a rule
        assert.deepStrictEqual(det.recent(), [], 'a normal workload raised ' + JSON.stringify(codes(det.recent())));
        assert.strictEqual(det.snapshot().signals, 0, 'the counter disagrees with the list');
    });

    await pin('A2 an elevated grant raises ANOMALY_GRANT_ESCALATION (high)', () => {
        const { det, bus, at } = rig();
        bus.emit('sudo:escalation_granted', { taskId: 'task-1', scope: 'admin', service: 'compute' });
        const rows = det.recent();
        assert.strictEqual(rows.length, 1, 'expected 1 signal, got ' + rows.length);
        assert.strictEqual(rows[0].data.code, CODES.GRANT_ESCALATION, 'code: ' + rows[0].data.code);
        assert.strictEqual(rows[0].data.severity, 'high', 'severity: ' + rows[0].data.severity);
        assert.strictEqual(rows[0].data.subject, 'task-1', 'subject: ' + rows[0].data.subject);
        assert.strictEqual(rows[0].data.detail.scope, 'admin', 'the signal does not name the scope');
        assert.strictEqual(rows[0].timestamp, at(), 'the stamp is not the clock surface');
    });

    await pin('A3 (control) an ordinary grant below the burst raises nothing', () => {
        const { det, bus } = rig();
        bus.emit('rules:granted', { principal: 'agent-1', capability: 'canRead', permit: true });
        bus.emit('rules:granted', { principal: 'agent-1', capability: 'canRead', permit: true });
        assert.deepStrictEqual(det.recent(), [], 'an ordinary read grant raised a signal');
        // A DENIED request is not a grant at all.
        bus.emit('rules:granted', { principal: 'agent-1', capability: 'admin', permit: false });
        assert.deepStrictEqual(det.recent(), [], 'a refused request was read as a grant');
    });

    await pin('A4 a burst of ordinary grants raises the burst signal (count 3)', () => {
        const { det, bus } = rig();
        for (let i = 0; i < 3; i++) bus.emit('rules:granted', { principal: 'agent-2', capability: 'canWrite', permit: true });
        const rows = det.recent();
        assert.strictEqual(rows.length, 1, 'expected 1 burst signal, got ' + rows.length);
        assert.strictEqual(rows[0].data.code, CODES.GRANT_ESCALATION, 'code: ' + rows[0].data.code);
        assert.strictEqual(rows[0].data.severity, 'medium', 'a burst is not high severity');
        assert.strictEqual(rows[0].data.count, 3, 'count: ' + rows[0].data.count);
        assert.strictEqual(rows[0].data.detail.reason, 'burst', 'the signal does not say why');
        // More in the same window: still one signal (the counter is not a stream).
        bus.emit('rules:granted', { principal: 'agent-2', capability: 'canWrite', permit: true });
        assert.strictEqual(det.recent().length, 1, 'a burst produced one signal per event');
    });

    await pin('A5 write.burst is exact at the threshold', () => {
        const { det, bus } = rig();
        for (let i = 0; i < 99; i++) bus.emit('storage:saved', { brain: 'vant', key: 'w' + i });
        assert.deepStrictEqual(det.recent(), [], '99 writes raised the 100-write signal');
        bus.emit('storage:saved', { brain: 'vant', key: 'w99' });
        assert.strictEqual(det.recent().length, 1, 'the 100th write did not raise');
        assert.strictEqual(det.recent()[0].data.code, CODES.WRITE_BURST, 'code: ' + det.recent()[0].data.code);
        assert.strictEqual(det.recent()[0].data.subject, 'vant', 'the signal is not scoped to the brain');
        bus.emit('storage:saved', { brain: 'vant', key: 'w100' });
        assert.strictEqual(det.recent().length, 1, 'the 101st write raised a second signal in one window');
        // A DIFFERENT brain has its own budget.
        bus.emit('storage:saved', { brain: 'other' });
        assert.strictEqual(det.recent().length, 1, 'a write in another brain borrowed the first brain\'s count');
    });

    await pin('A6 the next window raises again (a counter, not a one-shot)', () => {
        const { det, bus, advance } = rig();
        for (let i = 0; i < 100; i++) bus.emit('storage:saved', { brain: 'vant' });
        assert.strictEqual(det.recent().length, 1, 'the first window did not raise');
        advance(61000);                       // past the 60 s window AND the cooldown
        for (let i = 0; i < 100; i++) bus.emit('storage:saved', { brain: 'vant' });
        assert.strictEqual(det.recent().length, 2, 'the second window stayed silent');
    });

    await pin('A7 egress: warmup learns silently; a new host after warmup raises once', () => {
        const { det, bus, advance } = rig({ warmupMs: 10000 });
        bus.emit('network:request:start', { url: 'https://api.github.com/x', method: 'GET' });
        advance(20000);                        // warmup over
        bus.emit('network:request:start', { url: 'https://api.github.com/y', method: 'GET' });
        assert.deepStrictEqual(det.recent(), [], 'a host learned during warmup raised after it');
        bus.emit('network:request:start', { url: 'https://collector.example.net:8443/ingest', method: 'POST' });
        const rows = det.recent();
        assert.strictEqual(rows.length, 1, 'a first-ever host raised ' + rows.length + ' signals');
        assert.strictEqual(rows[0].data.code, CODES.EGRESS_NEW_HOST, 'code: ' + rows[0].data.code);
        assert.strictEqual(rows[0].data.subject, 'collector.example.net', 'the port or scheme leaked into the subject: ' + rows[0].data.subject);
        bus.emit('network:request:start', { url: 'https://collector.example.net/again', method: 'GET' });
        assert.strictEqual(det.recent().length, 1, 'the second request to the same host raised again');
        bus.emit('network:request:start', { url: 'https://other.example.org/z' });
        assert.strictEqual(det.recent().length, 2, 'a second new host did not raise');
    });

    await pin('A8 auth failures: 4 silent, 5 raise', () => {
        const { det, bus } = rig();
        for (let i = 0; i < 4; i++) bus.emit('mcp:auth:failed', { method: 'guest_invalid_token' });
        assert.deepStrictEqual(det.recent(), [], '4 failures raised the 5-failure signal');
        bus.emit('mcp:auth:failed', { method: 'guest_invalid_token' });
        assert.strictEqual(det.recent().length, 1, 'the 5th failure did not raise');
        assert.strictEqual(det.recent()[0].data.code, CODES.AUTH_FAILURE_BURST, 'code: ' + det.recent()[0].data.code);
    });

    await pin('A9 the traveler rule fires on its event (dormant until one exists)', () => {
        const { det, bus } = rig();
        bus.emit('traveler:off-route', { id: 'tr-1', why: 'hop landed off the route' });
        const rows = det.recent();
        assert.strictEqual(rows.length, 1, 'the off-route event raised nothing');
        assert.strictEqual(rows[0].data.code, CODES.TRAVELER_OFF_ROUTE, 'code: ' + rows[0].data.code);
        assert.strictEqual(rows[0].action, 'anomaly:traveler-off-route', 'action: ' + rows[0].action);
    });

    await pin('A10 every row is audit-shaped and is the row onSignal received', () => {
        const { det, bus, rows } = rig();
        bus.emit('sudo:escalation_granted', { taskId: 'task-9', scope: 'exec' });
        const stored = det.recent();
        assert.strictEqual(rows.length, 1, 'onSignal did not receive the row');
        assert.deepStrictEqual(rows[0], stored[0], 'onSignal saw a different row than recent()');
        for (const row of stored) {
            assert.strictEqual(typeof row.timestamp, 'number', 'timestamp is not a number');
            assert.match(row.action, /^anomaly:[a-z-]+$/, 'action is not an audit action: ' + row.action);
            assert.ok(SEVERITIES.includes(row.data.severity), 'severity is not ranked: ' + row.data.severity);
            assert.strictEqual(typeof row.data.code, 'string', 'code is missing');
            assert.ok(JSON.stringify(row).length < 1000, 'a signal row is unbounded: ' + JSON.stringify(row).length);
        }
        // The converter is the same one: a hand-built signal exports the same shape.
        const again = det.toAuditRow({ code: CODES.WRITE_BURST, severity: 'low', at: 5, subject: 'x', detail: {} });
        assert.strictEqual(again.action, 'anomaly:write-burst', 'toAuditRow action: ' + again.action);
        assert.strictEqual(again.data.severity, 'low', 'toAuditRow severity');
    });

    await pin('A11 the state stays bounded under 3000 hosts and 3000 subjects', () => {
        const { det, bus, advance } = rig({ warmupMs: 1000 });
        advance(2000);
        for (let i = 0; i < 3000; i++) {
            bus.emit('network:request:start', { url: 'https://h' + i + '.example.net/' });
            bus.emit('storage:saved', { brain: 'brain-' + i });
        }
        const s = det.snapshot();
        assert.ok(s.hosts <= 512, 'learned hosts are unbounded: ' + s.hosts);
        assert.ok(s.counters <= 512, 'counters are unbounded: ' + s.counters);
        assert.ok(s.cooldowns <= 512, 'cooldowns are unbounded: ' + s.cooldowns);
        assert.ok(s.recent <= 200, 'signals are unbounded: ' + s.recent);
        for (const row of det.recent()) {
            assert.ok(JSON.stringify(row).length < 1000, 'a bounded list holds an unbounded row');
        }
    });

    await pin('A12 stop() detaches; a direct feed needs no bus', () => {
        const { det, bus } = rig();
        det.stop();
        bus.emit('sudo:escalation_granted', { taskId: 'after-stop', scope: 'admin' });
        assert.deepStrictEqual(det.recent(), [], 'a stopped detector still graded events');
        const solo = new SignalDetector({ now: () => 7 });
        const row = solo.feed('sudo:escalation_granted', { taskId: 'direct', scope: 'network' });
        assert.ok(row, 'a direct feed raised nothing');
        assert.strictEqual(row.data.subject, 'direct', 'direct feed subject: ' + row.data.subject);
        assert.strictEqual(row.timestamp, 7, 'the injected clock is not used');
    });

    await pin('A13 a bad bus and bad options are typed refusals', () => {
        const det = new SignalDetector({ now: () => 1 });
        assert.throws(() => det.start({ on: 1 }), (e) => e.code === 'INPUT_VALIDATION_FAILED', 'a bad bus was accepted');
        assert.throws(() => new SignalDetector({ windowMs: 0 }), (e) => e.code === 'INPUT_VALIDATION_FAILED', 'windowMs 0 was accepted');
        assert.throws(() => new SignalDetector('nope'), (e) => e.code === 'INPUT_VALIDATION_FAILED', 'a string option was accepted');
    });

    // ── Wiring: the gap this issue stayed open for ──────────────────────

    await pin('A14 the boot seam attaches the detector and the process bus feeds it', () => {
        const wiring = require(path.join(ROOT, 'lib', 'event-wiring'));
        wiring.wire();   // exactly what lib/boot.js calls
        const attached = anomaly.snapshot();
        assert.strictEqual(attached.started, true, 'wire() did not attach the default detector (boot would stay blind)');
        assert.ok(wiring.isWired('anomaly:signal'), 'wire() did not list the anomaly tap');
        const before = attached.fed;
        eventBus.emit('sudo:escalation_granted', { taskId: 'boot-pin', scope: 'admin' });
        assert.ok(anomaly.snapshot().fed > before, 'the process bus did not reach the detector');
        const row = anomaly.recent().filter((r) => r.data.subject === 'boot-pin').slice(-1)[0];
        assert.ok(row, 'the attached detector raised no signal for an elevated grant');
        assert.strictEqual(row.data.code, CODES.GRANT_ESCALATION, 'code: ' + row.data.code);
        assert.strictEqual(row.data.severity, 'high', 'severity: ' + row.data.severity);
    });

    await pin('A15 one signal is one row; a second wire() stacks no handler', () => {
        const start = anomalyRows().length;
        eventBus.emit('sudo:escalation_granted', { taskId: 'wire-one', scope: 'exec' });
        const afterFirst = anomalyRows().length;
        assert.strictEqual(afterFirst, start + 1, 'one signal wrote ' + (afterFirst - start) + ' rows');
        eventBus.emit('sudo:escalation_granted', { taskId: 'wire-one', scope: 'exec' });
        assert.strictEqual(anomalyRows().length, afterFirst, 'a cooldown repeat wrote a second row');
        require(path.join(ROOT, 'lib', 'event-wiring')).wire();   // idempotent
        eventBus.emit('sudo:escalation_granted', { taskId: 'wire-two', scope: 'exec' });
        assert.strictEqual(anomalyRows().length, afterFirst + 1,
            'a second wire() stacked a second handler (one signal wrote two rows)');
    });

    await pin('A16 the durable row is audit-shaped; a normal workload writes none', () => {
        const rows = anomalyRows();
        const row = rows.filter((r) => r.data && r.data.subject === 'wire-one').slice(-1)[0];
        assert.ok(row, 'the exported row is missing');
        assert.strictEqual(row.action, 'anomaly:grant-escalation', 'action: ' + row.action);
        assert.strictEqual(row.data.code, CODES.GRANT_ESCALATION, 'code: ' + row.data.code);
        assert.strictEqual(row.data.severity, 'high', 'severity: ' + row.data.severity);
        assert.strictEqual(row.data.detail.scope, 'exec', 'detail lost the scope: ' + JSON.stringify(row.data.detail));
        // The ledger normalises the stamp to ISO 8601 (`audit.log`), so grade
        // that it is a readable time, not its JSON type.
        assert.ok(!Number.isNaN(Date.parse(String(row.timestamp))), 'timestamp is not readable: ' + row.timestamp);
        // Control: an ordinary write is below every threshold and exports nothing.
        const before = anomalyRows().length;
        eventBus.emit('storage:saved', { brain: 'control', key: 'one' });
        assert.strictEqual(anomalyRows().length, before, 'a normal workload wrote an anomaly row');
    });

    await pin('A17 vant security signals --json reads the durable rows in a fresh process', () => {
        const { spawnSync } = require('child_process');
        const r = spawnSync(process.execPath,
            [path.join(ROOT, 'bin', 'security.js'), 'signals', '--json', '--limit', '50'],
            {
                encoding: 'utf8',
                cwd: ROOT,
                timeout: 30000,
                env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH_BRAIN })
            });
        assert.strictEqual(r.status, 0, 'security signals exited ' + r.status + ': ' + (r.stderr || '').slice(0, 300));
        let answer;
        try { answer = JSON.parse(r.stdout); }
        catch (e) { throw new Error('stdout is not exactly one JSON object: ' + JSON.stringify(r.stdout.slice(0, 300))); }
        assert.strictEqual(answer.schema, 'vant-security-signals/1', 'schema: ' + answer.schema);
        assert.ok(Array.isArray(answer.signals), 'signals is not an array');
        assert.ok(answer.signals.some((s) => s.subject === 'wire-one' && s.action === 'anomaly:grant-escalation'),
            'the signal exported in this run is not readable by a fresh process');
        assert.ok(answer.counts.total >= 1, 'counts.total: ' + answer.counts.total);
    });

    await pin('A18 attach() primes the cooldown from the chain (a restart does not repeat)', () => {
        // A row an earlier process exported. audit.log stamps it with NOW.
        audit.log('anomaly:grant-escalation', {
            code: CODES.GRANT_ESCALATION, severity: 'high', subject: 'prime-pin',
            brain: null, count: 1, windowMs: null, threshold: null, detail: { scope: 'admin' }
        });
        const det = new SignalDetector({ now: () => Date.now() });
        const bus = new Event();
        const exported = [];
        anomaly.attach(det, { bus, export: (row) => exported.push(row) });
        const repeat = det.feed('sudo:escalation_granted', { taskId: 'prime-pin', scope: 'admin' });
        assert.strictEqual(repeat, null, 'the primed cooldown did not suppress a repeat after restart');
        assert.strictEqual(exported.length, 0, 'a suppressed repeat was exported');
        const other = det.feed('sudo:escalation_granted', { taskId: 'prime-other', scope: 'admin' });
        assert.ok(other, 'priming muted an unrelated subject');
        assert.strictEqual(exported.length, 1, 'the unrelated signal was not exported');
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => { console.error('FATAL ' + (e && e.stack || e)); process.exit(1); });
