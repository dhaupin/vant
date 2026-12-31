#!/usr/bin/env node
/**
 * vant traveler CLI — the auditable pin through a distributed workflow.
 *
 *   vant traveler open   [--from <station>] [--title <t>] [--data <key=val>]...
 *   vant traveler hop    <id|latest> --op <op> --by <station> [--detail <k=v>]... [--file <path>]
 *   vant traveler status <id|latest>                      (ISO 8.5.2 trace)
 *   vant traveler ledger [<id|tr/x|latest>] [--json]       (the lineage view, gaps named)
 *   vant traveler audit  <id|latest>                      (the auditor's copy)
 *   vant traveler finger [--file <path>]                      (one-line: current traveler; --file lands a handed-off packet here)
 *
 * The traveler is the job envelope that rides station-to-station:
 * immutable, append-only ledger, content-addressed (any edit = a new
 * address, proven by rehash). The ISO 9001 clause 8.5.2 spine.
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const sub = args[0] || 'help';

// ---- flag helpers ----
function flag(name, def) {
    const i = args.indexOf('--' + name);
    if (i === -1 || i + 1 >= args.length) return def;
    return args[i + 1];
}
function keyvals(name) {
    const out = {};
    for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === '--' + name) {
            const kv = String(args[i + 1]);
            const m = /^([^=]+)=(.*)$/.exec(kv);
            if (m) out[m[1]] = m[2];
        }
    }
    return out;
}
function readJson(file, label) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        console.error('❌ refused: cannot read ' + label + ' ' + file + ' (' + e.message + ')');
        process.exit(1);
    }
}

let T = null;

// Reads and help must not create the pin-ledger directory. Building the
// ledger path at module load made even `traveler --help` write to the brain.
function currentPath() {
    return path.join(path.dirname(T._ledgerPath()), 'traveler-current.json');
}

function loadCurrent() {
    try { return JSON.parse(fs.readFileSync(currentPath(), 'utf8')); } catch (e) { return null; }
}
function saveCurrent(t) {
    const idx = currentPath();
    fs.mkdirSync(path.dirname(idx), { recursive: true });
    fs.writeFileSync(idx, JSON.stringify(t, null, 2));
    console.log('   (pin: ' + t.id.slice(0, 16) + '…  current-file: ' + path.relative(process.cwd(), idx) + ')');
}

function main() {
    if (sub === 'open') {
        const data = keyvals('data');
        const t = T.mint({
            from: flag('from', process.env.VANT_STATION || 'operator'),
            slots: Object.assign({ title: flag('title', 'untitled job') }, data)
        });
        const p = T.persist(t);
        saveCurrent(t);
        console.log('✅ traveler OPENED');
        console.log('   id: ' + t.id);
        console.log('   ledger: ' + path.relative(process.cwd(), p.ledger));
        return;
    }
    if (sub === 'hop') {
        let t = loadCurrent();
        const file = flag('file', null);
        if (file) {
            const raw = readJson(file, 'packet');
            const v = T.verify(raw);
            if (!v.ok) { console.error('❌ refused at landing: ' + v.error); process.exit(1); }
            t = raw;
        }
        if (!t) { console.error('❌ no current traveler — run `traveler open` first.'); process.exit(1); }
        // (pass 255) VERIFY AT EVERY LANDING (the lib law) — the current
        // file is as untrusted as a passed file: a station receiving a
        // tampered envelope refuses loudly instead of advancing it.
        const legal = T.verify(t);
        if (!legal.ok) {
            console.error('❌ landing refused — the traveler does not verify: ' + legal.error + ' (' + legal.code + ')');
            console.error('   the pin in this file is tampered or corrupt; the ledger keeps the last GOOD address.');
            process.exit(1);
        }
        try {
            const next = T.advance(t, {
                op: flag('op', 'step'),
                by: flag('by', process.env.VANT_STATION || this_station()),
                detail: Object.keys(keyvals('detail')).length ? keyvals('detail') : undefined
            });
            T.persist(next);
            saveCurrent(next);
            console.log('✅ hop recorded — station to station');
            console.log('   new id: ' + next.id + '  (re-addressed by content, seq=' + next.seq + ')');
            console.log('   ledger law intact: append-only, nothing rewritten.');
        } catch (e) {
            console.error('❌ hop refused: ' + e.message + ' (' + (e.code || 'E_LOCAL') + ')');
            process.exit(1);
        }
        return;
    }
    if (sub === 'status') {
        const wanted = args[1] && args[1] !== 'latest' ? args[1] : null;
        const t = wanted ? T.loadById(wanted) : loadCurrent();
        if (!t) { console.error(wanted ? '❌ no retained traveler with that id.' : '❌ no current traveler.'); process.exit(1); }
        const st = T.status(t);
        console.log('id: ' + t.id);
        console.log('in pin-ledger: ' + (st.seen ? 'YES' : 'no (not yet persisted here)'));
        for (const s of st.stations) {
            console.log('  ' + String(s.seq).padStart(3) + '. [' + new Date(s.ts).toISOString() + '] ' + s.op + ' — ' + s.by);
        }
        return;
    }
    if (sub === 'ledger') {
        // THE LINEAGE VIEW: what THIS brain recorded for one job, in seq
        // order, with gaps and unreadable rows reported, never smoothed over.
        // `status` answers for one packet; this is the read a ledger frame
        // needs (and the only surface a never-landed seq is visible on).
        const ref = args[1] && !String(args[1]).startsWith('--') ? args[1] : loadCurrent();
        if (!ref) { console.error('❌ no current traveler — pass a traveler id, or run `traveler open` first.'); process.exit(1); }
        const L = T.lineage(ref);
        if (args.includes('--json')) { console.log(JSON.stringify(L, null, 2)); return; }
        if (L.targetUnverified) {
            console.error('❌ the packet does not verify at its address — refusing to read its lineage from a body we cannot trust.');
            process.exit(1);
        }
        if (L.bodyMissing) {
            console.error('❌ no body for ' + String(ref) + " in this brain's pin ledger — nothing to walk.");
            process.exit(1);
        }
        if (L.empty) {
            console.log('no landings recorded for ' + String(ref) + " in this brain's pin ledger");
            console.log('   ledger: ' + path.relative(process.cwd(), L.ledger));
            return;
        }
        console.log('lineage of ' + L.id.slice(0, 16) + '…  (' + L.rows.length + ' landing(s) in ' + path.relative(process.cwd(), L.ledger) + ')');
        for (const r of L.rows) {
            console.log('  ' + String(r.seq).padStart(3) + '. [' + new Date(r.ts).toISOString() + '] '
                + String(r.op || '?').padEnd(24) + ' by ' + (r.by || '?') + '  ' + r.id.slice(0, 12) + '…');
        }
        for (const s of L.gaps) console.log('  GAP: no landing recorded for seq ' + s + ' (reported, never repaired)');
        if (L.unreadable > 0) console.log('  ' + L.unreadable + ' index row(s) unreadable (body absent or does not verify) — attributed to no lineage, not smoothed over');
        return;
    }
    if (sub === 'audit') {
        // `audit <id|latest>`: the address is the handle a retained record is
        // reachable by (the MCP door already resolves by id) - falling back to
        // the session pointer made a retained traveler unauditable.
        const wanted = args[1] && args[1] !== 'latest' ? args[1] : null;
        const t = wanted ? T.loadById(wanted) : loadCurrent();
        if (!t) { console.error(wanted ? '❌ no retained traveler with that id.' : '❌ no current traveler.'); process.exit(1); }
        console.log(T.auditReport(t));
        return;
    }
    if (sub === 'verify') {
        let t = loadCurrent();
        const file = flag('file', null);
        if (file) t = readJson(file, 'packet');
        if (!t) { console.error('❌ no current traveler (or pass --file).'); process.exit(1); }
        const v = T.verify(t);
        if (v.ok) { console.log('✅ verified: the address derives from the payload (' + t.id.slice(0, 16) + '…, seq=' + t.seq + ')'); }
        else { console.error('❌ TAMPERED or corrupt: ' + v.error); process.exit(1); }
        return;
    }
    if (sub === 'finger') {
        // one-line fingerprint of the current traveler; with --file it is the
        // pod-boundary RECEIVE verb: verify the handed-off packet at the
        // landing, then record it in THIS brain's append-only ledger (a
        // re-finger of an id already here is idempotent, never a rewrite).
        const file = flag('file', null);
        if (file) {
            let raw;
            try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
            catch (e) { console.error('❌ refused at landing: cannot read packet (' + e.message + ')'); process.exit(1); }
            const lv = T.verify(raw);
            if (!lv.ok) { console.error('❌ refused at landing: ' + lv.error + ' (' + lv.code + ')'); process.exit(1); }
            try {
                const seen = T.status(raw).seen;
                if (!seen) T.persist(raw);
                saveCurrent(raw);
                console.log((seen ? '✅ already landed' : '✅ landed') + ': ' + raw.id.slice(0, 16) + '… seq=' + raw.seq
                    + '  (ledger: ' + path.relative(process.cwd(), T._ledgerPath()) + ')');
            } catch (e) {
                console.error('❌ landing refused: ' + e.message + ' (' + (e.code || 'E_LOCAL') + ')');
                process.exit(1);
            }
            return;
        }
        const t = loadCurrent();
        if (!t) { console.log('no current traveler'); return; }
        const v = T.verify(t);
        console.log(t.id.slice(0, 16) + '… seq=' + t.seq + ' ' + (v.ok ? 'verified' : 'TAMPERED'));
        return;
    }
    if (sub === 'attach') {
        // (pass 260) THE PART at the tool boundary: a station attaches its
        // part AND signs off, in one landing. --part <name> [--partdata k=v ...] [--data k=v ...]
        let t = loadCurrent();
        const file = flag('file', null);
        if (file) {
            const raw = readJson(file, 'packet');
            const lv = T.verify(raw);
            if (!lv.ok) { console.error('❌ refused at landing: ' + lv.error); process.exit(1); }
            t = raw;
        }
        if (!t) { console.error('❌ no current traveler (or pass --file).'); process.exit(1); }
        const name = flag('part', null);
        if (!name) { console.error('usage: traveler attach --part <name> [--partdata k=v ...] [--data k=v ...] [--op <op>] [--by <station>] [--file <path>]'); process.exit(2); }
        const body = keyvals('partdata');
        for (const [k, v] of Object.entries(keyvals('data'))) body[k] = v;   // --data doubles as part body (the operator's habit)
        if (!Object.keys(body).length) body.attachedBy = flag('by', process.env.VANT_STATION || this_station());
        try {
            const next = T.advance(t, { op: flag('op', 'attach'), by: flag('by', process.env.VANT_STATION || this_station()), part: { name, ...body } });
            T.persist(next);
            saveCurrent(next);
            console.log('✅ part attached + signed off: ' + name + ' (assembly: ' + Object.keys(next.slots.assembly || {}).join(', ') + ')');
            console.log('   new id: ' + next.id + '  (seq=' + next.seq + ')');
        } catch (e) {
            console.error('❌ attach refused: ' + e.message + ' (' + (e.code || 'E_LOCAL') + ')');
            process.exit(1);
        }
        return;
    }
    if (sub === 'carry') {
        // (pass 261) THE ROUTE at the tool boundary: --template <jsonfile>
        // declares the bill of stations (in order); --stations <jsonfile> or
        // repeated --stage fills it. Super strict order, super flex parts.
        let t = loadCurrent();
        const file = flag('file', null);
        if (file) {
            const raw = readJson(file, 'packet');
            const lv = T.verify(raw);
            if (!lv.ok) { console.error('❌ refused at landing: ' + lv.error); process.exit(1); }
            t = raw;
        }
        if (!t) { console.error('❌ no current traveler (or pass --file).'); process.exit(1); }
        const C = require(path.join(__dirname, '..', 'lib', 'carriers'));
        let stations = [];
        const stationsFile = flag('stations', null);
        if (stationsFile) stations = readJson(stationsFile, 'stations file');
        const templateFile = flag('template', null);
        const template = templateFile ? readJson(templateFile, 'template file') : undefined;
        // --stage by=..,op=..,part=.. (repeated); part may be a bare slot name
        for (let i = 0; i < args.length - 1; i++) {
            if (args[i] === '--stage') {
                const parts = String(args[i + 1]).split(',');
                const st = {};
                for (const kv of parts) {
                    const [k, ...rest] = kv.split('=');
                    const v = rest.join('=');
                    if (k === 'part') st.part = v;
                    else if (k === 'privileged') st.privileged = v === 'true';
                    else st[k] = v;
                }
                stations.push(st);
            }
        }
        if (!stations.length) { console.error('usage: traveler carry [--template <bill.json>] --stage by=<station>,op=<op>[,part=<name>][,privileged=true] ...  (or --stations <route.json>)'); process.exit(2); }
        try {
            const rep = C.carry(t, { stations, template });
            if (rep.letter && rep.letter.id !== t.id) T.persist(rep.letter);
            saveCurrent(rep.letter);
            console.log((rep.ok ? '✅' : '⚠️ ') + ' letter routed: ' + rep.landed + '/' + rep.stations + ' stages' + (template ? ', built=' + rep.built : ''));
            for (const r of rep.route) {
                console.log('   ' + String(r.stage).padStart(2) + '. ' + r.verdict.toUpperCase() + (r.verdict === 'landed' ? ' seq ' + r.seq + ' ' + r.op + ' @ ' + r.by + (r.part ? ' +part:' + r.part : '') : ' (' + r.code + ')'));
            }
            if (rep.refused) console.log('   REFUSED at stage ' + rep.refused.stage + ': ' + rep.refused.code + ' — the letter DROPS there (fail-closed).');
            if (rep.unfilled) console.log('   unfilled slots: ' + rep.unfilled.join(', '));
            if (rep.letter && rep.letter.slots.assembly) console.log('   assembly: ' + Object.keys(rep.letter.slots.assembly).join(', '));
            console.log('   walk: ok=' + rep.walk.ok + ' stations=' + rep.walk.stations + ' gaps=' + rep.walk.gaps.length + ' rewrites=' + rep.walk.rewrites.length);
            if (!rep.ok) process.exit(1);
        } catch (e) {
            console.error('❌ carry refused: ' + e.message + ' (' + (e.code || 'E_LOCAL') + ')');
            process.exit(1);
        }
        return;
    }
    if (sub === 'replay') {
        // (pass 261) THE CONTINUITY WALK at the tool boundary: the auditor's
        // backtrack map over carried landings. --file handoff composes.
        const C = require(path.join(__dirname, '..', 'lib', 'carriers'));
        const arrivals = [];
        for (let i = 0; i < args.length - 1; i++) {
            if (args[i] === '--landing') {
                const [k, v] = String(args[i + 1]).split('=');
                if (k === 'seq') arrivals.push({ seq: parseInt(v, 10) });
            }
            if (args[i] === '--file') {
                arrivals.push(readJson(args[i + 1], 'packet'));
            }
        }
        if (!arrivals.length) {
            const t = loadCurrent();
            if (!t) { console.error('usage: traveler replay [--file <packet.json>]... [--landing seq=N]...  (or walk the current letter alone)'); process.exit(2); }
            arrivals.push(t);
        }
        try {
            const rep = C.replay(arrivals);
            console.log((rep.ok ? '✅' : '⚠️ ') + ' continuity walk: ' + rep.stations + ' stations, walkedTo=' + rep.walkedTo + ', ok=' + rep.ok);
            for (const gp of rep.gaps) console.log('   GAP: missing ' + JSON.stringify(gp.missing) + ' (after seq ' + gp.afterSeq + ', next seen ' + gp.arrivedAt + ')');
            for (const rw of rep.rewrites) console.log('   REWRITE at seq ' + rw.seq + ': canon ' + JSON.stringify(rw.canon) + ' vs arrived ' + JSON.stringify(rw.arrived));
            if (!rep.ok) process.exit(1);
        } catch (e) {
            console.error('❌ replay refused: ' + e.message + ' (' + (e.code || 'E_LOCAL') + ')');
            process.exit(1);
        }
        return;
    }
    console.log('Usage: vant traveler open|hop|attach|carry|replay|status|ledger|audit|verify|finger  (the auditable pin + certified letter, ISO 8.5.2)');
    if (args[0] && !/^(-h|--help|help)$/.test(args[0])) process.exitCode = 2;
}

const TRAVELER_USAGE = 'Usage: vant traveler open|hop|attach|carry|replay|status|ledger|audit|verify|finger  (the auditable pin + certified letter, ISO 8.5.2)';
const TRAVELER_SPECS = {
    open: { values: ['--from', '--title'], kv: ['--data'], bools: [], maxPos: 0 },
    hop: { values: ['--op', '--by', '--file'], kv: ['--detail'], bools: [], maxPos: 1 },
    status: { values: [], kv: [], bools: [], maxPos: 1 },
    ledger: { values: [], kv: [], bools: ['--json'], maxPos: 1 },
    audit: { values: [], kv: [], bools: [], maxPos: 1 },
    verify: { values: ['--file'], kv: [], bools: [], maxPos: 0 },
    finger: { values: ['--file'], kv: [], bools: [], maxPos: 0 },
    attach: { values: ['--file', '--part', '--op', '--by'], kv: ['--partdata', '--data'], bools: [], maxPos: 0 },
    carry: { values: ['--file', '--stations', '--template', '--stage'], kv: [], bools: [], maxPos: 0 },
    replay: { values: ['--file', '--landing'], kv: [], bools: [], maxPos: 0 }
};

function usageError(message) {
    console.error('traveler: ' + message);
    console.error(TRAVELER_USAGE);
    process.exit(2);
}

function validateTravelerArgs(name, argv) {
    const spec = TRAVELER_SPECS[name];
    let pos = 0;
    for (let i = 0; i < argv.length; i++) {
        const tok = String(argv[i]);
        if (tok === '--') {
            for (let j = i + 1; j < argv.length; j++) {
                pos++;
                if (pos > spec.maxPos) usageError('unexpected argument ' + JSON.stringify(String(argv[j])));
            }
            break;
        }
        if (!tok.startsWith('-')) {
            pos++;
            if (pos > spec.maxPos) usageError('unexpected argument ' + JSON.stringify(tok));
            continue;
        }
        if (spec.bools.includes(tok)) continue;
        if (!spec.values.includes(tok) && !spec.kv.includes(tok)) {
            usageError('unknown option ' + JSON.stringify(tok));
        }
        const next = argv[i + 1];
        if (next === undefined || String(next).trim() === '' || String(next).startsWith('-')) {
            usageError('option ' + tok + ' needs a value');
        }
        if (spec.kv.includes(tok) && !/^[^=\s]+=.*$/.test(String(next))) {
            usageError('option ' + tok + ' wants key=value (got ' + JSON.stringify(String(next)) + ')');
        }
        i++;
    }
}

function this_station() {
    try { return require('../lib/brain').getCurrentBrain() || 'unknown-station'; } catch (e) { return 'unknown-station'; }
}

const travelerHelp = sub === 'help' || args.includes('-h') || args.includes('--help');
if (travelerHelp) {
    console.log(TRAVELER_USAGE);
} else if (!TRAVELER_SPECS[sub]) {
    console.log(TRAVELER_USAGE);
    process.exitCode = 2;
} else {
    validateTravelerArgs(sub, args.slice(1));
    T = require(path.join(__dirname, '..', 'lib', 'traveler'));
    main();
}
