'use strict';
/**
 * The Node.js support policy (vant#645).
 *
 * THE DEFECT. `engines.node` was `>=20.19.0`: a floor with no ceiling and no
 * EOL discipline. A user on Node 26 (the Active LTS since 2026-10-28) or on an
 * EOL odd line installed cleanly, ran a runtime this tree never tested, and
 * nothing said so. CI has three node points (the floor 20.19, the `ci`/`sweep`
 * line 22, the ceiling 24), but the published range did not name the ceiling
 * and no runtime surface compared the caller's version with the tested set.
 *
 * THE POLICY, in one place. Dates follow the Node.js release schedule
 * (nodejs.org/en/about/previous-releases, checked 2026-12-12):
 *
 *   line   upstream                 ends        this tree
 *   20.x   End-of-Life              2026-04-30  admitted compatibility floor,
 *                                              no upstream fixes (warns)
 *   21.x   End-of-Life              2024-06-01  never supported (odd)
 *   22.x   Maintenance LTS          2027-04-30  supported, tested
 *   23.x   End-of-Life              2025-06-01  never supported (odd)
 *   24.x   Maintenance LTS          2028-04-30  supported, tested ceiling
 *   25.x   End-of-Life              2026-06-01  never supported (odd)
 *   26.x   Active LTS               2029-04-30  NEWER THAN TESTED (warns)
 *
 * `engines.node` is the ADMISSION range: `>=20.19.0 <25.0.0`. The floor is
 * 20.19 because the code needs `require(esm)` (unflagged from 20.19) and
 * `zlib.crc32` (from 20.15); it is kept admitted so an existing install can
 * still upgrade, but it is EOL and gets no fixes. The ceiling is exclusive at
 * 25: 26 is upstream's Active LTS and this tree has not run the suite there,
 * so it is warned about rather than silently claimed.
 *
 * THE WARNING IS A WARNING. A newer-than-tested major returns `warn` and never
 * fails the process: the operator may be trying the next LTS on purpose.
 * Below the floor is a `fail` (the code cannot run there); an unparsable
 * version is `unknown`, which is not a pass either.
 *
 * WHERE IT RUNS. `bin/doctor.js` prints one `node:` line and carries the
 * verdict in its `--json` body; `tests/node-support.test.js` pins the policy,
 * the workflow matrix, the docs page and the doctor wiring against each other.
 */

const POLICY = Object.freeze({
    /** The lowest admitted version. A floor, not a supported line. */
    floor: '20.19.0',
    /** The first major the tree no longer admits (engines is exclusive). */
    ceiling: 25,
    /** The one admission range, and the string package.json must carry. */
    engines: '>=20.19.0 <25.0.0',
    /** Majors with a CI job in .github/workflows/test.yml. */
    tested: Object.freeze([22, 24]),
    /** Upstream end-of-life dates for lines this tree has an opinion about. */
    eol: Object.freeze({
        20: '2026-04-30',
        21: '2024-06-01',
        23: '2025-06-01',
        25: '2026-06-01'
    }),
    /** End-of-life dates for the supported LTS lines. */
    ltsEol: Object.freeze({
        22: '2027-04-30',
        24: '2028-04-30'
    }),
    /** Upstream's Active LTS. Not tested here, so it warns. */
    currentLts: Object.freeze({ major: 26, eol: '2029-04-30' })
});

/** Parse a plain semver-ish node version (`24.22.1`, `v22.0.0-rc.1`). */
function parse(version) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version === undefined ? '' : version).trim());
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Does `engines.node` admit this version? The pin uses this to prove the
 * published range and the policy agree at both ends.
 * @param {string} version
 * @returns {boolean}
 */
function admits(version) {
    const v = parse(version);
    if (!v) return false;
    if (v.major < 20) return false;
    if (v.major === 20 && v.minor < 19) return false;
    if (v.major >= POLICY.ceiling) return false;
    return true;
}

/**
 * Grade the running (or given) node against the policy.
 *
 * @param {string} [version] default: process.versions.node
 * @returns {{version:string, major:number|null, status:'ok'|'warn'|'fail'|'unknown',
 *            ok:boolean, line:string|null, message:string}}
 *   `ok` is the clean-pass bit; `status` carries the severity the caller
 *   should show. Only `fail` should change an exit code.
 */
function check(version = process.versions.node) {
    const raw = String(version === undefined ? '' : version);
    const v = parse(raw);
    if (!v) {
        return {
            version: raw, major: null, status: 'unknown', ok: false, line: null,
            message: 'the node version "' + raw + '" could not be parsed; the support policy cannot grade it.'
        };
    }
    const major = v.major;
    if (major < 20 || (major === 20 && v.minor < 19)) {
        return {
            version: raw, major, status: 'fail', ok: false, line: String(major),
            message: 'node ' + raw + ' is below the declared floor ' + POLICY.floor
                + ' (engines ' + POLICY.engines + '): the code needs require(esm) (20.19) and zlib.crc32 (20.15).'
        };
    }
    if (major >= POLICY.ceiling) {
        const lts = major === POLICY.currentLts.major ? ' (upstream Active LTS)' : '';
        const odd = major % 2 === 1 ? ' It is also an odd, non-LTS line.' : '';
        return {
            version: raw, major, status: 'warn', ok: false, line: String(major),
            message: 'node ' + raw + ' is newer than the tested ceiling ' + POLICY.tested[POLICY.tested.length - 1]
                + lts + ': this tree has not run its suite there.' + odd
                + ' Run 22 or 24 for support; the warning is not a failure.'
        };
    }
    if (major % 2 === 1) {
        return {
            version: raw, major, status: 'warn', ok: false, line: String(major),
            message: 'node ' + raw + ' is an odd (non-LTS) line; it was never supported and upstream has ended it'
                + (POLICY.eol[major] ? ' (' + POLICY.eol[major] + ')' : '') + '. Run 22 or 24.'
        };
    }
    if (POLICY.eol[major]) {
        return {
            version: raw, major, status: 'warn', ok: false, line: String(major),
            message: 'node ' + raw + ' is on an End-of-Life line (ended ' + POLICY.eol[major]
                + '): admitted as a compatibility floor, and upstream ships no security fixes for it. Run 22 or 24.'
        };
    }
    if (POLICY.tested.indexOf(major) !== -1) {
        return {
            version: raw, major, status: 'ok', ok: true, line: String(major),
            message: 'node ' + raw + ' is on a tested LTS line (' + POLICY.tested.join(', ') + ').'
        };
    }
    return {
        version: raw, major, status: 'warn', ok: false, line: String(major),
        message: 'node ' + raw + ' is not on a tested line (' + POLICY.tested.join(', ') + '); the support policy does not cover it.'
    };
}

/** Should the caller's exit code change? Only a below-floor version does. */
function fails(version) {
    return check(version).status === 'fail';
}

module.exports = { POLICY, parse, admits, check, fails };
