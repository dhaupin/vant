#!/usr/bin/env node
const vaf = require("../lib/vaf");
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const { syncHelpLines } = require('../lib/cli-text');

/**
 * Vant Sync
 * Pull and push to GitHub
 * 
 * IMPORTANT: GitHub TOS prohibits using git as a database.
 *             Do NOT auto-commit. User must manually sync.
 * 
 * All args should have both long (--arg) and short (-a) forms.
 * 
 * Usage: vant sync [-h|--help] [-p|-r|-s] [message]
 *        vant sync --push [message]
 *        vant sync --pull
 *        vant sync --status
 */

// Universal -h/--help
const args = process.argv.slice(2);
if (args.some((a) => a === '-h' || a === '--help') || args[0] === 'help') {
    console.log('Usage: vant sync [-h|--help] [-p|-r|-s] [message]');
    console.log('');
    for (const line of syncHelpLines()) console.log(line);
    console.log('');
    console.log('  -h, --help    Show this help');
    console.log('  -p, --push   Push to GitHub');
    console.log('  -r, --pull   Pull from GitHub (default, fast-forward only)');
    console.log('  -s, --status Show git status');
    console.log('  --branch <b> Target branch instead of the current one');
    console.log('  --reset      DESTRUCTIVE: hard-reset the current branch to origin/<b>.');
    console.log('  --force      Alias for --reset.');
    console.log('               Discards local commits and uncommitted edits. Never the default.');
    console.log('');
    console.log('  message     Optional commit message for push');
    process.exit(0);
}

// (T1246-VANT-9Y099) Validate flags and values before reading git/config.
const _usage = 'Usage: vant sync [-p|--push [message] | -r|--pull | -s|--status] [--branch <name>] [--reset]';
const _hint = 'Run `vant sync --help` for usage.';
rejectUnknownFlags(args, ['-h', '--help', '-p', '--push', '-r', '--pull', '-s', '--status', '--branch', '--reset', '--force'], _usage, _hint);
let branchFlag = undefined;
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--branch') {
        const v = args[++i];
        if (!v || String(v).startsWith('-')) refuseUsage('--branch needs a branch name.', _usage, _hint);
        if (branchFlag !== undefined) refuseUsage('--branch was given more than once.', _usage, _hint);
        branchFlag = v;
    } else if (String(a).startsWith('--branch=')) {
        refuseUsage('Use --branch <name> (space form).', _usage, _hint);
    }
}
// Parse args: support both -p/--push, -r/--pull, -s/--status, --branch <name>
const argsSet = new Set(args);
// Only `--reset` (alias `--force`) may throw work away, and only when the
// caller spelled it out. Everything else is fast-forward only.
const destructive = argsSet.has('--reset') || argsSet.has('--force');
const positional = args.filter(a => !a.startsWith('-') && a !== branchFlag);
const _actions = [];
if (argsSet.has('-p') || argsSet.has('--push')) _actions.push('push');
if (argsSet.has('-r') || argsSet.has('--pull')) _actions.push('pull');
if (argsSet.has('-s') || argsSet.has('--status')) _actions.push('status');
if (_actions.length > 1) refuseUsage('Choose one action: --push, --pull or --status (got ' + _actions.join(', ') + ').', _usage, _hint);
const action = _actions[0] || positional[0] || 'pull';
if (action !== 'push' && positional.length > 1) refuseUsage('Unexpected argument: ' + positional[1], _usage, _hint);
if (!['push', 'pull', 'status'].includes(action)) refuseUsage('Unknown sync action: ' + action, _usage, _hint);

const { execSync, execFileSync } = require('child_process');
const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'sync-cli' }); }
const path = require('path');

const CONFIG_PATH = process.env.CONFIG_PATH || 'config.ini';
const ENV_FILE_LOCAL = '.env';
const DEFAULT_BRANCH = 'main';

/**
 * Branch awareness (axolotl fix): work on the CURRENT branch, never a
 * hard-coded one. The old code pushed/pulled DEFAULT_BRANCH ('main')
 * unconditionally — on a feature branch (axolotl) that meant:
 *   pull → git reset --hard origin/main  (DESTROYS all branch work)
 *   push → git push <url> main           (wrong target)
 * Protected branches require an explicit --branch override; git's own
 * upstream tracking is used otherwise.
 */
const PROTECTED_BRANCHES = ['main', 'master'];
function getCurrentBranch() {
    try {
        const name = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        if (name && name !== 'HEAD') return name;
    } catch (e) { /* unborn or detached: ask the symbolic ref below */ }
    try {
        // An UNBORN branch (`git init` with no commit yet) answers "HEAD" above,
        // which read as "not on main" and refused the very first sync with
        // "cannot push 'main' (protected) unless you are ON it".
        const sym = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        return sym || null;
    } catch (e) {
        return null;
    }
}
function remoteRefExists(branch) {
    try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { stdio: 'pipe' });
        return true;
    } catch (e) {
        return false;
    }
}

/** Commits on origin/<branch> that HEAD does not have (0 when the ref is absent). */
function remoteOnlyCommits(branch) {
    if (!remoteRefExists(branch)) return 0;
    try {
        const out = execFileSync('git', ['rev-list', '--count', `HEAD..origin/${branch}`], { encoding: 'utf8', stdio: 'pipe' }).trim();
        const n = parseInt(out, 10);
        return Number.isFinite(n) ? n : 0;
    } catch (e) { return 0; }
}

/** Best-effort refresh of the remote-tracking ref so ahead/behind are real. */
function fetchQuiet(branch) {
    try { execFileSync('git', ['fetch', 'origin', branch], { stdio: 'pipe', timeout: 60000 }); return true; }
    catch (e) { return false; }
}

// ---------- secret gate: a sync must never publish what it was told to keep ----------
//
// Measured before this pass: `vant init` then `vant sync --push` against an
// empty remote pushed 1273 files, `.env` among them, carrying the three keys
// init mints. `init` wrote no .gitignore, and sync staged the tree blind.
const SECRET_VARS = [
    'VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY', 'VANT_AUDIT_HEAD_SECRET',
    'GITHUB_TOKEN', 'TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'
];
const ENV_LIKE = /^\.env(\.|$)/;

/** Parse KEY=VALUE lines out of .env without loading it into the process. */
function readEnvFile(file) {
    const out = {};
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return out; }
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m) continue;
        const v = m[2].trim().replace(/^["']|["']$/g, '');
        if (v) out[m[1]] = v;
    }
    return out;
}

/** The secret values this install knows, longest first (a short value matches noise). */
function knownSecrets() {
    const fromFile = readEnvFile(ENV_FILE_LOCAL);
    const found = [];
    for (const name of SECRET_VARS) {
        const value = fromFile[name] || process.env[name];
        if (typeof value !== 'string' || value.length < 16) continue;
        if (value.includes('REPLACE_ME') || /^\$\{/.test(value)) continue;
        found.push({ name, value });
    }
    return found.sort((a, b) => b.value.length - a.value.length);
}

function isBinaryish(buf) {
    const n = Math.min(buf.length, 4096);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
    return false;
}

/**
 * Findings for a set of repo-relative paths: a `.env`-shaped file, or a file
 * whose bytes carry a known secret value. Names the FILE and the VARIABLE.
 */
function secretFindings(paths) {
    const secrets = knownSecrets();
    const trackedSet = new Set(trackedEnvFiles());
    const findings = [];
    const seen = new Set();
    for (const rel of paths) {
        if (!rel || seen.has(rel)) continue;
        seen.add(rel);
        const base = path.basename(rel);
        if (ENV_LIKE.test(base) && base !== '.env.example') {
            const vars = Object.keys(readEnvFile(rel)).filter(k => SECRET_VARS.includes(k));
            findings.push({ file: rel, variable: vars[0] || null, variables: vars, kind: 'env-file', tracked: trackedSet.has(rel) });
            continue;
        }
        if (!secrets.length) continue;
        let buf;
        try {
            const st = fs.statSync(rel);
            if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
            buf = fs.readFileSync(rel);
        } catch (e) { continue; }
        if (isBinaryish(buf)) continue;
        const text = buf.toString('utf8');
        for (const s of secrets) {
            if (text.includes(s.value)) {
                findings.push({ file: rel, variable: s.name, variables: [s.name], kind: 'secret-value', tracked: isTracked(rel) });
                break;
            }
        }
    }
    return findings;
}

/** Is this path in the git index already (published on the next push)? */
function isTracked(rel) {
    try {
        execFileSync('git', ['ls-files', '--error-unmatch', '--', rel], { stdio: 'ignore' });
        return true;
    } catch (e) { return false; }
}

/**
 * The one command that fixes a staged secret without deleting the local file.
 * A path that was never committed needs no `git rm --cached` - it would fail
 * with "pathspec did not match" and send the operator in a circle.
 */
function secretRemedy(f) {
    if (f.tracked === false) return `printf '${f.file}\\n' >> .gitignore   # never committed; git will ignore it from now on`;
    return `git rm --cached ${f.file} && printf '${f.file}\\n' >> .gitignore`;
}

function describeSecretFindings(findings, { staged = true } = {}) {
    const lines = [];
    lines.push(`[Sync] REFUSED: ${staged ? 'refusing to push a secret' : 'this tree carries secrets that must not be pushed'}.`);
    for (const f of findings.slice(0, 5)) {
        const what = f.kind === 'env-file'
            ? `${f.file} (an .env file${f.variables.length ? ' carrying ' + f.variables.join(', ') : ''})`
            : `${f.file} contains the value of ${f.variable}`;
        lines.push('        - ' + what);
    }
    if (findings.length > 5) lines.push(`        ... and ${findings.length - 5} more`);
    lines.push('        Fix: ' + secretRemedy(findings[0]));
    lines.push('        The local file stays; git just stops publishing it. Then re-run `vant sync --push`.');
    if (findings.some(f => f.tracked)) {
        lines.push('        One of these is already committed: rotate VANT_TOKEN_SECRET, VANT_STORAGE_KEY and');
        lines.push('        VANT_AUDIT_HEAD_SECRET (docs/getting-started/migration.md, "If a secret was pushed").');
    }
    return lines.join('\n');
}

/** Repo-relative paths a push would publish right now (dirty + unpushed). */
function pathsToPublish(branch) {
    const set = new Set(dirtyPathList());
    try {
        const range = remoteRefExists(branch) ? [`origin/${branch}..HEAD`] : [];
        const tracked = range.length
            ? execFileSync('git', ['diff', '--name-only', ...range], { encoding: 'utf8', stdio: 'pipe' })
            : execFileSync('git', ['ls-files'], { encoding: 'utf8', stdio: 'pipe' });
        for (const f of tracked.split('\n')) if (f.trim()) set.add(f.trim());
    } catch (e) { /* no git index: the dirty set is all we know */ }
    return [...set];
}

/** Tracked .env-shaped files: already published, so the remedy is rotation. */
function trackedEnvFiles() {
    try {
        return execFileSync('git', ['ls-files'], { encoding: 'utf8', stdio: 'pipe' })
            .split('\n').map(l => l.trim())
            .filter(f => f && ENV_LIKE.test(path.basename(f)) && path.basename(f) !== '.env.example');
    } catch (e) { return []; }
}

/** Paths git would publish: the index (after `git add -A`) or the dirty set. */
function stagedPaths() {
    try {
        return execFileSync('git', ['diff', '--cached', '--name-only', '-z'], { encoding: 'utf8', stdio: 'pipe' })
            .split('\0').filter(Boolean);
    } catch (e) { return []; }
}

function dirtyPathList() {
    return dirtyPaths().map(l => l.slice(3).trim()).filter(Boolean);
}

/** Commits on HEAD that origin/<branch> does not have. */
function localOnlyCommits(branch) {
    try {
        // No remote ref yet (a brand-new remote): every commit is local-only.
        const range = remoteRefExists(branch) ? `origin/${branch}..HEAD` : 'HEAD';
        const out = execFileSync('git', ['rev-list', '--count', range], { encoding: 'utf8', stdio: 'pipe' }).trim();
        const n = parseInt(out, 10);
        return Number.isFinite(n) ? n : 0;
    } catch (e) { return 0; }
}

/** Paths git reports as modified/staged/untracked — unpublished work. */
function dirtyPaths() {
    // -uall: an untracked DIRECTORY collapses to one entry otherwise, and a
    // secret scanner that stats a directory finds nothing to scan.
    const out = execFileSync('git', ['status', '--porcelain', '-uall'], { encoding: 'utf8', stdio: 'pipe' });
    return out.split('\n').filter(l => l.trim().length > 0);
}

function resolveTargetBranch(flags = {}) {
    if (flags.branch) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(flags.branch) || flags.branch.includes('..')) {
            throw new Error('Invalid branch name: ' + flags.branch);
        }
        return flags.branch;
    }
    return getCurrentBranch() || DEFAULT_BRANCH;
}

/**
 * Load config
 */
function loadConfig() {
    // (T1051) ONE resolver: lib/sync-readiness parses the same file for the
    // surfaces that ADVISE `vant sync pull` (bin/start.js), so the advice and
    // the door can never disagree about whether sync is configured.
    return require('../lib/sync-readiness').readIniConfig(CONFIG_PATH);
}

/**
 * Run git command
 */
function git(args) {
    // (Issue #168 QC) The helper ran `execSync(args.join(' '))` with NO
    // program name — every status call site passed bare `['status']`, so
    // the shell executed a program literally named `status` ("
    // status: not found"), the catch returned the error MESSAGE as the
    // output string, and main() printed it and exited 0. Program name now
    // lives here; callers pass git subcommands only.
    // (pass 246, issue #200) argv-routed: the shell string form let any
    // arg fragment the command. Callers pass fixed subcommand arrays here.
    return execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' });
}

/**
 * null inside a git work tree, otherwise the named reason. `getCurrentBranch`
 * answers null for BOTH "not a repository" and "detached HEAD", and the pull
 * refusal used to report the second for the first: an npm install (which is
 * not a checkout) was told to "check out a branch", a step that cannot exist.
 */
function gitRepoVerdict() {
    try {
        const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        return inside === 'true' ? null : 'not inside a git work tree';
    } catch (e) {
        return 'not a git repository';
    }
}
const GIT_BACKED_REMEDY = '        vant sync is git-backed: run it inside the brain checkout (an npm install is not one).\n' +
    '        To move a brain without git, `vant export bundle --out <dir>`.';

/**
 * Name WHICH piece of sync config is missing. `getRemoteUrl` answers null for
 * either an absent repo or an absent token, and the old one-line message sent
 * a first-runner to `vant setup` without saying which half was empty.
 */
function describeMissingConfig() {
    const repo = loadConfig().GITHUB_REPO;
    const missing = [];
    if (!repo) missing.push('GITHUB_REPO (the brain repo, e.g. you/your-brain)');
    if (!process.env.GITHUB_TOKEN) missing.push('GITHUB_TOKEN (repo scope)');
    const remedy = [];
    if (!repo) remedy.push('        Set the repo with `vant init --repo you/your-brain` (or GITHUB_REPO= in config.ini).');
    if (!process.env.GITHUB_TOKEN) remedy.push('        Put GITHUB_TOKEN in .env (or export it) - the token needs repo scope.');
    return 'Sync is not configured - missing ' + missing.join(' and ') + '.\n' + remedy.join('\n');
}

/**
 * Get remote URL with token
 */
function getRemoteUrl() {
    const config = loadConfig();
    const repo = config.GITHUB_REPO;
    
    if (!repo) {
        return null;
    }
    
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
        return null;
    }
    
    return `https://github.com/${repo}.git`;
}

/**
 * Pull from GitHub
 */
function pull() {
    const url = getRemoteUrl();
    if (!url) {
        console.error(describeMissingConfig());   // (T1031) a refusal belongs on stderr
        return { success: false, error: 'No config' };
    }
    
    console.log('[Sync] Pulling from GitHub...');
    
    try {
        const repoProblem = gitRepoVerdict();
        if (repoProblem) {
            console.log('[Sync] REFUSED: ' + repoProblem + '.');
            console.log(GIT_BACKED_REMEDY);
            return { success: false, error: repoProblem };
        }
        const branch = resolveTargetBranch({ branch: branchFlag });
        const current = getCurrentBranch();

        if (!current) {
            console.log('[Sync] REFUSED: detached HEAD - check out a branch before pulling.');
            console.log('        `git switch -c <branch>` gives this work tree a branch to pull into.');
            return { success: false, error: 'detached HEAD' };
        }

        // GUARD: a pull used to be `git reset --hard origin/<branch>` on ANY
        // branch, so one `vant sync --pull` on a feature branch threw away
        // every local commit and uncommitted edit it had. On a protected
        // branch the explicit --branch opt-in is still required.
        if (PROTECTED_BRANCHES.includes(branch) && branchFlag === undefined) {
            console.log(`[Sync] REFUSED: pull targets protected branch '${branch}'.`);
            console.log('        Pass --branch ' + branch + ' explicitly to confirm, or run from a feature branch.');
            return { success: false, error: 'protected branch requires --branch' };
        }
        if (current && PROTECTED_BRANCHES.includes(current) && !branchFlag) {
            console.log(`[Sync] REFUSED: currently on protected branch '${current}'.`);
            return { success: false, error: 'protected branch requires --branch' };
        }

        execFileSync('git', ['fetch', 'origin'], { stdio: 'pipe' });
        // (pass 246, issue #200) git is invoked with argv, never a shell
        // string: git-legal branch names carry `;` `$` `(` `>` and were a
        // live shell payload under the old execSync form.
        if (!remoteRefExists(branch)) {
            console.log(`[Sync] REFUSED: origin has no branch '${branch}' - nothing to pull onto.`);
            return { success: false, error: `no origin/${branch}` };
        }

        // A pull must never be the thing that discards work. A dirty tree is
        // a refusal, not a reset: staged and unstaged edits are unpublished.
        const dirty = dirtyPaths();
        if (dirty.length > 0 && !destructive) {
            console.log(`[Sync] REFUSED: working tree has ${dirty.length} uncommitted path(s); refusing to pull onto it.`);
            console.log('        Commit or stash them first, or rerun with --reset to discard them deliberately.');
            return { success: false, error: 'dirty tree', dirty: dirty.length };
        }

        // Cross-branch pull is a checkout decision, not a sync: moving HEAD to
        // another branch's remote silently is how work disappears.
        if (current !== branch && !destructive) {
            console.log(`[Sync] REFUSED: --branch ${branch} is not the current branch ('${current}').`);
            console.log('        Check it out first, or rerun with --reset to force this branch onto origin/' + branch + '.');
            return { success: false, error: 'branch mismatch' };
        }

        if (destructive) {
            // The only path that throws work away, and only because the caller
            // named it: --reset.
            const ahead = current === branch ? localOnlyCommits(branch) : 0;
            if (dirty.length > 0) console.log(`[Sync] --reset: discarding ${dirty.length} uncommitted path(s).`);
            if (ahead > 0) console.log(`[Sync] --reset: discarding ${ahead} local commit(s) not on origin/${branch}.`);
            execFileSync('git', ['reset', '--hard', `origin/${branch}`], { stdio: 'pipe' });
            console.log(`[Sync] Reset ${current} to origin/${branch} (--reset).`);
            return { success: true, branch, reset: true, discardedCommits: ahead };
        }

        // Default: fast-forward only. Local commits are never thrown away by
        // a sync; a branch that is ahead must push, and a diverged branch must
        // be merged by a human.
        const ahead = localOnlyCommits(branch);
        if (ahead > 0) {
            // NOTE (vant#628): this count cannot TELL "local is ahead" from
            // "the remote was rewound" - in both, origin/<branch> is an
            // ancestor of HEAD. The guarded seam that can tell them apart is
            // lib/sync.js, which remembers the last accepted tip; this CLI
            // keeps its honest "local commits ahead" refusal.
            console.log(`[Sync] REFUSED: ${ahead} local commit(s) are not on origin/${branch}; a pull would not include them.`);
            console.log('        Push them (`vant sync --push`), or rerun with --reset to discard them deliberately.');
            return { success: false, error: 'local commits ahead', localOnly: ahead };
        }
        try {
            execFileSync('git', ['merge', '--ff-only', `origin/${branch}`], { stdio: 'pipe' });
        } catch (e) {
            const msg = String((e && e.stderr) || '') + ' ' + String((e && e.message) || '');
            if (/divergent|not possible to fast-forward|refusing to merge/i.test(msg)) {
                console.log(`[Sync] REFUSED: '${branch}' and origin/${branch} have diverged; refusing to rewrite history.`);
                console.log('        Merge or rebase manually, or rerun with --reset to take the remote and discard local commits.');
                return { success: false, error: 'diverged' };
            }
            throw e;
        }
        console.log(`[Sync] Pulled ${branch} successfully`);
        return { success: true, branch };
    } catch (e) {
        console.log('[Sync] Pull failed:', e.message);
        return { success: false, error: e.message };
    }
}

/**
 * Push to GitHub
 */
function push(message = 'Vant update') {
    vaf.check(message, {type: "string", name: "message", maxLength: 200});
    const url = getRemoteUrl();
    if (!url) {
        console.error(describeMissingConfig());   // (T1031) a refusal belongs on stderr
        return { success: false, error: 'No config' };
    }
    
    console.log('[Sync] Pushing to GitHub...');

    const pushRepoProblem = gitRepoVerdict();
    if (pushRepoProblem) {
        console.log('[Sync] REFUSED: ' + pushRepoProblem + '.');
        console.log(GIT_BACKED_REMEDY);
        return { success: false, error: pushRepoProblem };
    }
    
    try {
        const branch = resolveTargetBranch({ branch: branchFlag });
        const current = getCurrentBranch();
        if (PROTECTED_BRANCHES.includes(branch) && branch !== current) {
            console.log(`[Sync] REFUSED: cannot push '${branch}' (protected) unless you are ON it.`);
            return { success: false, error: 'protected branch push refused' };
        }

        // The secret gate runs on what a push WOULD publish, before anything is
        // staged: refusing after `git add -A` would leave the secret in the index.
        const publish = pathsToPublish(branch);
        const findings = secretFindings(publish);
        if (findings.length) {
            console.log(describeSecretFindings(findings, { staged: true }));
            return { success: false, error: 'secret in the push set', findings };
        }

        execFileSync('git', ['add', '-A'], { stdio: 'pipe' });
        const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' });

        // (pass 30) execFileSync with argv-passed message — data, never
        // shell. The old execSync(`git commit -m "${message}"`) let
        // brain-file content execute (the P0 pattern
        // git-injection.test.js hunts).
        if (status.trim()) execFileSync('git', ['commit', '-m', message], { stdio: 'pipe' });
        // (pass 30) credential handling removed: the old block persisted the
        // token PLAINTEXT to /tmp/vant-*/git-credentials and left
        // credential.helper=store configured in the repo (the store helper
        // never even reads that path), plus wrote a junk masked value to
        // user.token in .git/config. Credentials are the caller's job
        // (managed credential injection, GCM, ssh remotes) — never ours.
        // (axolotl fix) push the CURRENT branch — the old code pushed
        // DEFAULT_BRANCH unconditionally, so feature-branch work targeted main
        const repoProblem = gitRepoVerdict();
        if (repoProblem) {
            console.log('[Sync] REFUSED: ' + repoProblem + '.');
            console.log(GIT_BACKED_REMEDY);
            return { success: false, error: repoProblem };
        }
        // (sync truth, 2026-12-31) The old code decided on `git status` alone, so a
        // clean tree with commits ahead of a diverged remote printed "No changes to
        // push" and exited 0 without pushing. The counts decide now.
        fetchQuiet(branch);
        const ahead = localOnlyCommits(branch);
        const behind = remoteOnlyCommits(branch);
        if (ahead === 0 && behind === 0) {
            console.log(`[Sync] Already up to date with origin/${branch} (0 ahead, 0 behind) - nothing to push.`);
            return { success: true, changes: false, branch, ahead, behind };
        }
        if (ahead > 0 && behind > 0) {
            console.log(`[Sync] REFUSED: '${branch}' has diverged from origin/${branch} (${ahead} ahead, ${behind} behind).`);
            console.log('        A push would be rejected. Merge or rebase first:');
            console.log(`        git pull --rebase origin ${branch}   # then re-run \`vant sync --push\``);
            return { success: false, error: 'diverged', ahead, behind };
        }
        if (ahead === 0) {
            console.log(`[Sync] REFUSED: 0 commit(s) to push, ${behind} behind origin/${branch}.`);
            console.log(`        Pull first (\`vant sync --pull --branch ${branch}\`), then push.`);
            return { success: false, error: 'nothing to push, behind remote', ahead, behind };
        }
        // (pass 246, issue #200) argv-routed push: branch is a data string,
        // never shell-interpolated (the PoC branch name injected a redirect
        // out of `git push origin poc;>.agent_tmp/pwn-marker;`).
        execFileSync('git', ['push', 'origin', branch], { stdio: 'pipe' });
        console.log(`[Sync] Pushed ${branch} successfully (${ahead} commit(s), ${behind} behind)`);
        return { success: true, changes: true, branch, ahead, behind };
    } catch (e) {
        console.log('[Sync] Push failed:', e.message);
        return { success: false, error: e.message };
    }
}

/**
 * Main
 */
function main() { _checkRead(); 
    // Use action parsed at top-level, or default to pull
    const message = args.slice(1).join(' ') || 'Vant update';
    
    let result;
    if (action === 'push') {
        result = push(message);
    } else if (action === 'pull') {
        result = pull();
    } else if (action === 'status') {
        // (Issue #168 QC) A failed status must be a failing exit, not a
        // swallowed error message string printed as "output" with exit 0.
        try {
            console.log(git(['status']));
            // (sync truth) `--status` showed no ahead/behind and no secret check,
            // so a tree whose push would be refused read as clean.
            const branch = resolveTargetBranch({ branch: branchFlag });
            fetchQuiet(branch);
            const ahead = localOnlyCommits(branch);
            const behind = remoteOnlyCommits(branch);
            const refNote = remoteRefExists(branch) ? '' : ` (origin/${branch} does not exist yet)`;
            console.log(`[Sync] ${branch}: ${ahead} ahead, ${behind} behind origin/${branch}${refNote}`);
            const findings = secretFindings(pathsToPublish(branch));
            if (findings.length) {
                console.log(describeSecretFindings(findings, { staged: false }));
                process.exitCode = 1;
            } else {
                console.log('[Sync] No secret material in the push set.');
            }
            const trackedEnv = trackedEnvFiles();
            if (trackedEnv.length) {
                console.log('[Sync] WARNING: ' + trackedEnv.join(', ') + ' is tracked in git - it was published. Rotate the keys it holds:');
                console.log('        VANT_TOKEN_SECRET, VANT_STORAGE_KEY, VANT_AUDIT_HEAD_SECRET.');
                process.exitCode = 1;
            }
        } catch (e) {
            // (0.8.6 memo §7 residual) On a non-git tree git's own diagnosis is
            // `fatal: not a git repository…`, but execFileSync's message keeps
            // only `Command failed: git status` on its first line, so the door
            // reported "git status failed" for the one condition that is not a
            // git failure at all. Name it; a genuine git error keeps the old
            // shape and the same exit.
            const raw = String((e && e.stderr) || '') + ' ' + String((e && e.message) || '');
            if (/not a git repository/i.test(raw)) {
                console.error('[Sync] not a git repository — `vant sync --status` needs a checkout (no .git at ' + process.cwd() + ')');
            } else {
                console.error('git status failed: ' + (((e && e.message) || '').split('\n')[0] || 'unknown'));
            }
            process.exit(1);
        }
    } else {
        console.log('Usage: vant sync [-h|--help] [-p|-r|-s]');
        process.exit(2);
    }
    // (pass 131) A sync that did not sync is a failure. push/pull return
    // {success:false} on missing config, protected-branch refusal, or git
    // errors — main() used to ignore that and exit 0, so scripts wrapping
    // `vant sync` saw success on a refused pull.
    if (result && result.success === false) process.exit(1);
}

main();