/**
 * Is remote sync configured? (T1051)
 *
 * `vant sync pull` needs BOTH halves - the brain repo (GITHUB_REPO in
 * config.ini) and a token (GITHUB_TOKEN) - and answers a refusal when either is
 * absent. Any surface that ADVISES the command has to ask the door's own
 * resolver, or it sends a first-runner to a refusal: `vant start` printed
 * 'Run "vant sync pull" manually when ready' on every fresh install.
 *
 * The resolution is `bin/sync.js`'s, moved here so there is ONE answer: a
 * cwd-relative config.ini (CONFIG_PATH override) parsed line by line, plus the
 * GITHUB_TOKEN environment variable. The config layer never parses config.ini
 * (it loads vant.config.js + VANT_* env), so asking it would answer null for a
 * repo the door happily reads - and promising a command that then refuses is the
 * defect this module exists to prevent.
 */
const path = require('path');
const { readFileSync } = require('./primitives');

/** Parse the cwd-relative config.ini the sync door reads. */
function readIniConfig(configPath) {
    const out = {};
    let content;
    try {
        content = readFileSync(configPath || process.env.CONFIG_PATH || 'config.ini', 'utf8');
    } catch (e) {
        return out;              // absent (ENOENT) or unreadable: not configured
    }
    for (const line of String(content).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
        const idx = trimmed.indexOf('=');
        out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
    return out;
}

/** The halves sync needs, named the way the operator can fix them. */
function syncConfigured(opts = {}) {
    const ini = readIniConfig(opts.configPath);
    const repo = ini.GITHUB_REPO || null;
    const token = process.env.GITHUB_TOKEN || null;
    const missing = [];
    if (!repo) missing.push('GITHUB_REPO in ' + path.basename(opts.configPath || process.env.CONFIG_PATH || 'config.ini'));
    if (!token) missing.push('GITHUB_TOKEN in .env');
    return { ready: missing.length === 0, missing, repo };
}

module.exports = { syncConfigured, readIniConfig };
