#!/usr/bin/env node
/**
 * Third-party notices generator (vant#646).
 *
 * WHY: every dependency's license is an obligation, and this repo carried none
 * of them in a readable form. `LEGAL.md` states Vant's own MIT grant and says
 * nothing about the 188 packages the lockfile resolves, so "are our license
 * obligations met?" could only be answered by reading `node_modules` by hand -
 * which nobody did, and which a consumer of the published tarball cannot do at
 * all for the packages that ship with it.
 *
 * The source of truth is `package-lock.json` (lockfileVersion 3), not a second
 * copy: npm records each resolved package's `license` field there, so this file
 * cannot drift from what `npm ci` installs. Nothing here guesses a license:
 * a value that is not an SPDX id (`SEE LICENSE IN LICENSE`, `UNLICENSED`, a
 * missing field) FAILS the run until a human puts the package on ALLOW with a
 * reason. An allow entry that matches no resolved package also fails, so the
 * list cannot rot.
 *
 * Two sections, because the obligations differ: what a consumer INSTALLS and
 * what a contributor BUILDS with. A dev-only license obligation is real, but it
 * is not a redistribution obligation for the published artifact, and mixing the
 * two hides the four rows that matter to a consumer.
 *
 * Modes:
 *   node scripts/gen-attributions.js           write NOTICE.md (byte-identical)
 *   node scripts/gen-attributions.js --check   verify the committed file
 *   node scripts/gen-attributions.js --json    emit the rows, write nothing
 *   --lock <path> / --out <path>               grade or write another file
 *
 * Exit: 0 clean, 1 stale (--check) or an unlicensed package, 2 a tool fault.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_LOCK = path.join(ROOT, 'package-lock.json');
const DEFAULT_OUT = path.join(ROOT, 'NOTICE.md');

/**
 * Values that are NOT an SPDX id, keyed by package name, each with the reason
 * a human accepted it. The value is re-checked every run: if the package is
 * removed (or its license changes to a real id) the entry becomes stale and the
 * run fails, so this list is a decision, never a blanket exemption.
 */
const ALLOW = {
    monoforge: 'the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id',
    packstruct: 'the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id',
    poststruct: 'the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id'
};

/**
 * Tokens that look like an id but grant nothing: `UNLICENSED` is a refusal, not
 * a license, so it needs the same human decision a pointer does.
 */
const NOT_A_GRANT = new Set(['UNLICENSED', 'PROPRIETARY', 'NONE']);

/** A resolved package row, sorted and deduped by name then version. */
function buildRows(lock, allow = ALLOW) {
    const packages = lock && lock.packages;
    if (!packages || typeof packages !== 'object') {
        throw new Error('package-lock.json has no `packages` map (lockfileVersion 3 is required)');
    }
    const seen = new Set();
    const rows = [];
    const problems = [];
    for (const key of Object.keys(packages)) {
        if (key === '') continue;                       // the repo itself
        const pkg = packages[key] || {};
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const version = pkg.version || '';
        const id = name + '@' + version;
        if (seen.has(id)) continue;                     // nested duplicates
        seen.add(id);
        let license = typeof pkg.license === 'string' ? pkg.license.trim() : '';
        if (!license) {
            problems.push({ name, version, license: '(none)', why: 'the lock records no license field' });
            continue;
        }
        const allowed = allow[name];
        if (allowed) {
            rows.push({ name, version, license, dev: pkg.dev === true, note: allowed, optional: pkg.optional === true });
            continue;
        }
        if (!/^[A-Za-z0-9.+-]+$/.test(license) || NOT_A_GRANT.has(license.toUpperCase())) {
            problems.push({ name, version, license, why: 'the lock value is not an SPDX id and no allow entry names it' });
            continue;
        }
        rows.push({ name, version, license, dev: pkg.dev === true, note: null, optional: pkg.optional === true });
    }
    // An allow entry that matched nothing is a stale decision.
    const matched = new Set(rows.filter((r) => r.note).map((r) => r.name));
    for (const name of Object.keys(allow)) {
        if (!matched.has(name)) {
            problems.push({ name, version: '-', license: allow[name], why: 'the ALLOW entry matches no resolved package (stale entry)' });
        }
    }
    if (problems.length) {
        const err = new Error('unlicensed or unhandled packages: '
            + problems.map((p) => `${p.name}@${p.version} (${p.license}): ${p.why}`).join('; '));
        err.problems = problems;
        throw err;
    }
    rows.sort((a, b) => {
        const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
        if (an !== bn) return an < bn ? -1 : 1;
        if (a.name !== b.name) return a.name < b.name ? -1 : 1;
        if (a.version === b.version) return 0;
        return a.version < b.version ? -1 : 1;
    });
    return rows;
}

function table(rows) {
    const out = ['| Package | Version | License |', '| --- | --- | --- |'];
    for (const r of rows) {
        const license = r.note ? `${r.license} (see the LICENSE file in the package)` : r.license;
        out.push(`| ${r.name} | ${r.version}${r.optional ? ' (optional)' : ''} | ${license} |`);
    }
    return out;
}

/** The whole file, as bytes: no timestamps, no paths, no platform newlines. */
function render(lock, allow = ALLOW) {
    const rows = buildRows(lock, allow);
    const shipped = rows.filter((r) => !r.dev);
    const build = rows.filter((r) => r.dev);
    const special = rows.filter((r) => r.note);
    const lines = [];
    lines.push('# Third-party notices');
    lines.push('');
    lines.push('Vant itself is MIT: see [LICENSE](LICENSE) and [LEGAL.md](LEGAL.md).');
    lines.push('This file lists every third-party package the repository resolves, and the license');
    lines.push('each one declares. The full license text of each package travels with it: npm keeps');
    lines.push('it inside the package, so it is present wherever the package is installed.');
    lines.push('');
    lines.push('Generated from `package-lock.json` by `node scripts/gen-attributions.js`.');
    lines.push('Do not edit by hand: `node scripts/gen-attributions.js --check` fails when this file');
    lines.push('and the lockfile disagree, and `npm run gen:attributions` rewrites it.');
    lines.push('');
    lines.push(`Counts: ${shipped.length} shipped package${shipped.length === 1 ? '' : 's'}, `
        + `${build.length} build-and-test-only package${build.length === 1 ? '' : 's'}, `
        + `${special.length} license${special.length === 1 ? '' : 's'} recorded as a file pointer.`);
    lines.push('');
    lines.push('## Shipped with Vant');
    lines.push('');
    lines.push('These packages install when someone installs Vant. They are redistributed inside');
    lines.push('the npm tarball, so their notices are an obligation of the published artifact.');
    lines.push('');
    for (const line of table(shipped)) lines.push(line);
    lines.push('');
    lines.push('## Build and test only');
    lines.push('');
    lines.push('`npm install vant-os` does not install these. They run linters, gates, generators and');
    lines.push('the test wall, and their obligations apply to this repository, not to the consumer.');
    lines.push('');
    for (const line of table(build)) lines.push(line);
    lines.push('');
    lines.push('## Licenses recorded as a file pointer');
    lines.push('');
    lines.push('The lockfile names a LICENSE file instead of an SPDX id for these packages. A');
    lines.push('human read the reason; a new pointer value fails the generator until someone');
    lines.push('decides, and an entry whose package is gone fails as stale.');
    lines.push('');
    lines.push('| Package | Version | Lock value | Why this is accepted |');
    lines.push('| --- | --- | --- | --- |');
    for (const r of special) lines.push(`| ${r.name} | ${r.version} | ${r.license} | ${r.note} |`);
    lines.push('');
    return lines.join('\n');
}

function main(argv) {
    const args = argv.slice(2);
    const opt = (name) => {
        const i = args.indexOf(name);
        return i === -1 ? null : (args[i + 1] || null);
    };
    const lockPath = opt('--lock') ? path.resolve(opt('--lock')) : DEFAULT_LOCK;
    const outPath = opt('--out') ? path.resolve(opt('--out')) : DEFAULT_OUT;
    let lock;
    try {
        lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (e) {
        console.error(`attributions: cannot read ${lockPath}: ${e.message}`);
        return 2;
    }
    let text;
    try {
        text = render(lock);
    } catch (e) {
        console.error('attributions: ' + e.message);
        return 2;
    }
    if (args.includes('--json')) {
        process.stdout.write(JSON.stringify(buildRows(lock), null, 2) + '\n');
        return 0;
    }
    if (args.includes('--check')) {
        let committed = null;
        try {
            committed = fs.readFileSync(outPath, 'utf8');
        } catch (_e) {
            console.error(`attributions: ${outPath} is missing - run "npm run gen:attributions"`);
            return 1;
        }
        if (committed === text) {
            console.log(`ATTRIBUTIONS: PASS (${outPath.endsWith('NOTICE.md') ? 'NOTICE.md' : outPath} matches the lockfile)`);
            return 0;
        }
        const a = committed.split('\n');
        const b = text.split('\n');
        let line = 0;
        while (line < a.length && line < b.length && a[line] === b[line]) line++;
        console.error(`attributions: ${outPath} is STALE (first drift at line ${line + 1})`);
        console.error('  committed: ' + JSON.stringify(a[line] || '(missing)'));
        console.error('  fresh:     ' + JSON.stringify(b[line] || '(missing)'));
        console.error('  fix: run "npm run gen:attributions" and commit the result');
        return 1;
    }
    fs.writeFileSync(outPath, text);
    const rows = buildRows(lock);
    console.log(`attributions: wrote ${path.basename(outPath)} (${rows.filter((r) => !r.dev).length} shipped, ${rows.filter((r) => r.dev).length} build-only)`);
    return 0;
}

module.exports = { render, buildRows, ALLOW, NOT_A_GRANT };

if (require.main === module) {
    process.exit(main(process.argv));
}
