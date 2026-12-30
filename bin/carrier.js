#!/usr/bin/env node
/**
 * Vant Carrier CLI — the ops surface for the carrier lanes (the plate
 * authoring + encode/decode that previously only existed through the MCP
 * door). Every verb calls the lib; the CLI owns NO laws of its own.
 *
 * Usage:
 *   vant carrier list                        # the full carrier roster (built-ins + plates)
 *   vant carrier plates                      # the persisted plates (this brain)
 *   vant carrier gate <id> <carries> [--prefix S] [--suffix S] [--note N]
 *                                            # define a plate lane (frame data only — the walls are the lib's)
 *   echo '<packet json>' | vant carrier encode <lane> [--out <path>]
 *                                            # write the lane's artifact to <path> (stdout stays the JSON envelope)
 *   echo '<frame>' | vant carrier decode <lane> [--pass P]   # svg lanes take --pass
 *
 * The define verb's law (owner rulings, passes 262-265): a plate is PURE
 * DATA — frame prefix/suffix around the lib's own packet wall; a definer
 * never writes crypto, and reserved ids can never shadow the roster (the
 * lib refuses typed). encode/decode read the packet/frame on stdin as
 * JSON so the CLI never guesses a packet shape.
 */

'use strict';

// (house pass-270 CLI contract) bin/carrier has STRUCTURED verbs — their
// stdout is a JSON artifact a script consumes. The lib audit logger writes
// its [INFO] lines to process.stdout by default; on THIS CLI those lines
// are stderr (logs are logs — stdout stays the artifact). The reroute MUST
// precede the carriers require: plate hydration logs at module load.
try { require('../lib/audit').setOutput(process.stderr); } catch (e) { /* logger absent: nothing to reroute */ }

// (round 71) A lib that cannot LOAD is not a lib that is absent. The plain
// top-level require let the failure escape as an uncaught stack; every other
// bin names its refusal and exits (bin/connector.js's pattern). config.js is
// the first reader of the sandbox, so an unloadable sandbox surfaces HERE -
// before any verb runs, and before the write gate can be asked at all.
let carriers;
try {
    carriers = require('../lib/carriers');
} catch (e) {
    console.error('[carrier] refused (' + ((e && e.code) || 'E_CARRIER_LOAD') + '): the carrier lib could not load: ' + ((e && e.message) || e));
    process.exit(1);
}

// (round 71) THE WRITE GATE, ASKED ONCE. The plate and `--out` writes used to
// wrap the check in `try { ... } catch (e) { /* allow */ }` AND hand the gate a
// sandbox of their own. Both halves were holes:
//   - gate.checkCapability skips its own "present but broken" refusal when an
//     override is passed in (`if (!options.sandbox && _sandboxLoadError)`), so
//     the CLI could vouch for a sandbox the gate would not;
//   - the catch ate EVERY failure - an unloadable sandbox (SyntaxError /
//     MODULE_NOT_FOUND), a gate that threw - and the row was written anyway.
// A broken sandbox is not an absent one (round 58's law): a module that cannot
// load is corruption, and corruption must not read as permission. The gate
// keeps the documented first-run posture (an untouched stub allows with ONE
// advisory); everything else refuses here, typed, before the lib is called.
function _checkWrite(operation) {
    let verdict;
    try {
        verdict = require('../lib/gate').checkCapability('canWrite', { scope: 'carrier-cli', operation });
    } catch (e) {
        // The gate itself is unusable. Fail CLOSED: the write is not authorised
        // by anything we could ask, and that is a refusal, not a pass.
        console.error('[carrier] refused (' + ((e && e.code) || 'GATE_UNAVAILABLE') + '): the capability gate could not answer: ' + ((e && e.message) || e));
        process.exit(1);
    }
    // Strict allow: only an explicit `allowed: true` passes. A verdict the CLI
    // cannot read is a refusal, never an accidental pass.
    if (verdict && verdict.allowed === true) return;
    const code = (verdict && verdict.code) || 'CAPABILITY_NOT_ALLOWED';
    const why = (verdict && (verdict.error || verdict.reason)) || 'canWrite is denied by the configured sandbox';
    console.error('[carrier] refused (' + code + '): ' + why + ' - ' + operation + ' writes the brain store');
    process.exit(1);
}

const args = process.argv.slice(2);
const sub = args[0];

if (sub === '-h' || sub === '--help' || sub === 'help' || !sub || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Carrier CLI — the lane surface (roster, plates, encode/decode)

Usage:
  vant carrier list            The carrier roster (built-ins + this brain's plates)
  vant carrier plates          Persisted plates only (brain store state/carrier-plates.json)
  vant carrier plate <id> <full-object|id-pointer> [--prefix S] [--suffix S] [--note N]
  vant carrier encode <lane>   Packet JSON on STDIN -> the lane's frame artifact
  vant carrier decode <lane>   Frame on STDIN -> the packet JSON back (--pass for svg)

Examples:
  vant carrier list
  vant carrier plate plc-press full-object --prefix "+PRESS " --suffix " END"
  echo '{"id":"abc","tr":"tr/1",...}' | vant carrier encode json
`);
    // (usability pass) A bare `vant carrier` printed usage and exited 1 -
    // a runtime-failure code for what is a missing required verb, so
    // `vant carrier && next` never ran and a script could not tell the two
    // apart. `-h/--help` is a request (0); no verb at all is a usage error
    // (2), the same code every other bin's missing-argument refusal uses.
    process.exit(sub ? 0 : 2);
}

// (round 71, the read side) A plate store that cannot be READ is damaged, not
// empty: since round 70b `plateList()` refuses it typed (E_CARRIER_PLATE_STORE)
// instead of answering "no plates", and both read verbs below used to let that
// refusal escape as a raw stack. The CLI names it like every write refusal.
// An ABSENT store still answers an empty roster - that is a first run, not
// damage, and the lib owns that distinction.
function _readRefused(e, operation) {
    console.error('[carrier] refused (' + ((e && e.code) || 'E_CARRIER_PLATE_STORE') + '): ' +
        ((e && e.message) || e) + ' - ' + operation + ' could not read the plate store');
    process.exit(1);
}

if (sub === 'list') {
    if (args.length > 1) {
        const bad = args.slice(1).find((a) => String(a).startsWith('-'));
        console.error(bad ? 'Unknown option: ' + bad : 'Unexpected argument: ' + args[1]);
        console.error('usage: vant carrier list');
        process.exit(2);
    }
    // `list()` is the roster the registry holds: hydration runs at module load
    // and a damaged store must not fail the PROCESS, so it degrades to the
    // built-ins (named on the bus + trail by _hydratePlates). The CLI's own
    // promise is 'built-ins + plates', so a store it cannot read makes the
    // answer incomplete: ask the STRICT reader first, then build the roster.
    try {
        carriers.plateList();
    } catch (e) {
        _readRefused(e, 'carrier list');
    }
    const roster = carriers.list();
    console.log(`Carrier roster (${Array.isArray(roster) ? roster.length : 0}):`);
    for (const c of (Array.isArray(roster) ? roster : [])) {
        console.log(`  ${c.id}   ${c.generation || ''}${c.plate ? '  [plate]' : ''}${c.available ? '' : '  (unavailable)'}`);
    }
    process.exit(0);
}

if (sub === 'plates') {
    if (args.length > 1) {
        const bad = args.slice(1).find((a) => String(a).startsWith('-'));
        console.error(bad ? 'Unknown option: ' + bad : 'Unexpected argument: ' + args[1]);
        console.error('usage: vant carrier plates');
        process.exit(2);
    }
    let plates;
    try {
        plates = carriers.plateList();
    } catch (e) {
        _readRefused(e, 'carrier plates');
    }
    if (!plates.length) { console.log('No plates defined in this brain yet (vant carrier plate <id> ...).'); process.exit(0); }
    console.log(`Persisted plates (${plates.length}):`);
    for (const p of plates) {
        console.log(`  ${p.id}   carries=${p.carries}   frame=${JSON.stringify(p.frame.prefix || '')}…${JSON.stringify(p.frame.suffix || '')}   (brain ${p.definedBy || '?'})`);
    }
    process.exit(0);
}

if (sub === 'plate') {
    const usage = 'usage: vant carrier plate <id> <full-object|id-pointer> [--prefix P] [--suffix S] [--note N]';
    const positionals = [];
    const opts = {};
    const valueFlags = new Set(['--prefix', '--suffix', '--note']);
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (valueFlags.has(a)) {
            const v = args[++i];
            if (v === undefined || String(v).startsWith('-')) {
                console.error('Option ' + a + ' needs a value');
                console.error(usage);
                process.exit(2);
            }
            opts[a.slice(2)] = v;
        } else if (String(a).startsWith('-')) {
            console.error('Unknown option: ' + a);
            console.error(usage);
            process.exit(2);
        } else {
            positionals.push(a);
        }
    }
    const id = positionals[0];
    const carries = positionals[1];
    if (positionals.length !== 2 || !id || !carries) {
        if (positionals.length > 2) console.error('Unexpected argument: ' + positionals[2]);
        console.error(usage);
        process.exit(2);
    }
    // (house law) a CLI write routes the same capability check as every lib
    // write: the untouched default sandbox stub allows (gate.js posture);
    // an explicitly locked-down host refuses here, not midway.
    _checkWrite('carrier plate define');
    try {
        const persisted = carriers.plateDefine({
            id,
            carries,
            frame: { prefix: opts.prefix || '', suffix: opts.suffix || '' },
            note: opts.note
        });
        console.log(`✅ plate defined: ${persisted.id} (carries=${persisted.carries}) — the row is in the brain store and the lane is live in this process.`);
    } catch (e) {
        console.error('❌ plate refused: ' + e.message + ' (' + (e.code || 'E_CARRIER') + ')');
        process.exit(1);
    }
    process.exit(0);
}

if (sub === 'encode' || sub === 'decode') {
    const usage = sub === 'encode'
        ? 'usage: vant carrier encode <lane> --out <path>   (packet/frame on STDIN as JSON)'
        : 'usage: vant carrier decode <lane>   (frame on STDIN as JSON)';
    const positionals = [];
    let outPath = null;
    let pass = undefined;
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--out' || a === '--pass') {
            const v = args[++i];
            if (v === undefined || String(v).startsWith('-')) {
                console.error('Option ' + a + ' needs a value');
                console.error(usage);
                process.exit(2);
            }
            if (a === '--out') outPath = v;
            else pass = v;
        } else if (String(a).startsWith('-')) {
            console.error('Unknown option: ' + a);
            console.error(usage);
            process.exit(2);
        } else {
            positionals.push(a);
        }
    }
    const lane = positionals[0];
    if (positionals.length !== 1 || !lane) {
        if (positionals.length > 1) console.error('Unexpected argument: ' + positionals[1]);
        console.error(usage);
        process.exit(2);
    }
    if (sub === 'decode' && outPath !== null) {
        console.error('vant carrier decode: --out writes an ENCODE artifact (there is no frame to save on decode).');
        process.exit(1);
    }
    const extra = pass !== undefined ? [pass] : [];
    let stdin = '';
    try { stdin = require('fs').readFileSync(0, 'utf8'); } catch (e) { /* empty */ }
    if (!stdin.trim()) { console.error('vant carrier ' + sub + ': nothing on STDIN (the packet/frame arrives as stdin JSON).'); process.exit(2); }
    let input = (() => { try { return JSON.parse(stdin); } catch (e) { return stdin.trim(); } })();
    // the encode output wraps { carrier, frame, ... }: unwrap the frame for
    // the decode lane (the lib gate wants the artifact TEXT — the frame law,
    // line for line; a bare string frame on stdin rides as-is)
    if (sub === 'decode' && input && typeof input === 'object' && typeof input.frame === 'string') input = input.frame;
    if (sub === 'encode' && typeof input === 'object' && input.frame && !input.tr) input = input.frame;
    try {
        const out = (sub === 'encode')
            ? carriers.encode(input, lane)
            : carriers.decode(lane, input, ...extra);
        if (outPath !== null) {
            // (house law) a CLI write routes the same capability check as `plate`.
            _checkWrite('carrier encode --out');
            // The artifact key follows the lane (stone/svg/nsc9/text are the
            // rendered forms; json carries the packet object; frame is the
            // generic name a plate lane may use).
            const payload = ['frame', 'stone', 'svg', 'nsc9', 'text'].map(k => out[k]).find(v => typeof v === 'string')
                ?? (out.json !== undefined ? JSON.stringify(out.json, null, 2) : JSON.stringify(out, null, 2));
            require('fs').writeFileSync(outPath, payload);
            console.error(`✅ artifact written: ${outPath} (${Buffer.byteLength(payload)} B)`);
        }
        console.log(JSON.stringify(out, null, 2));
    } catch (e) {
        console.error('❌ refused: ' + e.message + ' (' + (e.code || 'E_CARRIER') + ')');
        process.exit(1);
    }
    process.exit(0);
}

console.error('Usage: vant carrier list|plates|plate|encode|decode  (rose: every verb rides the lib; the CLI owns no laws)');
process.exit(2);
