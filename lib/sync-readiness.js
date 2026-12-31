/**
 * Is remote sync configured? (T1051, T1278)
 *
 * `vant sync pull` needs BOTH halves - the brain repo (`GITHUB_REPO`) and a
 * token (`GITHUB_TOKEN`) - and answers a refusal when either is absent. Any
 * surface that ADVISES the command has to ask the door's own resolver, or it
 * sends a first-runner to a refusal: `vant start` printed 'Run "vant sync pull"
 * manually when ready' on every fresh install.
 *
 * The resolver asks `lib/config.js` (T1278): the config layer reads the
 * operator's flat `config.ini` and the declared `VANT_GITHUB_REPO` channel, so
 * `vant config get github.repo` and this check cannot disagree about what "the
 * repo is set" means. The `configPath` option keeps the sync door's
 * `CONFIG_PATH` override, because `bin/sync.js` reads that file directly.
 *
 * The ADVICE is per missing half. The old line named both halves and both
 * fixes whatever was actually absent, so an operator whose repo was set was
 * told to set the repo again - and a message that reads as "you did not do what
 * you did" is how a first-runner concludes the product is broken.
 */
const config = require('./config');
const { readIniConfig, iniPath, isPlaceholder } = require('./ini');

/**
 * The repo through the config layer, with the door's own fallback when the
 * capability gate refuses the read. `bin/sync.js` reads config.ini directly, so
 * a readiness probe that CRASHED on a locked sandbox would replace a refusal
 * the operator can read with a stack trace - and this fallback is exactly the
 * pre-existing behaviour (a flat ini read plus the declared env channel), so it
 * widens nothing.
 */
function _repoFromConfig(iniFile) {
    try {
        return config.get('github.repo');
    } catch (e) {
        const ini = readIniConfig(iniFile);
        return ini.GITHUB_REPO !== undefined ? ini.GITHUB_REPO : process.env.VANT_GITHUB_REPO;
    }
}

/** The halves sync needs, named the way the operator can fix them. */
function syncConfigured(opts = {}) {
    const iniFile = opts.configPath || iniPath();
    let repoRaw;
    if (opts.repo !== undefined) repoRaw = opts.repo;
    else if (opts.configPath) repoRaw = readIniConfig(opts.configPath).GITHUB_REPO;
    else repoRaw = _repoFromConfig(iniFile);

    const tokenRaw = opts.token !== undefined ? opts.token : config.githubToken();

    const repo = isPlaceholder(repoRaw) ? null : String(repoRaw).trim();
    const token = isPlaceholder(tokenRaw) ? null : String(tokenRaw).trim();

    const missing = [];
    if (!repo) missing.push('GITHUB_REPO');
    if (!token) missing.push('GITHUB_TOKEN');
    return {
        ready: missing.length === 0,
        missing,
        repo,
        hasToken: !!token,               // never the value: this object is printed
        configPath: iniFile
    };
}

// Each fix names a NON-INTERACTIVE step as well as the file, because the
// reader is usually an agent with no TTY (tests/noninteractive-path.test.js
// N11). The token half names the FILE and the shell, never a command: `vant
// setup` writes config.ini and prints "Set GITHUB_TOKEN as env var, NOT in
// config.ini" (bin/setup.js), so naming it for a secret sent a first-runner to
// a command that cannot do the thing it was named for (tests/sync-readiness
// .test.js R5). Naming the step is not naming the other half: the repo fix
// never tells a set repo to set itself.
const INDENT = '        ';   // 8 spaces: aligns under "[Start] "

// One fact per line: what is missing, where to put it, what to run next. The
// words and commands are the ones the one-line form carried; only the shape
// changed, because a newcomer reads this in an 80-column terminal
// (tests/wave-v18-fresh-user.test.js F8/F9).
const REPO_FIX = [
    'GITHUB_REPO is not set: run `vant init --repo you/your-brain`',
    '(or put `GITHUB_REPO=owner/repo` in config.ini).'
];
const TOKEN_FIX = [
    'GITHUB_TOKEN is not set: put `GITHUB_TOKEN=<pat>` in .env',
    '(chmod 600 .env), or export it in the shell.',
    '`vant init` writes the .env skeleton;',
    'no command stores a token for you.'
];

/**
 * The advice `vant start` prints, one fact per line. It names ONLY the missing
 * half and only that half's fix; a half that is already set is named as set,
 * never as something to do again.
 */
function syncAdvice(cfg) {
    const c = cfg || syncConfigured();
    if (c.ready) return '[Start] Run "vant sync pull" manually when ready';
    const lines = ['[Start] Remote sync is not configured (' + c.missing.join(', ') + ').'];
    if (!c.repo) lines.push(...REPO_FIX);
    else lines.push('GITHUB_REPO is set (' + c.repo + ').');
    if (!c.hasToken) lines.push(...TOKEN_FIX);
    else lines.push('GITHUB_TOKEN is set.');
    lines.push('Then run "vant sync".');
    return lines.map((line, i) => (i === 0 ? line : INDENT + line)).join('\n');
}

module.exports = { syncConfigured, syncAdvice, readIniConfig };
