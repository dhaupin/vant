#!/usr/bin/env node
/**
 * Vant Msg CLI
 * Messaging system
 * 
 * Usage:
 *   vant msg send <to> <message>  # Send message
 *   vant msg list                  # List messages
 *   vant msg read <id>            # Read message
 *   vant msg channels             # List channels
 *   vant msg join <channel>       # Join channel
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Msg CLI - Messaging system

Usage:
  vant msg send <to> <message>    Send message to user/channel
  vant msg list                  List recent messages (alias: inbox)
  vant msg read <id>             Read message by ID (aliases: show, view)
  vant msg channels              List available channels
  vant msg join <channel>        Join a channel
  vant msg leave <channel>       Refused: no channel leave operation exists
  vant msg unread                Show unread count
`);
    process.exit(0);
}

// Validate the whole argv BEFORE loading lib/term or lib/msg (which can
// hydrate storage and touch the WAL).
const MSG_USAGE = 'Usage: vant msg <send <to> <message>|list|read <id>|channels|join <channel>|unread>';
const MSG_HINT = 'Run `vant msg --help` for usage.';
const MSG_CMDS = new Set(['send', 'post', 'write', 'list', 'ls', 'inbox', 'read', 'show', 'view', 'channels', 'chans', 'join', 'subscribe', 'leave', 'unsubscribe', 'unread', 'count']);
if (!MSG_CMDS.has(subcmd)) {
    console.error((String(subcmd).startsWith('-') ? 'Unknown option: ' : 'Unknown subcommand: ') + subcmd);
    console.error(MSG_USAGE);
    console.error(MSG_HINT);
    process.exit(2);
}
const _msgBadFlag = args.find((a) => typeof a === 'string' && a.startsWith('-'));
if (_msgBadFlag) {
    console.error('Unknown option: ' + _msgBadFlag);
    console.error(MSG_USAGE);
    console.error(MSG_HINT);
    process.exit(2);
}
const _msgPos = _pos(args);
if (['list', 'ls', 'inbox', 'channels', 'chans', 'unread', 'count'].includes(subcmd) && _msgPos.length > 1) {
    console.error('Unexpected argument: ' + _msgPos[1]);
    console.error('Usage: vant msg ' + subcmd + ' [--help]');
    console.error(MSG_HINT);
    process.exit(2);
}
if (['send', 'post', 'write'].includes(subcmd) && _msgPos.length < 3) {
    console.error('Missing recipient or message.');
    console.error('Usage: vant msg send <to> <message>');
    console.error(MSG_HINT);
    process.exit(2);
}
if (['read', 'show', 'view', 'join', 'subscribe', 'leave', 'unsubscribe'].includes(subcmd) && _msgPos.length !== 2) {
    console.error('Missing or unexpected argument.');
    console.error('Usage: vant msg ' + _msgPos[0] + ' <' + (['read', 'show', 'view'].includes(subcmd) ? 'id' : 'channel') + '>');
    console.error(MSG_HINT);
    process.exit(2);
}

async function run() {
    try {
        // A token that starts with `-` is a flag, never a value (T1050).
        // None of `msg`'s verbs define a flag, so reject one before loading
        // or writing anything instead of silently dropping it.
        const badFlag = args.slice(1).find((a) => typeof a === 'string' && a.startsWith('-'));
        if (badFlag) {
            console.error('Unknown option: ' + badFlag);
            console.error('Usage: vant msg <command>');
            process.exit(2);
        }
        // (Issue #170 QC, round 63) This CLI used to WRITE canWrite into the
        // sandbox at start-up, which overrode an explicitly locked-down host
        // and flipped the process into enforcement mode for every capability
        // it did not name. Only the send path needs a write verdict, and it
        // now asks lib/gate.js at that point; the read verbs need no grant.
        // (#604) message bodies and authors are written by agents and peers.
        const term = require('../lib/term');
        const msg = require('../lib/msg');
        
        if (subcmd === 'send' || subcmd === 'post' || subcmd === 'write') {
            const to = _pos(args)[1];
            const message = _pos(args).slice(2).join(' ');
            if (!to || !message) {
                console.error('Usage: vant msg send <to> <message>');
                process.exit(2);
            }
            try {
                require('../lib/gate').requireCapability('canWrite', { scope: 'msg-cli', operation: 'msg send' });
            } catch (e) {
                console.error('[msg] refused (' + ((e && e.code) || 'CAPABILITY_NOT_ALLOWED') + '): ' + ((e && e.message) || e));
                process.exit(1);
            }
            // (Issue #170 QC) The old verb was a print-and-exit no-op — the
            // message never landed anywhere (msg list stayed empty). Wire it
            // to the REAL conversation surface: auto-create the conversation
            // keyed by the recipient, then post. Only print on a real
            // envelope; nonzero on refusal (pass-131 CLI contract).
            const conv = typeof msg.create === 'function' ? msg.create({ id: 'to:' + to }) : null;
            const convId = (conv && conv.id) || 'to:' + to;
            const r = msg.post(convId, message, { author: 'cli' });
            if (r && r.error) {
                console.error('Send refused: ' + r.error);
                process.exit(1);
            }
            console.log('Sent to ' + to + ' (' + convId + '): message ' + (r && r.id ? r.id : 'ok'));
        } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'inbox') {
            if (_pos(args).length !== 1) {
                console.error('Usage: vant msg list');
                process.exit(2);
            }
            const conversations = msg.list();
            console.log('Messages:', conversations.reduce((n, c) => n + c.messageCount, 0));
            // (Issue #170 QC) Show the RECENT tail — slice(0,10) on the
            // insertion-ordered array hid everything except the oldest ten
            // (526 convs = ten stale forum threads, zero live ones).
            conversations
                .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))
                .slice(0, 10)
                .forEach(c => {
                console.log('  ' + c.id + '  ' + c.messageCount + ' message(s), last activity ' + (c.lastActivity ? new Date(c.lastActivity).toISOString() : '?'));
            });
        } else if (subcmd === 'read' || subcmd === 'show' || subcmd === 'view') {
            const pos = _pos(args);
            const id = pos[1];
            if (!id || pos.length !== 2) {
                console.error('Usage: vant msg read <id>');
                process.exit(2);
            }
            // (Issue #170 QC) No msg.get exists — search every conversation's
            // messages() for the id (also covers the reply tree).
            const conversations = msg.list();
            for (const c of conversations) {
                const found = (msg.messages(c.id, { limit: 200 }) || []).find(m => m.id === id);
                if (found) {
                    console.log('[' + found.id + '] from ' + term.output(found.author) + ' at ' + new Date(found.timestamp).toISOString());
                    console.log('  conv: ' + c.id);
                    console.log(term.output(found.content));
                    return;
                }
            }
            console.error('✗ No message with id: ' + id + ' (searched ' + conversations.length + ' conversation(s))');
            process.exit(1);
        } else if (subcmd === 'channels' || subcmd === 'chans') {
            if (_pos(args).length !== 1) {
                console.error('Usage: vant msg channels');
                process.exit(2);
            }
            // (Issue #170 QC) The old code dereferenced a null info() — the
            // module returns null when no platform is booted. Read the REAL
            // channel surface (IPC-style send() stores into _channels).
            const n = msg.stats ? (msg.stats().channels || 0) : 0;
            console.log('Channels:', n);
        } else if (subcmd === 'join' || subcmd === 'subscribe') {
            const pos = _pos(args);
            const channel = pos[1];
            if (!channel || pos.length !== 2) {
                console.error('Usage: vant msg join <channel>');
                process.exit(2);
            }
            const result = await msg.join(channel);
            if (result && result.error) {
                console.error('Join refused: ' + result.error);
                process.exit(1);
            }
            console.log('Joined channel:', channel);
        } else if (subcmd === 'leave' || subcmd === 'unsubscribe') {
            const pos = _pos(args);
            const channel = pos[1];
            if (!channel || pos.length !== 2) {
                console.error('Usage: vant msg leave <channel>');
                process.exit(2);
            }
            // lib/msg joins channels as conversations; it has no leave()
            // operation. The old CLI printed `Leaving channel: <x>` and did
            // nothing - a fake success. Say that plainly instead.
            console.error('Leave refused: vant msg has no channel leave operation (joined channels are conversations; nothing was changed).');
            process.exit(1);
        } else if (subcmd === 'unread' || subcmd === 'count') {
            if (_pos(args).length !== 1) {
                console.error('Usage: vant msg unread');
                process.exit(2);
            }
            // (Issue #170 QC) info() returns null (or per-conversation stats,
            // never a global unread count). Compute unread from the stats
            // surface instead of dereferencing null.
            const st = msg.stats ? msg.stats() : {};
            console.log('Unread:', st.unread || 0);
        } else {
            console.log('Usage: vant msg <command>');
            process.exit(2);
        }
    } catch (e) {
        console.error('Error' + (e && e.code ? ' [' + e.code + ']' : '') + ':', e.message);
        process.exit(1);
    }
}

run();
