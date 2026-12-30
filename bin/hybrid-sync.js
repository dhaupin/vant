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
const rawArgs = process.argv.slice(2);
const USAGE = 'Usage: vant hybrid [-h|--help] [-p|--public] [-r|--private] [--set <repo> <public|private>]';
if (rawArgs.includes('-h') || rawArgs.includes('--help') || rawArgs[0] === 'help') {
    console.log(USAGE);
    console.log('');
    console.log('  -h, --help    Show this help');
    console.log('  -p, --public  Push public repos only');
    console.log('  -r, --private Push private repos only');
    console.log('  --set <repo> <public|private>  Classify a repo');
    process.exit(0);
}

function usageRefusal(message) {
    console.error(message);
    console.error(USAGE);
    process.exit(2);
}

let action = null;
let setRepo = null;
let setPrivacy = null;
for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '-p' || a === '--public') {
        if (action) usageRefusal('Choose one action: --public, --private or --set <repo> <public|private>');
        action = 'public';
    } else if (a === '-r' || a === '--private') {
        if (action) usageRefusal('Choose one action: --public, --private or --set <repo> <public|private>');
        action = 'private';
    } else if (a === '--set') {
        if (action) usageRefusal('Choose one action: --public, --private or --set <repo> <public|private>');
        const repo = rawArgs[++i];
        const privacy = rawArgs[++i];
        if (!repo || String(repo).startsWith('-') || !privacy || String(privacy).startsWith('-')) {
            usageRefusal('--set needs <repo> <public|private>');
        }
        if (!['public', 'private'].includes(privacy)) {
            usageRefusal('--set privacy must be public or private (got: ' + privacy + ')');
        }
        action = 'set';
        setRepo = repo;
        setPrivacy = privacy;
    } else if (String(a).startsWith('-')) {
        usageRefusal('Unknown option: ' + a);
    } else {
        usageRefusal('Unexpected argument: ' + a);
    }
}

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
        // Throws on a refused classification; the catch below answers rc=1.
        hybrid.setPrivacy(setRepo, setPrivacy);
        console.log('✓ Set ' + setRepo + ' to ' + setPrivacy);
        process.exit(0);
    }

    console.log(USAGE);
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', routedMessage(e && e.message ? e.message : e));
    process.exit(1);
});
