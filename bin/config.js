#!/usr/bin/env node
/**
 * Vant Config CLI
 *
 * Usage:
 *   vant config get <key> [--reveal]
 *   vant config set <key> <value>
 *   vant config list [env]
 *   vant config egress <allow|redact|block> [provider]
 */

const config = require('../lib/config');
const theme = require('../lib/theme');
// (pass 95) Resolver of record for the active brain (VANT_BRAIN env > current).
const currentBrain = () => {
    try { const ss = require('../lib/state-store'); if (ss.currentBrain) return ss.currentBrain(); } catch (e) {}
    try { return config.brainGetCurrent ? config.brainGetCurrent() : 'vant'; } catch (e) { return 'vant'; }
};

const args = process.argv.slice(2);
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const CONFIG_USAGE = 'Usage: vant config <get <key> [--reveal]|set <key> <value>|list [env]|egress <allow|redact|block> [provider]>';
const CONFIG_HINT = 'Run `vant config --help` for usage.';
// (vant#599) `--reveal` is a FLAG, not a positional: the old parser read it as
// a key/value and ignored it, so `vant config get mcp.apiKey --reveal` printed
// exactly what the masked path prints and looked like a working reveal.
const REVEAL = args.includes('--reveal');
const rest = args.filter((a) => a !== '--reveal');
const action = rest[0];
const key = rest[1];
const value = rest[2];
rejectUnknownFlags(args, ['-h', '--help', '--reveal'], CONFIG_USAGE, CONFIG_HINT);
if (REVEAL && action !== 'get') refuseUsage('--reveal is only valid with get.', 'Usage: vant config get <key> [--reveal]', CONFIG_HINT);
const _subHelp = args.includes('-h') || args.includes('--help') || key === 'help';
if (_subHelp && (action === 'get' || action === 'set' || action === 'list')) {
    console.log(action === 'get' ? 'Usage: vant config get <key> [--reveal]'
        : action === 'set' ? 'Usage: vant config set <key> <value>'
        : 'Usage: vant config list [env]');
    process.exit(0);
}

/**
 * (vant#599) The ONLY path that prints a secret in plain text. It needs an
 * interactive terminal and an explicit `y`: a piped or CI invocation cannot
 * confirm, so it refuses instead of dumping the credential into a log. A
 * declined confirm prints the masked value, the same as the default path.
 * @returns {Promise<boolean>} true = print raw
 */
async function confirmReveal(k) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error('vant config: --reveal needs an interactive terminal (stdin is not a TTY).\n'
            + '  A piped or CI read cannot confirm the reveal. Use the key in its own process\n'
            + '  (for example: node -e "console.log(require(\'./lib/config\').get(\'' + k + '\'))"),\n'
            + '  or read the 0600 file at models/private/<brain>/config.json.');
        process.exit(2);
    }
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => rl.question('Reveal ' + k + ' in plain text? [y/N] ', resolve));
    rl.close();
    return /^y(es)?$/i.test(String(answer).trim());
}

async function main() {
    switch (action) {
        case 'get':
            if (!key) refuseUsage('Missing key.', 'Usage: vant config get <key> [--reveal]', CONFIG_HINT);
            if (rest.length > 2) refuseUsage('Unexpected argument: ' + rest[2], 'Usage: vant config get <key> [--reveal]', CONFIG_HINT);
            // (pass 95) Consult the current brain's persisted config too —
            // `vant config set` writes there (setConfig); a fresh CLI process
            // has no runtime flags, so get() without the brain option always
            // returned null for anything the CLI itself had set.
            const opts = { brain: currentBrain() };
            // (leftovers) An absent key and a null value used to print the
            // same `key=null` with exit 0, so `vant config get githb.token`
            // (a typo) looked like a configured null instead of a mistake.
            // has() asks the same resolver with a sentinel, so the two are
            // distinguishable without changing get()'s contract.
            if (!config.has(key, opts)) {
                console.error('vant config: no such key ' + key + ' (see `vant config list` for the configured keys)');
                process.exit(2);
            }
            const val = config.get(key, null, opts);
            // (round-2 audit) Secret keys are masked in terminal output, the
            // same posture the MCP config door (vant_config_get) and
            // `config list env` already take. config.get() stays raw for
            // internal callers; only this echo changes, so a secret never
            // lands in a scrollback buffer or a CI log. A SECTION key
            // (`github`) yields the nested object — deep-redact it and print
            // JSON (the old `[object Object]` was both unreadable and, worse,
            // unredacted).
            if (REVEAL) {
                const yes = await confirmReveal(key);
                if (yes) {
                    console.log(`${key}=${typeof val === 'object' ? JSON.stringify(val) : val}`);
                } else {
                    console.log(`${key}=${typeof val === 'object' ? JSON.stringify(config.redactSecrets(val)) : (config.maskIfSecret(key, val) ?? val)}`);
                    if (process.stdin.isTTY) console.error('vant config: not revealed (answer y to print it).');
                }
                break;
            }
            if (val !== null && typeof val === 'object') {
                console.log(`${key}=${JSON.stringify(config.redactSecrets(val))}`);
            } else {
                const shownVal = config.maskIfSecret(key, val);
                console.log(`${key}=${shownVal === null || shownVal === undefined ? val : shownVal}`);
            }
            break;

        case 'set':
            if (!key || !value) refuseUsage('Missing key or value.', 'Usage: vant config set <key> <value>', CONFIG_HINT);
            if (rest.length > 3) refuseUsage('Unexpected argument: ' + rest[3], 'Usage: vant config set <key> <value>', CONFIG_HINT);
            // (pass 95) config.set was setFlag — an in-process Map that died
            // with this very process while the CLI printed success. setConfig
            // persists into the current brain's config.json.
            const setRes = config.setConfig(key, value);
            if (setRes && setRes.error) {
                console.error(theme.status.fail('Set failed: ' + setRes.error));
                process.exit(1);
            }
            // (round-2 audit) Echo the value masked for secret keys — the
            // confirmation still names the key, but a rotated token does not
            // land in scrollback or a CI log.
            const echoVal = config.maskIfSecret(key, value);
            console.log(theme.status.ok('Set ' + key + ' ' + (echoVal === null || echoVal === undefined ? value : echoVal) + (setRes.persisted ? ' (persisted to ' + setRes.brain + ')' : ' (runtime only)')));
            break;

        case 'list':
        case 'ls':
            if (rest.length > 2 || (rest.length === 2 && rest[1] !== 'env')) {
                refuseUsage(rest.length > 2 ? 'Unexpected argument: ' + rest[2] : 'Unknown list argument: ' + rest[1], 'Usage: vant config list [env]', CONFIG_HINT);
            }
            const all = config.getAll();
            // (round-2 audit) Mask secret-valued keys (github.token,
            // mcp.apiKey, server.key …) before printing. `config list` used
            // to dump them in cleartext while `config list env` masked the
            // same values — a live token on screen is a disclosure even
            // locally (scrollback, shared terminal, CI log). Flatten the
            // tree to dotted leaf paths and redact EVERY leaf with
            // redactSecrets, so secrets buried more than one level deep or
            // sitting inside arrays (providers.github.token, keys:[{token}])
            // are masked too — the old one-level flatten printed those
            // verbatim.
            const redacted = config.redactSecrets(all);
            const walk = (node, prefix) => {
                // Arrays stay on one line (redactSecrets already masked any
                // secret leaves inside), matching the old output shape.
                if (Array.isArray(node)) {
                    console.log(`${prefix}=${JSON.stringify(node)}`);
                    return;
                }
                if (node !== null && typeof node === 'object') {
                    for (const [k, v] of Object.entries(node)) {
                        walk(v, prefix ? `${prefix}.${k}` : k);
                    }
                    if (Object.keys(node).length === 0) console.log(`${prefix}=${JSON.stringify(node)}`);
                    return;
                }
                console.log(`${prefix}=${node}`);
            };
            walk(redacted, '');
            // env  — the pass-179 registry view: every VANT_* env var vant
            // consumes, resolved with source (env vs fallback) + typo flags
            if (rest[1] === 'env') {
                const reg = config.listEnvConfig({ maskSecrets: true, includeUnset: true });
                console.log('\n# environment registry (VANT_* vars)');
                for (const e of reg) {
                    const mark = e.source === 'env' ? '●' : ' ';
                    const sec = e.secret ? ' (secret)' : '';
                    console.log(`${mark} ${e.env} → ${e.key}${sec} = ${JSON.stringify(e.value)}${e.source === 'fallback' ? '  [default]' : ''}`);
                }
                const unknown = config.unknownEnvVars();
                if (unknown.length) {
                    console.log('\n⚠ unknown VANT_* vars (typo?): ' + unknown.map(u => u.env).join(', '));
                }
            }
            break;

        case 'egress':
            // (vant#584) The egress filter's verdict per provider is a config
            // value, so it gets a config door. A typo must not silently keep the
            // default: the choice is validated against the module's own list.
            {
                const egress = require('../lib/egress-filter');
                                    const choice = rest[1];
                    const provider = rest[2];
                if (!choice || /^(-h|--help|help)$/.test(choice)) {
                    console.log('Usage: vant config egress <' + egress.MODES.join('|') + '> [provider]');
                    console.log('  default: ' + egress.DEFAULT_MODE + '  (block refuses a credential, redact replaces it)');
                    if (!choice) process.exit(2);
                    break;
                }
                if (rest.length > 3) refuseUsage('Unexpected argument: ' + rest[3], 'Usage: vant config egress <allow|redact|block> [provider]', CONFIG_HINT);
                if (!egress.MODES.includes(choice)) {
                    refuseUsage('vant config egress: unknown mode ' + choice + ' (expected one of ' + egress.MODES.join(', ') + ')', 'Usage: vant config egress <allow|redact|block> [provider]', CONFIG_HINT);
                }
                const egressKey = provider ? 'egress.' + provider : 'egress.mode';
                const egressRes = config.setConfig(egressKey, choice);
                if (egressRes && egressRes.error) {
                    console.error(theme.status.fail('Set failed: ' + egressRes.error));
                    process.exit(1);
                }
                console.log(theme.status.ok('Set ' + egressKey + ' ' + choice + (egressRes.persisted ? ' (persisted to ' + egressRes.brain + ')' : ' (runtime only)')));
            }
            break;

        default:
            console.log('Usage:');
            console.log('  vant config get <key> [--reveal]      Read one key (secrets masked)');
            console.log('  vant config set <key> <value>         Set a key (persists to the active brain)');
            console.log('  vant config list                      List config (secrets redacted)');
            console.log('  vant config list env                  Registry view of VANT_* env vars');
            console.log('  vant config egress <allow|redact|block> [provider]');
            console.log('                                        Set the model-provider egress filter');
            console.log('');
            console.log('  --reveal prints a secret key in plain text; it needs an interactive terminal.');
            // An unknown subcommand is a USAGE error, not a successful help
            // print: `vant config typo && next-step` must not proceed.
            if (args[0] && !/^(-h|--help|help)$/.test(args[0])) {
                console.error(CONFIG_HINT);
                process.exit(2);
            }
    }
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});