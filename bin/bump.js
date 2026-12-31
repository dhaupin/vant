#!/usr/bin/env node
/**
 * Vant Bump - Version bump and tag release
 * Updates version in package.json, commits it, and creates git tag
 *
 * Usage: vant bump [major|minor|patch]
 */

const vaf = require("../lib/vaf");

// -h/--help
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log("Usage: vant bump <major|minor|patch> [--yes]");
    console.log("       vant bump -M|--major | -m|--minor | -p|--patch [--yes]");
    console.log("  An explicit bump type plus --yes is required to apply.");
    console.log("  Without --yes, prints the version it would bump and changes nothing.");
    process.exit(0);
}
/**
 * Vant Version Bump
 * Bump version and tag
 * 
 * Usage: vant bump [-h|--help] [-p|--patch|-m|--minor|-M|--major]
 *   (the flags are aliases for the positional type; --yes still gates the write)
 */

const { execFileSync } = require('child_process');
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
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'bump-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'bump-cli' }); }
const path = require('path');

const PACKAGE_JSON = 'package.json';
const DEFAULT_BUMP = 'patch';

/**
 * Get current version from package.json
 */
function getVersion() {
    if (!fs.existsSync(PACKAGE_JSON)) {
        console.error('vant bump: package.json not found in ' + process.cwd() + '.');
        console.error('Run this command from the repository root, then retry.');
        process.exit(1);
    }
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
    return pkg.version;
}

/**
 * Parse version string
 */
function parseVersion(version) {
    const [major, minor, patch] = version.split('.');
    return { major: parseInt(major), minor: parseInt(minor), patch: parseInt(patch) };
}

/**
 * Format version
 */
function formatVersion(v) {
    return `${v.major}.${v.minor}.${v.patch}`;
}

/**
 * Bump version
 */
function bump(type = DEFAULT_BUMP) {
    vaf.check(type, {type: "string", name: "type", maxLength: 10});
    const current = getVersion();
    const v = parseVersion(current);
    
    if (type === 'major') {
        v.major++;
        v.minor = 0;
        v.patch = 0;
    } else if (type === 'minor') {
        v.minor++;
        v.patch = 0;
    } else if (type === 'patch') {
        v.patch++;
    } else {
        throw new Error('Unknown bump type: ' + type);
    }
    
    return formatVersion(v);
}

/**
 * Update package.json
 */
function updatePackageJson(version) {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
    pkg.version = version;
    // (T1033) package.json is the file whose truncation bricks the repo: a
    // kill between writeFileSync's open('w') and its write leaves it EMPTY, and
    // every require, npm script and gate then fails on a parse error. The
    // atomic primitive (temp + fsync + rename) leaves the OLD file on a kill.
    require('../lib/primitives').atomicWriteFile(PACKAGE_JSON, JSON.stringify(pkg, null, 2) + '\n');
}

/**
 * Commit the version change before the tag points at it.
 */
function commitVersion(version) {
    try {
        execFileSync('git', ['add', PACKAGE_JSON], { stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', `release: v${version}`, '--', PACKAGE_JSON], { stdio: 'pipe' });
        console.log(`[Bump] Committed version ${version}`);
        return true;
    } catch (e) {
        const detail = e.stderr ? String(e.stderr).trim().split('\n')[0] : e.message;
        console.error(`[Bump] Commit failed: ${detail}`);
        return false;
    }
}

/**
 * Create git tag
 */
function tag(version) {
    try {
        // (pass 246, issue #200) argv-routed tag: the version string rides
        // as data, never shell interpolation.
        execFileSync('git', ['tag', '-a', `v${version}`, '-m', `Release v${version}`], { stdio: 'pipe' });
        console.log(`[Bump] Created tag v${version}`);
        return true;
    } catch (e) {
        console.log(`[Bump] Tag failed: ${e.message}`);
        return false;
    }
}

/**
 * Main
 * SAFETY: bare invocation mutates nothing. A release must explicitly name
 * the bump type AND pass --yes. (Previously `node bin/bump.js` with no args
 * silently bumped the version and created a git tag - this once fired from
 * CI's binary smoke test and bumped the repo to 0.8.12.)
 */
const TYPE_FLAGS = { '-p': 'patch', '--patch': 'patch', '-m': 'minor', '--minor': 'minor', '-M': 'major', '--major': 'major' };

function main() { _checkRead();
    const argv = process.argv.slice(2);
    const positional = argv.filter(a => !a.startsWith('-'));
    const bumpType = argv.map(a => Object.prototype.hasOwnProperty.call(TYPE_FLAGS, a) ? TYPE_FLAGS[a] : undefined).find(Boolean)
        || positional.find(a => ['major', 'minor', 'patch'].includes(a));
    const confirmed = argv.includes('--yes');

    if (!bumpType) {
        console.log('Usage: vant bump <major|minor|patch> [--yes]   (-M/--major, -m/--minor, -p/--patch)');
        console.log('  (no changes made - an explicit bump type is required)');
        process.exitCode = 2;
        return;
    }
    if (!confirmed) {
        console.log(`[Bump] Would bump version (${bumpType}). Re-run with --yes to apply.`);
        return;
    }

    const current = getVersion();
    const newVersion = bump(bumpType);

    console.log(`[Bump] ${current} → ${newVersion}`);

    // Only update if different
    if (newVersion !== current) {
        // (1b) write path gates on write capability (main() already checked read)
        _checkWrite();
        updatePackageJson(newVersion);

        if (!commitVersion(newVersion)) {
            process.exitCode = 1;
            return;
        }
        if (!tag(newVersion)) {
            process.exitCode = 1;
            return;
        }

        console.log(`\n[Bump] Version ${newVersion} set!\n`);
        console.log('Next: git push && git push --tags');
    }
}

main();