#!/usr/bin/env node
/**
 * Vant Keys CLI — the per-agent vote-signing identity (lib/agent-keys).
 *
 * Peers pin a principal's public key the first time they see it (genesis
 * hello/ack or a ring intro) and then refuse any ballot that does not verify
 * against that pin. `rotate` re-keys the LOCAL principal and records the hop
 * signed by the OLD key, so a peer that pinned the old key follows the chain
 * forward on the next ceremony instead of being stuck with a dead pin.
 *
 * Usage:
 *   vant keys list                 Local principals + enrolled peers + chain lengths
 *   vant keys show <principal>     Public key, pinned key and rotation chain
 *   vant keys rotate <principal>   Rotate the local keypair (signed chain record)
 */

const agentKeys = require('../lib/agent-keys');

const rawArgs = process.argv.slice(2);
const args = rawArgs.filter((a) => a !== '-h' && a !== '--help');
const subcmd = args[0] || 'list';

function usage() {
    console.log(`
Vant Keys CLI - vote-signing identity (lib/agent-keys)

Usage:
  vant keys list                 Local principals + enrolled peers + chain lengths
  vant keys show <principal>     Public key, pinned key and rotation chain
  vant keys rotate <principal>   Rotate the local keypair (signed chain record)

Rotation is signed by the key it replaces; a peer that pinned the old key
follows the chain on the next genesis ceremony (hello/ack/intro).
`);
}

if (rawArgs.includes('-h') || rawArgs.includes('--help') || subcmd === 'help') {
    usage();
    process.exit(0);
}

const unknownFlag = rawArgs.find((a) => typeof a === 'string' && a.startsWith('-') && a !== '-');
if (unknownFlag) {
    console.error('Unknown option: ' + unknownFlag);
    usage();
    process.exit(2);
}
function argumentRefusal(message) {
    console.error(message);
    usage();
    process.exit(2);
}

function fp(pem) {
    if (typeof pem !== 'string') return 'none';
    return require('crypto').createHash('sha256').update(pem).digest('hex').slice(0, 12);
}

switch (subcmd) {
    case 'list': {
        if (args.length > 1) argumentRefusal('vant keys list takes no arguments');
        const state = agentKeys.list();
        const principals = new Set([...Object.keys(state.keys), ...Object.keys(state.enrolled)]);
        if (principals.size === 0) {
            console.log('No keys yet — one is generated on first sign/genesis ceremony.');
            break;
        }
        for (const p of [...principals].sort()) {
            const own = state.keys[p] ? fp(state.keys[p].publicKey) : '-';
            const pin = state.enrolled[p] ? fp(state.enrolled[p]) : '-';
            const chain = (state.rotations && state.rotations[p]) || 0;
            console.log(`  ${p.padEnd(24)} local:${own.padEnd(13)} pinned:${pin.padEnd(13)} rotations:${chain}`);
        }
        break;
    }
    case 'show': {
        if (args.length > 2) argumentRefusal('vant keys show takes one principal');
        const p = args[1];
        if (!p) { usage(); process.exit(2); }
        const own = agentKeys.getKeyPair(p);
        const pin = agentKeys.enrolledKey(p);
        const chain = agentKeys.chainFor(p);
        console.log(JSON.stringify({
            principal: p,
            local: own ? { publicKey: own.publicKey, fingerprint: fp(own.publicKey) } : null,
            pinned: pin ? { publicKey: pin, fingerprint: fp(pin) } : null,
            rotations: chain.map((r) => ({ old: fp(r.old), new: fp(r.new), ts: r.ts }))
        }, null, 2));
        break;
    }
    case 'rotate': {
        if (args.length > 2) argumentRefusal('vant keys rotate takes one principal');
        const p = args[1];
        if (!p) { usage(); process.exit(2); }
        const before = agentKeys.getKeyPair(p);
        if (!before) {
            console.error(`No LOCAL keypair for '${p}' — nothing to rotate (a peer's key is theirs to rotate).`);
            process.exit(1);
        }
        const rec = agentKeys.rotate(p);
        if (!rec) { console.error('rotation failed'); process.exit(1); }
        console.log(`✓ rotated ${p}`);
        console.log(`  old: ${fp(rec.old)}`);
        console.log(`  new: ${fp(rec.new)}`);
        console.log('  chain length: ' + agentKeys.chainFor(p).length);
        console.log('  peers follow the chain on the next genesis hello/ack (or ring intro).');
        break;
    }
    default:
        usage();
        process.exit(2);
}
