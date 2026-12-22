#!/usr/bin/env node
/**
 * Vocabularies that existed twice, and the drift they invite (T1059).
 *
 * Two verdict surfaces answer "may this operation run?" - `lib/rls.js` picks the
 * habitat mode, `lib/system.js` decides whether a word is known - and each kept
 * its own copy of the READ canon. They were identical the day this pin was
 * written, which is exactly the state that hides a drift: the round-9 audit
 * exists because a verdict surface that fails OPEN on an unclassified verb is
 * not a gate, and one verb added to one copy re-opens it on the other surface.
 *
 * The guest door advertised both of its vocabularies a second time, in the
 * `guest_issue` tool schema's `enum` lists. A role or trust level added to
 * `lib/guests.js` would then be refused by the schema that advertises it.
 *
 * Pins: V1-V3 grade the shared canon's decisions on both surfaces (including the
 * two defaults that are DIFFERENT on purpose), V4-V5 grade the derived schema
 * enums, and V6 is the structural guard that keeps a third copy from appearing.
 *
 * WHICH PINS DISCRIMINATE: only V6 does, and that is the honest reading of this
 * round - the two canons were identical the day it was written, so no behaviour
 * changed when they were unified. V1-V5 are CONTROLS: they prove the unification
 * moved no verdict (every read verb still reads, every write verb still writes,
 * an unknown word keeps each surface's own default, every advertised role still
 * issues), and V4b/V4c are shape guards that will fail the day an enum and its
 * vocabulary disagree. A pin that only fails on a future mistake is still worth
 * writing; a pin that CLAIMED to discriminate and did not would not be.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

async function main() {
    const vocab = require('../lib/op-vocab');
    const system = require('../lib/system');
    const rls = require('../lib/rls');
    const guests = require('../lib/guests');
    const mcp = require('../lib/mcp');

    // ------------------------------------------------------------------ V1 ---
    // The canon itself: every read verb classifies read, every write verb write,
    // and a word in neither is unknown (never silently a read).
    const readMisses = vocab.READ_OPS.filter((w) => vocab.classify(w) !== 'read');
    const writeMisses = vocab.WRITE_OPS.filter((w) => vocab.classify(w) !== 'write');
    ok('V1 every canon word classifies on its own side and a typo is unknown',
        readMisses.length === 0 && writeMisses.length === 0
        && vocab.classify('raed') === 'unknown' && vocab.classify('') === 'unknown'
        && vocab.classify(null) === 'unknown',
        JSON.stringify({ readMisses, writeMisses, typo: vocab.classify('raed') }));

    // ------------------------------------------------------------------ V2 ---
    // Both verdict surfaces agree on the KNOWN words: a read verb is read in both,
    // a write verb is write in both. This is the half a drifted copy breaks.
    const systemReads = vocab.READ_OPS.every((w) => {
        const v = system.isOperationAllowed(w);
        return v.allowed === true && v.mode === 'read';
    });
    const systemWrites = vocab.WRITE_OPS.every((w) => {
        const v = system.isOperationAllowed(w);
        return v.allowed === true && v.mode === 'write';
    });
    ok('V2a system.isOperationAllowed classifies the shared canon exactly', systemReads && systemWrites,
        JSON.stringify({ systemReads, systemWrites }));

    // rls answers a habitat verdict, so the mode is what to grade: install a
    // recording habitat and read back the mode rls derived for each word.
    const previous = rls.getHabitat ? rls.getHabitat() : null;
    const seenModes = [];
    rls.init({ can: async (ctx, resource, mode) => { seenModes.push(mode); return true; } });
    const rlsReads = [];
    for (const w of vocab.READ_OPS) rlsReads.push(await rls.isOperationAllowed(w, 'probe-resource', {}));
    const rlsReadModes = seenModes.slice();
    seenModes.length = 0;
    for (const w of vocab.WRITE_OPS) await rls.isOperationAllowed(w, 'probe-resource', {});
    const rlsWriteModes = seenModes.slice();
    ok('V2b rls.isOperationAllowed derives read for every read verb and write for every write verb',
        rlsReads.every((v) => v === true)
        && rlsReadModes.every((m) => m === 'read') && rlsReadModes.length === vocab.READ_OPS.length
        && rlsWriteModes.every((m) => m === 'write') && rlsWriteModes.length === vocab.WRITE_OPS.length,
        JSON.stringify({ reads: rlsReadModes.slice(0, 3), writes: rlsWriteModes.slice(0, 3) }));

    // ------------------------------------------------------------------ V3 ---
    // The two defaults stay DIFFERENT on purpose (round 9): rls maps an unknown
    // word to the stricter WRITE mode, system refuses it. A "fix" that unifies
    // them would either fail open (system blesses a word it never heard of) or
    // make rls refuse every unlisted write verb.
    const systemUnknown = system.isOperationAllowed('frobnicate-op');
    seenModes.length = 0;
    await rls.isOperationAllowed('frobnicate-op', 'probe-resource', {});
    const rlsUnknownMode = seenModes[0];
    ok('V3 an unknown word is refused by system and treated as a WRITE by rls',
        systemUnknown.allowed === false && rlsUnknownMode === 'write',
        JSON.stringify({ systemUnknown, rlsUnknownMode }));
    if (previous && typeof rls.init === 'function') rls.init(previous);

    // ------------------------------------------------------------------ V4 ---
    // The guest tool schema derives its enums from the door's own vocabulary.
    const tools = typeof mcp.listTools === 'function' ? mcp.listTools() : [];
    const row = (Array.isArray(tools) ? tools : Object.values(tools)).find((t) => t && t.name === 'guest_issue');
    const props = row && row.inputSchema && row.inputSchema.properties;
    ok('V4a the guest_issue schema is reachable and declares both vocabularies',
        !!props && Array.isArray(props.role && props.role.enum) && Array.isArray(props.trustLevel && props.trustLevel.enum),
        JSON.stringify(props && { role: props.role, trustLevel: props.trustLevel }));
    if (props) {
        ok('V4b the role enum IS the door\'s ROLES list', JSON.stringify(props.role.enum) === JSON.stringify(guests.ROLES),
            JSON.stringify({ schema: props.role.enum, lib: guests.ROLES }));
        ok('V4c the trustLevel enum IS the door\'s TRUST_LEVELS list',
            JSON.stringify(props.trustLevel.enum) === JSON.stringify(guests.TRUST_LEVELS),
            JSON.stringify({ schema: props.trustLevel.enum, lib: guests.TRUST_LEVELS }));
    }

    // ------------------------------------------------------------------ V5 ---
    // The issuance path agrees with the advertised vocabulary: every advertised
    // role issues AS ITSELF, and an unadvertised one takes the documented
    // fallback to the `human` seat (round 126) rather than minting a role the
    // door has no capability map for.
    const issuedRoles = guests.ROLES.map((role) => {
        const r = guests.issue('vocab-probe-' + role, { role });
        return r && r.guest && r.guest.role;
    });
    const fallback = guests.issue('vocab-probe-admin', { role: 'admin' });
    ok('V5 every advertised role issues as itself and an unadvertised one falls back to human',
        JSON.stringify(issuedRoles) === JSON.stringify(guests.ROLES)
        && !!(fallback && fallback.guest && fallback.guest.role === 'human'),
        JSON.stringify({ issuedRoles, fallbackRole: fallback && fallback.guest && fallback.guest.role }));

    // ------------------------------------------------------------------ V6 ---
    // The structural guard: no lib module may re-declare the READ canon. The
    // shape is the four-word opening of the list; a module that needs the canon
    // requires lib/op-vocab.js.
    const offenders = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            if (!entry.name.endsWith('.js') || entry.name === 'op-vocab.js') continue;
            const src = fs.readFileSync(full, 'utf8');
            // A near-copy of the canon: ten or more of its sixteen read verbs in
            // one list. lib/tmp.js legitimately keeps its own SMALL vocabulary
            // (read/get/list/ls/load/peek) for the space API, so the guard
            // measures the overlap instead of the first four words.
            const quoted = [...src.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
            const overlap = new Set(quoted.filter((w) => vocab.READ_OPS.includes(w)));
            if (overlap.size >= 10) offenders.push(path.relative(ROOT, full) + ' (' + overlap.size + ')');
        }
    };
    walk(path.join(ROOT, 'lib'));
    ok('V6 no lib module re-declares the READ canon (require lib/op-vocab.js instead)',
        offenders.length === 0, offenders.join(', '));

    console.log('\n=== vocabulary drift pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
