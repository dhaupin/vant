#!/usr/bin/env node
/**
 * Vant Repos CLI
 * Multi-repo management
 *
 * All args should have both long (--arg) and short (-a) forms.
 *
 * Usage: vant repos [-h|--help] [-l|--list] [-m|--mount <name>] [-u|--unmount <name>]
 *                    [-p|--pull] [-r|--register <name> <url>]
 */

// -h/--help: show help and exit (help wins anywhere in argv)
const args = process.argv.slice(2);
const USAGE = 'Usage: vant repos [--list|--mount <name>|--unmount <name>|--pull|--register <name> <url>]';
function showHelp() {
    console.log('Usage: vant repos [-h|--help] [-l|--list] [-m|--mount <name>] [-u|--unmount <name>] [-p|--pull] [-r|--register <name> <url>]');
    console.log('');
    console.log('  -h, --help          Show this help');
    console.log('  -l, --list        Show registered and mounted repos');
    console.log('  -m, --mount <name> Mount a repo');
    console.log('  -u, --unmount <name>  Unmount AND remove the registered repo');
    console.log('  -p, --pull       Pull mounted repos');
    console.log('  -r, --register   Register new repo <name> <url>');
}
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    showHelp();
    process.exit(0);
}
function usageError(msg) {
    if (msg) console.error(msg);
    console.error(USAGE);
    process.exit(2);
}

// (round 16) The parser answers NOUNS ('mount'/'pull'/'register'), but every
// branch compared the FLAG spelling ('--mount'/'--pull'/'--register'), so all
// of them were unreachable: `vant repos --mount x` printed usage and exited 2,
// and the three ✓ lines below never ran at all.
// The whole argv is validated BEFORE a storage handle or action is touched:
// an extra/conflicting token or a flag swallowed as a name/url is usage 2.
let action = 'list';
let actionFlag = null;
let mountName = null;
let unmountName = null;
let registerName = null;
let registerUrl = null;
const ACTIONS = {
    '-l': 'list', '--list': 'list',
    '-p': 'pull', '--pull': 'pull',
    '-m': 'mount', '--mount': 'mount',
    '-u': 'unmount', '--unmount': 'unmount',
    '-r': 'register', '--register': 'register'
};
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const kind = ACTIONS[a];
    if (!kind) {
        usageError(a.startsWith('-') ? 'Unknown option: ' + a : 'Unknown argument(s): ' + args.slice(i).join(' '));
    }
    if (actionFlag) usageError('Choose one action (got ' + actionFlag + ' and ' + a + ')');
    actionFlag = a;
    action = kind;
    if (kind === 'mount' || kind === 'unmount') {
        const value = args[++i];
        if (!value || value.startsWith('-')) usageError(a + ' needs a name');
        if (kind === 'mount') mountName = value; else unmountName = value;
    } else if (kind === 'register') {
        const name = args[++i];
        const url = args[++i];
        if (!name || name.startsWith('-')) usageError(a + ' needs a name');
        if (!url || url.startsWith('-')) usageError(a + ' needs a <name> <url>');
        registerName = name;
        registerUrl = url;
    }
}

const path = require('path');
const DIR = path.join(__dirname, '..');
const Storage = require(path.join(DIR, 'lib', 'storage')); const repos = Storage.get('repos');

async function run() {
    if (action === 'list') {
        console.log(`
╔═══════════════════════════════════════╗
║         Vant Repos                  ║
╚═══════════════════════════════════════╝

Registered: ${repos.list().join(', ')}
Mounted: ${repos.getMounted().join(', ') || 'none'}
`);
        process.exit(0);
    }

    if (action === 'mount') {
        const name = mountName;
        if (!name) {
            console.error('Usage: vant repos --mount <name>');
            process.exit(2);
        }
        // mount() answers null for a repo that was never registered; the old
        // code printed ✓ over that null.
        const info = await repos.mount(name);
        if (!info) {
            console.error('✗ Not registered: ' + name + ' (register it first: vant repos --register <name> <url>)');
            process.exit(1);
        }
        console.log('✓ Mounted: ' + name);
        process.exit(0);
    }

    if (action === 'unmount') {
        // (round 21) There was no way to retract a registration: `unmount()`
        // existed in the lib but nothing called it, so a registered URL lived
        // in models/repos/config.json until someone hand-edited it. This verb
        // unmounts AND forgets; verdicts are honest (removed / unknown / arg).
        const name = unmountName;
        if (!name) {
            console.error('Usage: vant repos --unmount <name>');
            process.exit(2);
        }
        const res = typeof repos.forget === 'function'
            ? repos.forget(name)
            : (repos.unmount(name), { removed: true, name, wasMounted: true });
        if (!res || !res.removed) {
            console.error('✗ Not registered: ' + name + ' (nothing to unmount: ' + ((res && res.reason) || 'unknown') + ')');
            process.exit(1);
        }
        console.log('✓ Unmounted and removed: ' + name + (res.wasMounted === false ? ' (it was not mounted)' : ''));
        process.exit(0);
    }

    if (action === 'pull') {
        // (round 19) pull() answers a typed verdict now: a repo without a
        // local checkout is SKIPPED, never "pulled". Exit mapping: 1 when
        // nothing mounted (nothing to do), 1 when nothing was pulled and
        // something FAILED, 0 when at least one pull succeeded, and 0 for a
        // skipped-only run (a completed no-op: the reasons are printed).
        const res = await repos.pull();
        const pulled = (res && Array.isArray(res.pulled)) ? res.pulled : [];
        const skipped = (res && Array.isArray(res.skipped)) ? res.skipped : [];
        const failed = (res && Array.isArray(res.failed)) ? res.failed : [];
        if (pulled.length + skipped.length + failed.length === 0) {
            console.error('✗ Nothing mounted to pull (vant repos --mount <name>)');
            process.exit(1);
        }
        for (const s of skipped) console.log('  - skipped ' + s.repo + ': ' + s.reason);
        for (const f of failed) console.error('  ✗ failed ' + f.repo + ': ' + f.error);
        if (pulled.length) console.log('✓ Pulled ' + pulled.length + ' mounted repo(s): ' + pulled.join(', '));
        else console.log('0 repos pulled (' + skipped.length + ' skipped, ' + failed.length + ' failed)');
        process.exit(pulled.length === 0 && failed.length > 0 ? 1 : 0);
    }

    if (action === 'register') {
        const name = registerName;
        const url = registerUrl;
        if (!name || !url) {
            console.error('Usage: vant repos --register <name> <url>');
            process.exit(2);
        }
        const ok = repos.register(name, url);
        if (!ok) {
            console.error('✗ Registration refused: ' + name);
            process.exit(1);
        }
        console.log('✓ Registered: ' + name);
        process.exit(0);
    }

    console.log('Usage: vant repos [--list|--mount <name>|--unmount <name>|--pull|--register <name> <url>]');
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
