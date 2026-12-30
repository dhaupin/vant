/**
 * CLI argument classification (T1050).
 *
 * A token that starts with `-` is a FLAG, never a value. Every bin that read
 * `args[1]` as a positional accepted `--anything` as one, so a typo turned into
 * a durable write with garbage: `vant registry register --not-a-flag`
 * registered a member literally named `--not-a-flag`, `vant theme set --x`
 * wrote `{"--x":true}`, `vant succession log --x` logged a succession row.
 *
 * The round-186l law, made mechanical: build the positional list by filtering
 * flags, never by index.
 */

/** True when the token is a flag (`-x`, `--flag`, `--flag=value`). */
function isFlag(token) {
    return typeof token === 'string' && token.length > 1 && token.startsWith('-');
}

/** The argv tokens that can be VALUES, in order (flags dropped). */
function positionals(argv) {
    return (Array.isArray(argv) ? argv : []).filter((t) => typeof t === 'string' && !isFlag(t));
}

/** The value at a positional index, or undefined. */
function at(argv, index) {
    return positionals(argv)[index];
}

/** A flag's value (`--name value` or `--name=value`), or the fallback. */
function flagValue(argv, name, fallback = null) {
    const list = Array.isArray(argv) ? argv : [];
    const eq = list.find((t) => typeof t === 'string' && t.startsWith(name + '='));
    if (eq) return eq.slice(name.length + 1);
    const i = list.indexOf(name);
    if (i !== -1 && typeof list[i + 1] === 'string' && !isFlag(list[i + 1])) return list[i + 1];
    return fallback;
}

/**
 * T1246-VANT-9Y099: strict argv helpers shared by the dispatcher and bins.
 *
 * `flagsMentionedIn` extracts every flag literal the command source mentions
 * (`--json`, `-k`, `--ttl`, ...). The dispatcher uses that as the command's
 * declared flag set so an unknown option is refused before the child runs,
 * including for commands whose own parser has not grown a guard yet. The scan
 * is deliberately permissive inside the command's own source, never across
 * other commands.
 */
function flagsMentionedIn(source) {
    const flags = new Set(['-h', '--help']);
    const text = String(source || '');
    const re = /(^|[^A-Za-z0-9_-])(--[A-Za-z][A-Za-z0-9_-]*|-[A-Za-z](?![A-Za-z0-9_-]))/g;
    let m;
    while ((m = re.exec(text))) flags.add(m[2]);
    return flags;
}

/** The first unknown flag token in argv, or null. `--` ends flag parsing. */
function findUnknownFlag(argv, allowed) {
    const set = allowed instanceof Set ? allowed : new Set(allowed || []);
    for (const token of Array.isArray(argv) ? argv : []) {
        if (token === '--') break;
        if (!isFlag(token)) continue;
        const base = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
        if (set.has(base)) continue;
        return token;
    }
    return null;
}

/** Print a usage refusal and exit 2: one message, usage, and a next step. */
function refuseUsage(message, usage, hint) {
    console.error(message);
    if (usage) console.error(usage);
    if (hint) console.error(hint);
    process.exit(2);
}

/** Refuse unknown flags in a command's argv. */
function rejectUnknownFlags(argv, allowed, usage, hint, label) {
    const bad = findUnknownFlag(argv, allowed);
    if (bad) refuseUsage((label || 'Unknown option') + ': ' + bad, usage, hint);
}

/** Refuse more positionals than a command accepts (flags must be allowed). */
function rejectExtraArgs(argv, max, usage, hint) {
    const pos = positionals(argv);
    if (pos.length > max) refuseUsage('Unexpected argument: ' + pos[max], usage, hint);
}

module.exports = {
    isFlag, positionals, at, flagValue,
    flagsMentionedIn, findUnknownFlag, refuseUsage, rejectUnknownFlags, rejectExtraArgs
};
