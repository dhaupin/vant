#!/usr/bin/env node
/**
 * Vant Repos CLI
 * Multi-repo management
 *
 * All args should have both long (--arg) and short (-a) forms.
 *
 * Usage: vant repos [-h|--help] [-l|--list] [-m|--mount <name>] [-p|--pull] [-r|--register <name> <url>]
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help') {
    console.log('Usage: vant repos [-h|--help] [-l|--list] [-m|--mount <name>] [-p|--pull] [-r|--register <name> <url>]');
    console.log('');
    console.log('  -h, --help          Show this help');
    console.log('  -l, --list        List mounted repos');
    console.log('  -m, --mount <name> Mount a repo');
    console.log('  -p, --pull       Pull mounted repos');
    console.log('  -r, --register   Register new repo <name> <url>');
    process.exit(0);
}

// (round 16) The parser answers NOUNS ('mount'/'pull'/'register'), but every
// branch compared the FLAG spelling ('--mount'/'--pull'/'--register'), so all
// of them were unreachable: `vant repos --mount x` printed usage and exited 2,
// and the three ✓ lines below never ran at all.
const argsSet = new Set(args);
// (round 18) An unmatched positional used to fall through to `list`, so a
// mistyped verb printed the registry and exited 0.
const anyKnown = ['-l', '--list', '-m', '--mount', '-p', '--pull', '-r', '--register'].some(f => argsSet.has(f));
if (!anyKnown && args.length > 0) {
    console.error('Unknown argument(s): ' + args.join(' '));
    console.error('Usage: vant repos [--list|--mount <name>|--pull|--register <name> <url>]');
    process.exit(2);
}
const action = argsSet.has('-l') || argsSet.has('--list') ? 'list'
    : argsSet.has('-m') || argsSet.has('--mount') ? 'mount'
        : argsSet.has('-p') || argsSet.has('--pull') ? 'pull'
            : argsSet.has('-r') || argsSet.has('--register') ? 'register'
                : 'list';

/** First positional value following any of `flags` (null when absent). */
function flagValue(flags) {
    for (let i = 0; i < args.length; i++) {
        if (!flags.includes(args[i])) continue;
        const v = args[i + 1];
        return v && !v.startsWith('-') ? v : null;
    }
    return null;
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
        const name = flagValue(['-m', '--mount']);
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

    if (action === 'pull') {
        const pulled = await repos.pull();
        if (!pulled || pulled.length === 0) {
            console.error('✗ Nothing mounted to pull (vant repos --mount <name>)');
            process.exit(1);
        }
        console.log('✓ Pulled ' + pulled.length + ' mounted repo(s): ' + pulled.join(', '));
        process.exit(0);
    }

    if (action === 'register') {
        const name = flagValue(['-r', '--register']);
        // name is the flag's value; the url is the next positional after it
        const idx = args.findIndex(a => a === '-r' || a === '--register');
        const url = idx >= 0 ? args[idx + 2] : null;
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

    console.log('Usage: vant repos [--list|--mount <name>|--pull|--register <name> <url>]');
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
