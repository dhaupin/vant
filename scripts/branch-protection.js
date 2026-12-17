#!/usr/bin/env node
/**
 * Branch protection, measured (vant#677).
 *
 * THE GAP, measured on this tree: every control in the security program is
 * downstream of "the merge gate actually blocks", and nothing in the tree
 * checked that. `.github/SECURITY.md` states the posture, `docs/operations/
 * release-signing.md` lists "repository protection is invisible in the tree -
 * owner to record", and `.github/CODEOWNERS` exists with a pin that it covers
 * the sensitive surface - but a repository where an admin can push a red
 * commit makes the crashtest fleet advisory, and no file said so out loud.
 *
 * THE RULE: ask the repository, once, and answer one verdict per property:
 * required status checks cover the wall and the crashtest fleet, at least one
 * approving review is required, a code owner must approve, force pushes are
 * off, history is linear, admin bypass is off, and the CODEOWNERS file the
 * reviews depend on is present. A property that is off exits 1 and is named.
 *
 *   node scripts/branch-protection.js --repo dhaupin/vant --branch main
 *   node scripts/branch-protection.js --from protection.json   # offline copy
 *   node scripts/branch-protection.js --json
 *
 * Exit 0: every property holds. Exit 1: at least one is off (named).
 * Exit 2: nothing was measured - no token, no readable answer, or an HTTP
 * error. An unmeasured gate is never a pass; that is the whole point.
 *
 * Token: GITHUB_TOKEN or GH_TOKEN with repository ADMIN read. Reading
 * protection needs admin, so CI's own `contents: read` token cannot do it:
 * this is an operator check and a scheduled job's credential, not a step the
 * ordinary `ci` job can run. `--from` exists for that reason - save the API
 * answer once and grade it anywhere.
 *
 * The token is never printed, and an error body is scrubbed before it is
 * shown: a failed request must not echo the credential into a log.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const DEFAULT_REQUIRED = ['ci', 'sweep', 'crashtest'];
const DEFAULT_BRANCH = 'main';
const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

function listOf(v) {
    if (Array.isArray(v)) return v;
    return v === undefined || v === null ? [] : [v];
}

/** The required contexts, from either the classic `contexts` or `checks`. */
function contextNames(protection) {
    const sc = protection && protection.required_status_checks;
    if (!sc) return [];
    const out = [];
    for (const c of listOf(sc.contexts)) out.push(String(c));
    for (const c of listOf(sc.checks)) if (c && c.context) out.push(String(c.context));
    return out;
}

/**
 * Which wanted check names are missing. A matrix job reports `sweep (1)`, so
 * the match is the name itself or the name followed by a space - never a
 * bare substring, or `ci` would be "covered" by `circleci`.
 */
function missingContexts(contexts, wanted) {
    const missing = [];
    for (const name of wanted) {
        const hit = contexts.some((c) => c === name || c.startsWith(name + ' '));
        if (!hit) missing.push(name);
    }
    return missing;
}

function enabledFlag(v) {
    // The classic API answers {enabled: bool} or null; null means "off".
    return Boolean(v && v.enabled === true);
}

/**
 * Grade one protection payload. Pure: the caller supplies the tree facts.
 * @returns {{rows: object[], findings: object[]}}
 */
function auditProtection(protection, opts = {}) {
    const wanted = opts.required || DEFAULT_REQUIRED;
    const rows = [];
    const add = (property, ok, detail) => rows.push({ property, verdict: ok ? 'OK' : 'OFF', detail });

    if (!protection || typeof protection !== 'object') {
        add('protection-readable', false, 'the answer is not a protection object');
        return { rows, findings: rows.filter((r) => r.verdict !== 'OK') };
    }

    const contexts = contextNames(protection);
    if (!contexts.length) {
        add('required-status-checks', false, 'no required status checks: every red check can merge');
    } else {
        const missing = missingContexts(contexts, wanted);
        add('required-status-checks', missing.length === 0,
            missing.length
                ? 'required checks do not cover: ' + missing.join(', ') + ' (have: ' + contexts.join(', ') + ')'
                : 'covers ' + wanted.join(', '));
    }

    const reviews = protection.required_pull_request_reviews;
    const count = Number(reviews && reviews.required_approving_review_count);
    add('required-reviews', Number.isFinite(count) && count >= 1,
        Number.isFinite(count) && count >= 1
            ? count + ' approving review(s) required'
            : 'no approving review is required');

    add('code-owner-review', Boolean(reviews && reviews.require_code_owner_reviews === true),
        reviews && reviews.require_code_owner_reviews === true
            ? 'a code owner must approve'
            : 'require_code_owner_reviews is off, so .github/CODEOWNERS does not gate a merge');

    add('force-push', !enabledFlag(protection.allow_force_pushes),
        enabledFlag(protection.allow_force_pushes)
            ? 'force pushes are allowed: history can be rewritten under a review'
            : 'force pushes are refused');

    add('linear-history', enabledFlag(protection.required_linear_history),
        enabledFlag(protection.required_linear_history)
            ? 'history is linear'
            : 'linear history is off: a merge commit can carry unreviewed bytes');

    // An admin bypass is allowed only when the operator states the exception.
    // There is no "silently fine" answer here: the default is a finding.
    const admins = enabledFlag(protection.enforce_admins);
    add('admin-bypass', admins || opts.allowAdminBypass === true,
        admins ? 'enforce_admins is on'
            : opts.allowAdminBypass === true
                ? 'admin bypass is allowed by a stated exception'
                : 'enforce_admins is off: an admin can push past every check');

    const codeowners = opts.codeowners !== false;
    add('codeowners-file', codeowners,
        codeowners ? 'a CODEOWNERS file is present' : 'no CODEOWNERS file at any known path');

    return { rows, findings: rows.filter((r) => r.verdict !== 'OK') };
}

function hasCodeowners(root) {
    return CODEOWNERS_PATHS.some((rel) => {
        try { return fs.statSync(path.join(root, rel)).isFile(); } catch (e) { return false; }
    });
}

/** Scrub a credential out of anything shown or thrown. */
function redact(text, token) {
    const s = String(text === undefined || text === null ? '' : text);
    return token ? s.split(token).join('***') : s;
}

function fetchProtection(repo, branch, token) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: 'api.github.com',
            path: '/repos/' + repo + '/branches/' + encodeURIComponent(branch) + '/protection',
            method: 'GET',
            headers: {
                Authorization: 'Bearer ' + token,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'vant-branch-protection'
            },
            timeout: 15000
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    return reject(new Error('protection: HTTP ' + res.statusCode + ' ' + body.slice(0, 120)));
                }
                try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('protection: unparseable body')); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('protection: request timed out')));
        req.on('error', reject);
        req.end();
    });
}

function argOf(argv, name, fallback) {
    const at = argv.indexOf(name);
    return at !== -1 && argv[at + 1] ? argv[at + 1] : fallback;
}

function humanLines(repo, branch, result) {
    const lines = ['branch protection: ' + repo + ' @ ' + branch];
    for (const r of result.rows) {
        lines.push('  ' + (r.verdict === 'OK' ? 'OK   ' : 'OFF  ') + ' ' + r.property.padEnd(24) + ' ' + r.detail);
    }
    lines.push(result.findings.length
        ? '  ' + result.findings.length + ' property/properties off: the merge gate does not block what the model assumes'
        : '  every property holds');
    return lines;
}

/**
 * One run, one exit code. `deps.fetchProtection` is the test seam: a pin can
 * make the request fail without a socket, and must still see exit 2 and no
 * credential in the output.
 */
async function run(argv, env = process.env, deps = {}) {
    const out = [];
    const err = [];
    const say = (s) => out.push(String(s));
    const warn = (s) => err.push(String(s));
    const repo = argOf(argv, '--repo', env.GITHUB_REPOSITORY || 'dhaupin/vant');
    const branch = argOf(argv, '--branch', DEFAULT_BRANCH);
    const from = argOf(argv, '--from', null);
    const asJson = argv.includes('--json');
    const requiredArg = argOf(argv, '--required', null);
    const required = requiredArg ? requiredArg.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_REQUIRED;
    const root = argOf(argv, '--root', process.cwd());
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;

    let protection;
    if (from) {
        try {
            protection = JSON.parse(fs.readFileSync(from, 'utf8'));
        } catch (e) {
            warn('branch-protection: cannot read ' + from + ' (' + redact(e.message, token) + ') - nothing measured (not a pass)');
            return { exitCode: 2, out, err };
        }
    } else {
        if (!token) {
            warn('branch-protection: no GITHUB_TOKEN/GH_TOKEN - nothing measured (not a pass). Reading protection needs an admin token; use --from with a saved answer offline.');
            return { exitCode: 2, out, err };
        }
        const fetchFn = deps.fetchProtection || fetchProtection;
        try {
            protection = await fetchFn(repo, branch, token);
        } catch (e) {
            warn('branch-protection: ' + redact(e && e.message ? e.message : e, token));
            return { exitCode: 2, out, err };
        }
    }

    const result = auditProtection(protection, {
        required,
        codeowners: hasCodeowners(root),
        allowAdminBypass: argv.includes('--allow-admin-bypass')
    });

    if (asJson) {
        say(JSON.stringify({
            repo,
            branch,
            measured: true,
            ok: result.findings.length === 0,
            required,
            rows: result.rows,
            findings: result.findings.map((f) => f.property)
        }));
    } else {
        for (const line of humanLines(repo, branch, result)) say(line);
    }
    return { exitCode: result.findings.length ? 1 : 0, out, err };
}

async function main(argv, env) {
    const result = await run(argv, env);
    for (const s of result.out) console.log(s);
    for (const s of result.err) console.error(s);
    process.exit(result.exitCode);
}

if (require.main === module) {
    main(process.argv.slice(2), process.env).catch((e) => {
        console.error('branch-protection: ' + (e && e.message ? e.message : e));
        process.exit(2);
    });
}

module.exports = {
    DEFAULT_REQUIRED,
    contextNames,
    missingContexts,
    auditProtection,
    hasCodeowners,
    redact,
    run
};
