#!/usr/bin/env node
/**
 * Vant Hybrid-Sync CLI
 * Public/Private brain sync
 *
 * All args should have both long (--arg) and short (-a) forms.
 *
 * Usage: vant hybrid [-h|--help] [-p|--public] [-r|--private] [--set <repo> <public|private>]
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    console.log('Usage: vant hybrid [-h|--help] [-p|--public] [-r|--private] [--set <repo> <public|private>]');
    console.log('');
    console.log('  -h, --help    Show this help');
    console.log('  -p, --public  Push public repos only');
    console.log('  -r, --private Push private repos only');
    console.log('  --set <repo> <public|private>  Classify a repo');
    process.exit(0);
}

// (round 16) The parser produced 'public'/'private' while the branches compared
// '--public'/'--private', so both verbs printed usage and exited 2; --set was
// never in the parser, and the functions all three named had been dropped from
// lib/sync.js's exports (a TypeError once reachable).
const argsSet = new Set(args);
// (round 18) A mistyped verb printed the summary banner and exited 0, which
// reads as "sync is fine".
const anyKnown = ['-p', '--public', '-r', '--private', '--set'].some(f => argsSet.has(f));
if (!anyKnown && args.length > 0) {
    console.error('Unknown argument(s): ' + args.join(' '));
    console.error('Usage: vant hybrid [--public|--private|--set <repo> <public|private>]');
    process.exit(2);
}
const action = argsSet.has('-p') || argsSet.has('--public') ? 'public'
    : argsSet.has('-r') || argsSet.has('--private') ? 'private'
        : argsSet.has('--set') ? 'set'
            : null;

const hybrid = require('../lib/sync');

function routedMessage(value) {
    return String(value == null ? '' : value).replace(/\bvant hybrid-sync\b/g, 'vant hybrid');
}

async function run() {
    if (!action) {
        // Show summary (defaults/lists come from the real privacy config now)
        const summary = hybrid.getSummary();
        console.log(`
╔═══════════════════════════════════════╗
║        Vant Hybrid Sync             ║
╚═══════════════════════════════════════╝

Default Privacy: ${summary.defaultPrivacy}
Public Repos: ${summary.publicRepos.join(', ') || 'none'}
Private Repos: ${summary.privateRepos.join(', ') || 'none'}
`);
        process.exit(0);
    }

    if (action === 'public' || action === 'private') {
        const res = action === 'public' ? await hybrid.pushPublic() : await hybrid.pushPrivate();
        if (!res || res.success !== true) {
            console.error('✗ ' + routedMessage((res && res.error) || ('could not push ' + action + ' repos')));
            process.exit(1);
        }
        console.log('✓ Pushed to ' + action + ' repos: ' + ((res.repos || []).join(', ') || 'none'));
        process.exit(0);
    }

    if (action === 'set') {
        const idx = args.findIndex(a => a === '--set');
        const repo = idx >= 0 ? args[idx + 1] : null;
        const privacy = idx >= 0 ? args[idx + 2] : null;
        if (!repo || !privacy) {
            console.error('Usage: vant hybrid --set <repo> <public|private>');
            process.exit(2);
        }
        if (!['public', 'private'].includes(privacy)) {
            console.error('✗ Privacy must be public or private (got: ' + privacy + ')');
            process.exit(2);
        }
        // Throws on a refused classification; the catch below answers rc=1.
        hybrid.setPrivacy(repo, privacy);
        console.log('✓ Set ' + repo + ' to ' + privacy);
        process.exit(0);
    }

    console.log('Usage: vant hybrid [--public|--private|--set <repo> <public|private>]');
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', routedMessage(e && e.message ? e.message : e));
    process.exit(1);
});
