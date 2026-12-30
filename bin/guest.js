#!/usr/bin/env node
/**
 * Guests CLI — the per-identity multi-guest auth door (H1 of #185, pass 211).
 *
 * Usage:
 *   vant guest issue --name <name> [--role human|agent|observer] [--tools a,b]
 *                    [--scope org:|dept:|team:|agent:<x>] [--trust high|medium|low|none]
 *                    [--expires <spec>] [--brain <name>]
 *   vant guest list                              Roster (no secrets, ever)
 *   vant guest revoke <id|name>                  Denylist: dead at once, forever
 *   vant guest pair --code <code>                Redeem `vant headless`'s pairing code
 *   vant guest seat --name <name> [--expires 1h]  Mint a short-lived operator seat token
 *
 * Tokens are `vguest_<id>_<secret>` randoms, hashed at rest (SHA-256); the
 * raw secret prints ONCE at issue time. Roles map onto the sandbox
 * capability vocabulary; scopes/trust ride lib/scope.js + lib/trust.js —
 * never a fourth permission system. Spec: docs/security/multi-guest-auth.md
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const guests = require('../lib/guests');
const operatorSeats = require('../lib/operator-seat');

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(`
Guests — per-identity multi-guest auth for the MCP door (#185 H1).

Usage:
  vant guest issue --name <name> [--role human|agent|observer]
      [--scope org:|dept:|team:|agent:<x>] [--trust high|medium|low|none]
      [--expires 7d] [--tools a,b] [--brain <name>]
      --tools narrows the role's tools; it can never widen them.
  vant guest list                       Roster (raw tokens never shown)
  vant guest revoke <id|name>           Revoke (denylist: dead now + forever)
  vant guest pair --code <code>         Redeem the headless pairing code
  vant guest seat --name <name> [--expires 1h] [--brain <name>]
      Mint a short-lived operator seat token (vopcap_..., default 1h, max 24h).
      NOT a guest identity: it allows only the admin dashboard tools and the
      narrow relay/work/traveler tools; every other door tool is refused.

Roles ride the sandbox capability vocabulary (observer: read-only;
human: +write +spawn — the operator dashboard; agent: +exec). Trust levels
RESTRICT only: none -> read-only, low -> no exec/spawn. Guest tokens cannot
manage guests (guest_issue/list/revoke are admin-only).
`);
    process.exit(0);
}

function failUsage(msg) {
    console.error('vant guest: ' + msg);
    console.error('Usage: vant guest <issue|list|revoke|pair|seat> — run `vant guest --help` for the full surface.');
    process.exit(2);
}

function parseOptions(valueFlags) {
    const out = { options: {}, positionals: [] };
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (valueFlags.has(a)) {
            const v = args[i + 1];
            if (v === undefined || v.startsWith('-')) failUsage(a + ' needs a value');
            if (Object.prototype.hasOwnProperty.call(out.options, a)) failUsage(a + ' given more than once');
            out.options[a] = v;
            i++;
        } else if (a.startsWith('-')) {
            failUsage('unknown option ' + a);
        } else {
            out.positionals.push(a);
        }
    }
    return out;
}

if (subcmd === 'seat' || subcmd === 'operator-seat') {
    const parsed = parseOptions(new Set(['--name', '--expires', '--brain']));
    if (parsed.positionals.length) failUsage('unexpected argument ' + parsed.positionals[0]);
    const name = parsed.options['--name'];
    if (!name) {
        console.error('Usage: vant guest seat --name <name> [--expires 1h] [--brain <name>]');
        process.exit(2);
    }
    try {
        const issued = operatorSeats.issue(name, {
            expires: parsed.options['--expires'],
            brain: parsed.options['--brain']
        });
        console.log('🪑 Operator seat issued: ' + issued.seat.id + ' (' + issued.seat.name + ', expires ' + new Date(issued.seat.expiresAt).toISOString() + ')');
        console.log('   TOKEN (shown ONCE — the ledger stores only its SHA-256 hash):');
        console.log('   ' + issued.token);
        console.log('   Use it as a Bearer token for the dashboard admin seat; it is not a guest and cannot manage anything outside the fixed tool allowlist.');
        process.exit(0);
    } catch (e) {
        console.error('❌ ' + e.message);
        process.exit(1);
    }
}

if (subcmd === 'issue' || subcmd === 'i') {
    const parsed = parseOptions(new Set(['--name', '--role', '--scope', '--trust', '--expires', '--tools', '--brain']));
    if (parsed.positionals.length) failUsage('unexpected argument ' + parsed.positionals[0]);
    const name = parsed.options['--name'];
    if (!name) {
        console.error('Usage: vant guest issue --name <name> [--role human|agent|observer] [--scope <ref>] [--trust <level>] [--expires <spec>] [--tools a,b]');
        process.exit(2);
    }
    try {
        // (#600) --tools narrows what the role already permits: a guest that
        // may post messages and nothing else. Omitted = the classifier's
        // verdict (no narrowing), which is the pre-#600 behaviour.
        const toolsFlag = parsed.options['--tools'];
        const issued = guests.issue(name, {
            tools: toolsFlag === undefined ? undefined : String(toolsFlag).split(',').map(t => t.trim()).filter(Boolean),
            role: parsed.options['--role'],
            scopeOwner: parsed.options['--scope'],
            trustLevel: parsed.options['--trust'],
            expires: parsed.options['--expires'],
            brain: parsed.options['--brain']
        });
        console.log('🎟️  Guest issued: ' + issued.guest.id + ' (' + issued.guest.name + ', ' + issued.guest.role + ', trust ' + issued.guest.trustLevel
            + (issued.guest.tools ? ', tools ' + issued.guest.tools.join(',') : '') + ')');
        console.log('   TOKEN (shown ONCE — the roster stores only its SHA-256 hash):');
        console.log('   ' + issued.token);
        console.log('   hand it to the client as a Bearer header: Authorization: Bearer ' + issued.token.slice(0, 12) + '...');
        process.exit(0);
    } catch (e) {
        console.error('❌ ' + e.message);
        process.exit(1);
    }
}

if (subcmd === 'list' || subcmd === 'ls') {
    const parsed = parseOptions(new Set(['--brain']));
    if (parsed.positionals.length) failUsage('unexpected argument ' + parsed.positionals[0]);
    const roster = guests.list({ brain: parsed.options['--brain'] });
    if (roster.length === 0) {
        console.log('No guests on record (issue one with `vant guest issue --name ...`).');
        process.exit(0);
    }
    console.log('Guests (' + roster.length + '):\n');
    for (const g of roster) {
        const state = g.revokedAt ? 'REVOKED' : (g.expiresAt && Date.now() > g.expiresAt ? 'EXPIRED' : 'active');
        console.log('  ' + g.id + '  ' + g.name + '  role=' + g.role + '  trust=' + g.trustLevel
            + (g.scopeOwner ? '  scope=' + g.scopeOwner : '')
            + (g.tools ? '  tools=' + g.tools.join(',') : '')
            + '  [' + state + ']'
            + (g.lastSeenAt ? '  last-seen ' + new Date(g.lastSeenAt).toISOString() : '  never-used'));
    }
    process.exit(0);
}

if (subcmd === 'revoke' || subcmd === 'rm') {
    const parsed = parseOptions(new Set(['--brain']));
    if (parsed.positionals.length !== 1) {
        console.error('Usage: vant guest revoke <id|name>');
        process.exit(2);
    }
    const id = parsed.positionals[0];
    const ok = guests.revoke(id, { brain: parsed.options['--brain'] });
    if (ok) console.log('🔒 Revoked: ' + id + ' — any hold of that token is locked out at once (denylist-backed).');
    else { console.error('❌ No such active guest: ' + id); process.exit(1); }
    process.exit(0);
}

if (subcmd === 'pair') {
    const parsed = parseOptions(new Set(['--code', '--brain']));
    if (parsed.positionals.length) failUsage('unexpected argument ' + parsed.positionals[0]);
    const code = parsed.options['--code'];
    if (!code) {
        console.error('Usage: vant guest pair --code <code from `vant headless` boot>');
        process.exit(2);
    }
    const out = guests.pair(code, { brain: parsed.options['--brain'] });
    if (out.ok) {
        console.log('🤝 Pairing redeemed → operator guest ' + out.guest.id + ' (' + out.guest.role + ', expires ' + new Date(out.guest.expiresAt).toISOString() + ')');
        console.log('   TOKEN (shown ONCE):');
        console.log('   ' + out.token);
        process.exit(0);
    }
    console.error('❌ ' + out.reason);
    process.exit(1);
}

console.error('Usage: vant guest <issue|list|revoke|pair|seat> — run `vant guest --help` for the full surface.');
process.exit(2);
