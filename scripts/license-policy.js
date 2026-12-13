#!/usr/bin/env node
/**
 * License policy gate (vant#670).
 *
 * WHY: two generators already read the lockfile (`scripts/sbom.js` and
 * `scripts/gen-attributions.js`), but both answer "WHAT is installed", never
 * "is that allowed". A copyleft package that arrives transitively is therefore
 * a surprise at review time, not a PR failure. This gate is the decision half:
 * it grades every resolved package's license against a written policy and
 * refuses the classes the policy does not allow.
 *
 * WHAT IT READS: the committed CycloneDX SBOM
 * (`.github/sbom/vant-os.cdx.json`) by default, or a lockfile with `--lock`.
 * The SBOM is generated from the lockfile, so both inputs carry the same
 * licenses; `--lock` exists because a dependency change makes the SBOM stale
 * for a moment and the policy question should not wait for a regen.
 *
 * THE POLICY (`labs/licenses.json`): each class lists its SPDX ids and says WHY
 * the boundary sits there; `allowedClasses` names the classes that pass; an
 * `exception` agrees a specific license (class-wide) or one package@license,
 * and must carry a written reason. An exception that matches nothing fails as
 * stale, exactly like the attributions ALLOW list, so the list cannot rot.
 *
 * FAIL-CLOSED: an id no class names is `unknown` and refused; an unreadable or
 * self-contradictory policy is a tool fault (exit 2), never a pass.
 *
 * Modes:
 *   node scripts/license-policy.js                    grade the committed SBOM
 *   node scripts/license-policy.js --lock <path>      grade a lockfile instead
 *   node scripts/license-policy.js --sbom <path>      grade another SBOM
 *   node scripts/license-policy.js --policy <path>    apply another policy
 *   node scripts/license-policy.js --json             the report as JSON
 *
 * Exit: 0 allowed, 1 a disallowed license or a stale exception, 2 a tool fault.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SBOM = path.join(ROOT, '.github', 'sbom', 'vant-os.cdx.json');
const DEFAULT_POLICY = path.join(ROOT, 'labs', 'licenses.json');

/** The minimum a written reason must say: a word is not a decision. */
const MIN_WHY = 20;

/**
 * Ids the policy files use, so a typo in a class list is a tool fault. A
 * license may still appear in the SBOM without being listed: it grades
 * `unknown`, which is refused unless an exception names it.
 */
const KNOWN_CLASSES = ['permissive', 'weak-copyleft', 'strong-copyleft', 'unknown'];

/** Strip the SPDX suffix that does not change the obligation class. */
function baseId(id) {
    return String(id || '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\+$/, '')
        .replace(/-(only|or-later)$/i, '');
}

/** Read a policy and refuse the shapes that could hide a decision. */
function loadPolicy(file) {
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        const err = new Error('cannot read the policy at ' + file + ': ' + e.message);
        err.code = 2;
        throw err;
    }
    const faults = [];
    if (!raw || typeof raw !== 'object') faults.push('the policy is not an object');
    if (raw && raw.version !== 1) faults.push('`version` must be 1');
    if (raw && (typeof raw.reviewed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.reviewed))) {
        faults.push('`reviewed` must be an ISO date (YYYY-MM-DD)');
    }
    const classes = (raw && raw.classes) || {};
    const seenId = new Map();
    for (const name of Object.keys(classes)) {
        if (!KNOWN_CLASSES.includes(name)) faults.push('class `' + name + '` is not one of ' + KNOWN_CLASSES.join(', '));
        const def = classes[name] || {};
        if (name !== 'unknown') {
            if (typeof def.why !== 'string' || def.why.trim().length < MIN_WHY) {
                faults.push('class `' + name + '` needs a `why` of at least ' + MIN_WHY + ' characters');
            }
            if (!Array.isArray(def.spdx) || def.spdx.length === 0) faults.push('class `' + name + '` needs a non-empty `spdx` list');
        }
        for (const id of Array.isArray(def.spdx) ? def.spdx : []) {
            const key = baseId(id).toLowerCase();
            if (seenId.has(key) && seenId.get(key) !== name) {
                faults.push('`' + id + '` is listed in both `' + seenId.get(key) + '` and `' + name + '`');
            }
            seenId.set(key, name);
        }
    }
    for (const name of KNOWN_CLASSES) {
        if (!classes[name] && name !== 'unknown') faults.push('class `' + name + '` is missing');
    }
    const allowed = (raw && raw.allowedClasses) || [];
    if (!Array.isArray(allowed) || allowed.length === 0) faults.push('`allowedClasses` needs at least one class');
    for (const name of allowed) {
        if (!KNOWN_CLASSES.includes(name)) faults.push('`allowedClasses` names an unknown class `' + name + '`');
    }
    const exceptions = (raw && raw.exceptions) || [];
    if (!Array.isArray(exceptions)) faults.push('`exceptions` must be an array');
    for (const ex of Array.isArray(exceptions) ? exceptions : []) {
        if (!ex || typeof ex !== 'object') { faults.push('an exception is not an object'); continue; }
        if (!ex.package && !ex.license) faults.push('an exception names neither a `package` nor a `license`');
        if (typeof ex.why !== 'string' || ex.why.trim().length < MIN_WHY) {
            faults.push('exception `' + (ex.package || ex.license) + '` needs a `why` of at least ' + MIN_WHY + ' characters');
        }
    }
    if (faults.length) {
        const err = new Error('the policy at ' + file + ' cannot be applied: ' + faults.join('; '));
        err.code = 2;
        err.faults = faults;
        throw err;
    }
    const byBase = new Map();
    for (const name of Object.keys(classes)) {
        for (const id of classes[name].spdx || []) byBase.set(baseId(id).toLowerCase(), name);
    }
    return { raw, allowed, exceptions, byBase, file };
}

/** The class of one atomic id; `unknown` when no class names it. */
function classOf(policy, id) {
    const name = policy.byBase.get(baseId(id).toLowerCase());
    return name || 'unknown';
}

/**
 * Grade one license value. An SPDX expression is graded by its own logic:
 * `A OR B` passes when EITHER alternative does (the consumer may choose),
 * `A AND B` needs BOTH (every obligation applies). Parentheses are stripped;
 * the tree does not use nested expressions, and a nested one degrades to the
 * stricter token, never the looser.
 */
function gradeExpression(policy, value) {
    const text = String(value || '').trim().replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return { ok: false, class: 'unknown', atoms: [] };
    const orParts = text.split(/\s+OR\s+/i).map((s) => s.trim()).filter(Boolean);
    if (orParts.length > 1) {
        const graded = orParts.map((part) => gradeExpression(policy, part));
        const best = graded.find((g) => g.ok);
        const atoms = graded.flatMap((g) => g.atoms);
        return { ok: !!best, class: best ? best.class : graded[0].class, atoms };
    }
    const andParts = text.split(/\s+AND\s+/i).map((s) => s.trim()).filter(Boolean);
    if (andParts.length > 1) {
        const graded = andParts.map((part) => gradeExpression(policy, part));
        const bad = graded.find((g) => !g.ok);
        const atoms = graded.flatMap((g) => g.atoms);
        return { ok: !bad, class: bad ? bad.class : graded[0].class, atoms };
    }
    const cls = classOf(policy, text);
    const ok = policy.allowed.includes(cls);
    return { ok, class: cls, atoms: [{ id: text, class: cls, ok }] };
}

/** Does a written exception cover this package and license? */
function excepted(policy, pkg, expression) {
    const atoms = gradeExpression(policy, expression).atoms;
    for (const ex of policy.exceptions) {
        if (ex.package && ex.package !== pkg) continue;
        const exId = ex.license ? baseId(ex.license).toLowerCase() : null;
        if (!exId) continue;
        if (atoms.some((a) => baseId(a.id).toLowerCase() === exId)) return ex;
        // A NOASSERTION exception agrees a POINTER, and the two sources spell a
        // pointer differently: the SBOM says NOASSERTION, the lock echoes the
        // file text ("SEE LICENSE IN LICENSE"). Both mean "no SPDX id here",
        // which is the one class this exception covers.
        if (exId === 'noassertion' && atoms.some((a) => a.class === 'unknown')) return ex;
    }
    return null;
}

/** Components from a CycloneDX document: one row per identity. */
function componentsFromSbom(bom) {
    const list = (bom && bom.components) || [];
    const out = [];
    for (const c of list) {
        if (!c || typeof c !== 'object') continue;
        const name = c.group ? c.group + '/' + c.name : c.name;
        const version = c.version || '';
        let expression = '';
        if (typeof c.license === 'string') expression = c.license;
        if (!expression && Array.isArray(c.licenses)) {
            const parts = c.licenses.map((l) => {
                if (!l || typeof l !== 'object') return '';
                if (l.expression) return l.expression;
                const lic = l.license || {};
                return lic.id || lic.name || '';
            }).filter(Boolean);
            expression = parts.join(' AND ');
        }
        out.push({ package: name, version, license: expression || '(none)', scope: c.scope || 'required' });
    }
    return out;
}

/** Components from a lockfile (lockfileVersion 3 `packages` map). */
function componentsFromLock(lock) {
    const packages = lock && lock.packages;
    if (!packages || typeof packages !== 'object') {
        const err = new Error('package-lock.json has no `packages` map (lockfileVersion 3 is required)');
        err.code = 2;
        throw err;
    }
    if (lock.lockfileVersion !== undefined && lock.lockfileVersion !== 3) {
        const err = new Error('package-lock.json is lockfileVersion ' + lock.lockfileVersion + ', not 3');
        err.code = 2;
        throw err;
    }
    const out = [];
    const seen = new Set();
    for (const key of Object.keys(packages)) {
        if (key === '') continue;
        const pkg = packages[key] || {};
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const version = pkg.version || '';
        const id = name + '@' + version;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
            package: name,
            version,
            license: typeof pkg.license === 'string' && pkg.license.trim() ? pkg.license.trim() : '(none)',
            scope: pkg.dev === true ? 'excluded' : (pkg.optional === true ? 'optional' : 'required')
        });
    }
    return out;
}

/**
 * Grade every component. Pure: no clock, no network, no tree walk.
 *
 * @param {Array} components rows from `componentsFromSbom`/`componentsFromLock`
 * @param {object} policy     from `loadPolicy`
 * @returns {{components: number, allowed: number, findings: Array, exceptionsUsed: Array, stale: Array}}
 */
function evaluate(components, policy) {
    const findings = [];
    const used = new Set();
    let allowed = 0;
    for (const c of components) {
        const graded = gradeExpression(policy, c.license);
        if (graded.ok) { allowed++; continue; }
        const ex = excepted(policy, c.package, c.license);
        if (ex) { used.add(ex); allowed++; continue; }
        findings.push({
            package: c.package + (c.version ? '@' + c.version : ''),
            license: c.license,
            class: graded.class,
            scope: c.scope
        });
    }
    const stale = policy.exceptions.filter((ex) => !used.has(ex));
    return { components: components.length, allowed, findings, exceptionsUsed: [...used], stale };
}

function renderReport(report, policyFile) {
    const lines = [];
    lines.push('license-policy: ' + report.components + ' component'
        + (report.components === 1 ? '' : 's') + ' graded against ' + path.relative(ROOT, policyFile));
    for (const f of report.findings) {
        lines.push('  DENIED  ' + f.class + '  ' + f.package + '  ' + f.license + '  (scope: ' + f.scope + ')');
    }
    for (const ex of report.stale) {
        lines.push('  STALE   exception ' + (ex.package || ex.license) + ' matches no component');
    }
    return lines.join('\n');
}

function main(argv) {
    const args = argv.slice(2);
    const opt = (name) => {
        const i = args.indexOf(name);
        return i === -1 ? null : (args[i + 1] || null);
    };
    const policyPath = opt('--policy') ? path.resolve(opt('--policy')) : DEFAULT_POLICY;
    const sbomPath = opt('--sbom') ? path.resolve(opt('--sbom')) : DEFAULT_SBOM;
    const lockPath = opt('--lock') ? path.resolve(opt('--lock')) : null;

    let policy;
    let components;
    try {
        policy = loadPolicy(policyPath);
        if (lockPath) {
            components = componentsFromLock(JSON.parse(fs.readFileSync(lockPath, 'utf8')));
        } else {
            const bom = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
            components = componentsFromSbom(bom);
        }
    } catch (e) {
        console.error('license-policy: ' + e.message);
        return e.code === 2 ? 2 : 2;
    }
    if (components.length === 0) {
        console.error('license-policy: no components found in ' + (lockPath || sbomPath)
            + ' - an empty list is a tool fault, not a pass');
        return 2;
    }
    const report = evaluate(components, policy);
    if (args.includes('--json')) {
        process.stdout.write(JSON.stringify({
            policy: path.relative(ROOT, policyPath),
            source: path.relative(ROOT, lockPath || sbomPath),
            components: report.components,
            allowed: report.allowed,
            findings: report.findings,
            stale: report.stale.map((ex) => ex.package || ex.license)
        }, null, 2) + '\n');
        return report.findings.length || report.stale.length ? 1 : 0;
    }
    if (report.findings.length || report.stale.length) {
        console.error(renderReport(report, policyPath));
        console.error('  fix: change the dependency, or record a written exception in labs/licenses.json');
        return 1;
    }
    console.log('LICENSE POLICY: PASS (' + report.components + ' components allowed by '
        + policy.allowed.join(', ') + '; ' + report.exceptionsUsed.length + ' exception'
        + (report.exceptionsUsed.length === 1 ? '' : 's') + ' used)');
    return 0;
}

module.exports = {
    loadPolicy, evaluate, gradeExpression, classOf, baseId,
    componentsFromSbom, componentsFromLock, renderReport, MIN_WHY, KNOWN_CLASSES
};

if (require.main === module) {
    process.exit(main(process.argv));
}
