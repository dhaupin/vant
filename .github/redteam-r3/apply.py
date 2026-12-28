import sys
def edit(path, old, new):
    s = open(path).read()
    assert old in s, 'missing anchor in ' + path
    assert new not in s, 'already applied in ' + path
    open(path, 'w').write(s.replace(old, new, 1))

edit('bin/memory.js', "const _pos = require('../lib/cli-args').positionals;\n", "const _pos = require('../lib/cli-args').positionals;\nconst _isFlag = require('../lib/cli-args').isFlag;\n")
edit('bin/memory.js', """        case 'state':
        case 'set':
            const key = _pos(args)[1];
            const value = args.slice(2).join(' ');
            if (!key) {
                console.error('Usage: vant memory state <key> <value>');
                process.exit(2);
            }
            await mem.state(key, value);
            console.log('Stored:', key);
            break;
""", """        case 'state':
        case 'set': {
            // T1050: a token starting with `-` is a flag, never a value. This
            // door read raw args, so `state k --bogus` stored the literal flag,
            // `state --bogus k v` shifted key/value, and `state k` printed
            // success with no value. Refuse flags and require a real value.
            const rest = args.slice(1);
            const badFlag = rest.find((a) => _isFlag(a));
            if (badFlag) {
                console.error('Unknown option: ' + badFlag);
                if (badFlag === '--ttl') {
                    console.error('`vant memory` has no --ttl flag. Use: vant remember <key> <value> --ttl <ms>');
                }
                console.error('Usage: vant memory state <key> <value>');
                process.exit(2);
            }
            const pos = _pos(args);
            const key = pos[1];
            const value = pos.slice(2).join(' ');
            if (!key || !value.trim()) {
                console.error('Usage: vant memory state <key> <value>');
                process.exit(2);
            }
            await mem.state(key, value);
            console.log('Stored:', key);
            break;
        }
""")
edit('bin/memory.js', """        case 'clear':
            mem.clear();
            console.log('Cleared');
            break;
""", """        case 'clear':
            // A destructive verb takes no options. `clear --bogus` (a typo, or
            // an assumed --dry-run) used to clear the store anyway.
            if (args.length > 1) {
                console.error('Unknown option: ' + args.slice(1).join(' '));
                console.error('Usage: vant memory clear');
                process.exit(2);
            }
            mem.clear();
            console.log('Cleared');
            break;
""")

edit('bin/rerank.js', """const topK = parseInt(getOption('-k', '--top-k', '5'));
const maxTokens = parseInt(getOption('-t', '--max-tokens', '2000'));
""", """function positiveIntOption(short, long, defaultVal, label) {
    const raw = getOption(short, long, String(defaultVal));
    if (!/^[0-9]+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
        console.error(`${label} must be a positive whole number (got ${JSON.stringify(raw)})`);
        console.error('Usage: vant rerank [-h|--help] <query> [options]');
        process.exit(2);
    }
    return Number(raw);
}

const topK = positiveIntOption('-k', '--top-k', 5, '--top-k');
const maxTokens = positiveIntOption('-t', '--max-tokens', 2000, '--max-tokens');
""")
edit('bin/rerank.js', """    if (command === 'refine') {
        await refine(args.slice(1)[0] || '');
        return;
    }
""", """    if (command === 'refine') {
        // Query is the first positional after `refine`; a flag there used to
        // become the query and a missing query printed blank results exit 0.
        const rest = args.slice(1);
        let query = null;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '-k' || a === '--top-k' || a === '-t' || a === '--max-tokens') { i++; continue; }
            if (a.startsWith('-')) continue;
            query = a;
            break;
        }
        if (!query) {
            console.error('[Rerank] Missing query. Use -h for help.');
            process.exit(2);
        }
        await refine(query);
        return;
    }
""")

s = open('CHANGELOG.md').read()
marker = '### Round 403:'
assert marker in s and 'Round 404:' not in s
entry = '''### Round 404: red-team CLI argument guards - memory state/clear and rerank options (T1216-VANT-4QZ8N)

- `vant memory state k --bogus` stored the literal `--bogus` as the value, `vant memory state --bogus k v` shifted the key/value so `k` held `k v`, and `vant memory state k` printed `Stored: k` with no value while recall said not found. A token starting with `-` is now refused as an unknown option before any write, `--ttl` names the real `vant remember <key> <value> --ttl <ms>` door, and a missing or empty value exits 2 with usage.
- `vant memory clear --bogus` ran the destructive clear despite an unknown option. It now refuses any argument with exit 2 and keeps the store.
- `vant rerank <query> -k abc`, `-t abc`, `rerank compress -t abc` and `-t 0` accepted NaN/non-positive budgets and printed `Max Tokens: NaN` or empty results. `--top-k` and `--max-tokens` now require a positive whole number and exit 2 before output.
- `vant rerank refine` with no query printed blank results with exit 0, and `vant rerank refine --top-k 10` used `--top-k` as the query. `refine` now finds the real query after options, refuses a missing one with exit 2, and still accepts options before or after the query.

Pins: `tests/redteam-cli-arg-guard.test.js`.

'''
open('CHANGELOG.md', 'w').write(s.replace(marker, entry + marker, 1))

s = open('AGENTS.md').read()
assert 'T1216-VANT-4QZ8N' not in s
block = '''

## Discovery: 2026-12-28 - red-team CLI pass: memory argument guards and rerank options (T1216-VANT-4QZ8N)

A red-team probe of the memory and rerank CLIs found four input-handling holes. `vant memory state k --bogus` stored the literal flag as the value, `vant memory state --bogus k v` shifted the key/value, and `vant memory state k` printed success with no value; `state`/`set` now refuse flag tokens as unknown options (with a hint that `vant memory` has no `--ttl` flag) and require a non-empty value before any write. `vant memory clear --bogus` ran despite an unknown option; `clear` now refuses arguments. `vant rerank` accepted non-numeric and zero `--top-k`/`--max-tokens` values; both now require a positive whole number and exit 2 before output. `vant rerank refine` with no query printed blank results with exit 0, and `refine --top-k 10` used the flag as the query; `refine` now finds the query after options and refuses a missing one with exit 2.

Laws:
- **A flag is never data, including in values.** Refuse unknown options before a write; never join raw argv into a stored value.
- **A usage line is a promise.** When a command says `<value>` is required, a missing or empty value is exit 2, not a success line.
- **A destructive verb accepts no guessed options.** `clear --bogus` must not run.
- **A numeric option states its grammar.** `--top-k` and `--max-tokens` are positive whole numbers; refuse `abc` and `0` before output, never print NaN.
- **A subcommand locates its query after its options.** A flag in the query position is a missing query.

Still open: `vant memory clear` prints `Cleared` but only clears the semantic store and cache; persisted state rows and learned documents remain readable, while the CLI help and docs say "Clear all". Also `vant memory clear` does not await `memory.clear()`. Needs a decision: wipe state rows and documents, or state what clear actually does.
'''
open('AGENTS.md', 'a').write(block)

s = open('labs/TASKS.md').read()
assert 'T1216-VANT-4QZ8N' not in s
row = '| T1216-VANT-4QZ8N | Red-team CLI argument guards: `vant memory state` refuses flag tokens and requires a non-empty value before any write; `vant memory clear` refuses any argument and keeps the store; `vant rerank --top-k/--max-tokens` require a positive whole number (no NaN); `vant rerank refine` locates the query after options and refuses a missing query with exit 2. Pins: tests/redteam-cli-arg-guard.test.js | landed |\n'
if not s.endswith('\n'): s += '\n'
open('labs/TASKS.md', 'w').write(s + row)
print('APPLIED')
