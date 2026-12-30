#!/usr/bin/env node
/**
 * Vant Events CLI — event-bus observability (pass 179, Wave A1)
 *
 * The shared bus (lib/event.js) emits 266 distinct event names; before
 * this CLI, 8 of them had anywhere to be heard. This tool makes the rest
 * observable without changing any emit contract:
 *
 *   vant events tail [--name <type>] [--module <prefix>] [--max N] [--json]
 *                    [--follow] [--clear]
 *   vant events enable                          # start recording to the session sink
 *   vant events disable                         # stop recording
 *   vant events stats                           # sink status (enabled/file/events/bytes)
 *
 * The sink is per-process-and-session (tmp/vant-events/session-*.jsonl).
 * `enable` turns on recording for THIS process; `tail` reads it back.
 * Follow mode polls the sink file every 300ms until Ctrl-C.
 *
 * Prd: labs/prd-canonicalization.md §2 (Wave A). Sink lives in
 * lib/event.js (sinkEnable/sinkDisable/sinkStats/sinkTail), OFF by
 * default — an observability tool must never change emission behavior.
 */

const args = process.argv.slice(2);
const events = require('../lib/event');

if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(`
Vant Events CLI - observe the shared event bus

Usage:
  vant events tail [--name <type>] [--module <prefix>] [--max N] [--json] [--follow] [--clear]
  vant events                                   Alias for 'events tail' with defaults
  vant events enable                            Start recording events
  vant events disable                           Stop recording
  vant events stats                             Sink status

Notes:
  - Bare 'vant events' runs 'tail' with defaults; put 'tail' before any flags.
  - Recording is per-process: run 'enable' then re-run the emitting workflow
    in-process (MCP/tools), then 'tail' reads the session file.
  - '--follow' polls for new lines until interrupted (Ctrl-C).
  - '--clear' starts a fresh sink and exits; it cannot be combined with tail options.
  - JSONL sink format: {"t":ms,"type":"x:y","data":{...}}
Docs: labs/prd-canonicalization.md section 2
`);
    process.exit(0);
}

function usageError(msg) {
    if (msg) console.error(msg);
    console.error('Usage: vant events tail [--name <type>] [--module <prefix>] [--max N] [--json] [--follow] [--clear]');
    console.error('Run `vant events --help` for usage.');
    process.exit(2);
}

/** enable/disable/stats take no arguments: refuse a flag before doing anything. */
function refuseExtraArgs(usage) {
    const extra = args.slice(1);
    if (extra.length === 0) return;
    const badFlag = extra.find((a) => String(a).startsWith('-'));
    console.error(badFlag !== undefined ? 'Unknown option: ' + badFlag : 'Unexpected argument: ' + extra[0]);
    console.error(usage);
    process.exit(2);
}

const sub = args[0] || 'tail';

// ── enable / disable / stats ─────────────────────────────────────────────
if (sub === 'enable') {
    refuseExtraArgs('Usage: vant events enable');
    const file = events.sinkEnable();
    console.log('Recording events to: ' + file);
    console.log('  (recording stops when this process exits; re-enable per session)');
    process.exit(0);
}
if (sub === 'disable') {
    refuseExtraArgs('Usage: vant events disable');
    const was = events.sinkPath();
    events.sinkDisable();
    console.log(was ? 'Stopped recording (was ' + was + ')' : 'Not recording (sink was off)');
    process.exit(0);
}
if (sub === 'stats') {
    refuseExtraArgs('Usage: vant events stats');
    const s = events.sinkStats();
    if (!s.enabled) { console.log('Sink: OFF (run `vant events enable` to start recording)'); process.exit(0); }
    console.log('Sink: ON');
    console.log('  file:   ' + s.file);
    console.log('  events: ' + s.events);
    console.log('  bytes:  ' + s.bytes + ' (' + (s.bytes / 1024).toFixed(1) + ' KB)');
    process.exit(0);
}

// ── tail ──────────────────────────────────────────────────────────────────
if (sub !== 'tail') {
    console.error('Unknown subcommand: ' + sub + ' (try: tail|enable|disable|stats)');
    process.exit(2);
}

// Parse the WHOLE tail argv before reading or clearing: unknown flags and bad
// values are usage errors (exit 2), never defaults or filter values.
const tailArgs = args[0] === 'tail' ? args.slice(1) : [];
let nameFilter = null;
let modFilter = null;
let max = 50;
let asJson = false;
let follow = false;
let clear = false;
let sawOtherTailOption = false;

for (let i = 0; i < tailArgs.length; i++) {
    const rawArg = String(tailArgs[i]);
    let flag = rawArg;
    let val = null;
    let hasEq = false;
    const eq = rawArg.indexOf('=');
    if (rawArg.startsWith('--') && eq !== -1) {
        flag = rawArg.slice(0, eq);
        val = rawArg.slice(eq + 1);
        hasEq = true;
    }

    if (flag === '--json' || flag === '--follow' || flag === '--clear') {
        if (hasEq) usageError(flag + ' takes no value');
        if (flag === '--json') asJson = true;
        else if (flag === '--follow') follow = true;
        else clear = true;
        if (flag !== '--clear') sawOtherTailOption = true;
        continue;
    }

    if (flag === '--name' || flag === '--module' || flag === '--max') {
        if (!hasEq) {
            if (i + 1 >= tailArgs.length) usageError(flag + ' needs a value');
            const next = String(tailArgs[i + 1]);
            if (flag !== '--max' && next.startsWith('-')) usageError(flag + ' needs a value');
            if (flag === '--max' && next.startsWith('--')) usageError(flag + ' needs a value');
            val = next;
            i++;
        }
        if (flag === '--name' || flag === '--module') {
            if (val === null || val === '' || String(val).startsWith('-')) usageError(flag + ' needs a value');
            if (flag === '--name') nameFilter = String(val);
            else modFilter = String(val);
        } else {
            if (!/^[0-9]+$/.test(String(val)) || Number(val) < 1 || !Number.isSafeInteger(Number(val))) {
                usageError('--max needs a positive whole number (got ' + JSON.stringify(val) + ')');
            }
            max = Number(val);
        }
        sawOtherTailOption = true;
        continue;
    }

    if (rawArg.startsWith('-')) usageError('Unknown option: ' + rawArg);
    usageError('Unexpected argument: ' + rawArg);
}

if (clear && sawOtherTailOption) {
    usageError('--clear runs alone: it starts a fresh sink and exits');
}

if (clear) {
    // Start a fresh session file
    events.sinkDisable();
    events.sinkEnable();
    console.log('Fresh session sink started.');
    process.exit(0);
}

// ── resolve the file we read ─────────────────────────────────────────────
// The live sink when THIS process enabled one; otherwise the newest session
// file from an earlier session, read only (the convenience the QC pass-205
// note below has always promised).
const fs = require('fs');
const path = require('path');
const os = require('os');

const matches = (rec) => {
    if (!rec || typeof rec.type !== 'string') return false;
    if (nameFilter && !rec.type.startsWith(nameFilter) && rec.type !== nameFilter) return false;
    if (modFilter && rec.type.split(':')[0] !== modFilter) return false;
    return true;
};

// One read, one byte count. A follow loop resumes at `bytes`, so a record
// appended while the first screen renders is neither lost nor printed twice.
function readWindow(file) {
    let buf;
    try { buf = fs.readFileSync(file); } catch { return null; }
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    const found = [];
    for (let i = lines.length - 1; i >= 0 && found.length < max; i--) {
        try { const rec = JSON.parse(lines[i]); if (matches(rec)) found.push(rec); } catch { /* a torn write is skipped, never fatal */ }
    }
    return { bytes: buf.length, events: found };
}

const render = (res) => {
    if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }
    if (!res.events.length) { console.log('(no matching events)'); return; }
    for (const e of res.events.reverse()) {
        console.log(new Date(e.t).toISOString().slice(11, 23), e.type.padEnd(28), JSON.stringify(e.data).slice(0, 120));
    }
};

const renderOne = (rec) => {
    // In follow mode --json is JSONL: one object per line, so a reader can
    // consume the stream without re-parsing a growing document.
    if (asJson) { console.log(JSON.stringify(rec)); return; }
    console.log(new Date(rec.t).toISOString().slice(11, 23), String(rec.type).padEnd(28), JSON.stringify(rec.data).slice(0, 120));
};

let targetFile = events.sinkPath();
if (!targetFile) {
    const dir = path.join(os.tmpdir(), 'vant-events');
    let candidates = [];
    try {
        candidates = fs.readdirSync(dir)
            .filter(f => f.startsWith('session-') && f.endsWith('.jsonl'))
            .map(f => {
                const full = path.join(dir, f);
                let m = 0;
                try { m = fs.statSync(full).mtimeMs; } catch { /* vanished between readdir and stat */ }
                return { f: full, m };
            })
            .sort((a, b) => b.m - a.m);
    } catch { /* no session dir yet: normal on a fresh machine */ }
    if (candidates.length) {
        targetFile = candidates[0].f;
        console.error('[note] sink not enabled in this process; reading most recent session file');
        console.error('       (' + targetFile + ') — run `vant events enable` for live capture');
    }
}

if (!targetFile) {
    // (QC pass-205) A tail with nothing to read is a CLEAN empty result,
    // not an error: the sink being OFF is normal operation (the docs tell
    // you how to enable it), and a fresh CI runner has no prior session
    // files. This used to exit 2 — which failed tests/ci.js's bin-smoke on
    // every machine where /tmp/vant-events had never been written — the
    // exact 'works on my laptop' trap the exit-semantics runner resists.
    console.log('(no events yet — the sink is OFF and no prior session file exists)');
    console.error('Start recording in the emitting process first: vant events enable');
    process.exit(0);
}

const first = readWindow(targetFile);
render({ file: targetFile, events: first ? first.events : [] });
if (!follow) process.exit(0);

// ── follow: poll the file from the byte we already read ──────────────────
// (round-21 audit) `--follow` used to be read into a variable and never
// used: the flag printed the same snapshot as a plain tail and exited 0,
// while the header and docs promised "polls the sink file every 300ms
// until Ctrl-C". The offset is the one we just rendered, so nothing is
// lost and nothing is printed twice.
let offset = first ? first.bytes : 0;
const FOLLOW_MS = 300;

const poll = () => {
    let st;
    try { st = fs.statSync(targetFile); } catch { return; }   // rotated away: keep waiting
    if (st.size < offset) offset = 0;                         // the sink's ring bound front-truncated it
    if (st.size === offset) return;
    let chunk;
    try {
        const fd = fs.openSync(targetFile, 'r');
        try {
            const len = st.size - offset;
            const buf = Buffer.allocUnsafe(len);
            const read = fs.readSync(fd, buf, 0, len, offset);
            chunk = buf.slice(0, read).toString('utf8');
        } finally { fs.closeSync(fd); }
    } catch { return; }
    // Only consume COMPLETE lines: an emitter may be mid-append, and a
    // half-line parsed eagerly would be dropped as torn and lost forever.
    const lastNl = chunk.lastIndexOf('\n');
    if (lastNl === -1) return;
    const complete = chunk.slice(0, lastNl + 1);
    offset += Buffer.byteLength(complete, 'utf8');
    for (const line of complete.split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (matches(rec)) renderOne(rec);
    }
};

process.on('SIGINT', () => process.exit(0));   // Ctrl-C is the documented exit
setInterval(poll, FOLLOW_MS);
