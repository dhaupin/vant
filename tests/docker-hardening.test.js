#!/usr/bin/env node
/**
 * Docker runtime hardening (vant#644, lane packaging)
 *
 * THE GAP, measured on this tree: `Dockerfile` already runs as `vant` on a
 * digest-pinned base, but the REST of the runtime posture lived only in prose.
 * `docker-compose.hardened.yml` and `docs/operations/docker-hardening.md`
 * declare a read-only rootfs, `cap_drop: [ALL]`, `no-new-privileges`, a
 * noexec/nosuid `/tmp`, and the writable-path census - and NOTHING in the suite
 * read either file. Delete the override, drop `read_only`, or widen `cap_drop`
 * and every check stayed green: the posture was a claim, not a gate.
 *
 * THE RULE: the flags are read from the files an operator runs, not from a
 * header comment. For BOTH services (`app`, `bot`) the effective config
 * (base compose merged with the hardened override) must set `read_only: true`,
 * drop ALL capabilities, set `no-new-privileges`, reap orphans (`init`), give
 * `/tmp` a noexec/nosuid tmpfs, and mount `/app/models`. The Dockerfile must
 * keep the digest-pinned base, run as `USER vant`, and keep `models/state.json`
 * a FILE. The docs page must list each flag and its writable-path census must
 * match the mounts: a new census row with no mount fails, so a write path
 * cannot be added without covering it.
 *
 * DISCRIMINATION, stated honestly. D2 is the pre-fix tree: the base compose
 * alone, which is what shipped before the override, and the audit answers
 * `read_only is not true` for both services. D3-D9 remove ONE line from the
 * real override or Dockerfile and fail on that line only. D1 is the control on
 * the real tree. No docker is needed: this grades the declarations.
 *
 * The BOOT is graded by the `verify` job in `.github/workflows/docker.yml`
 * (vant#644), which runs the built image under these flags and asserts that
 * `/health` answers, that `/app` refuses a write, that the models volume takes
 * one, and that the container is still running afterwards. D12-D14 pin that
 * job's flags and its failure annotation, because a boot check nobody can read
 * is what parked the first two attempts. A green boot run is the evidence; this
 * suite keeps the job from drifting away from the compose file.
 *
 * Run: node tests/docker-hardening.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..');
const DOCKERFILE = 'Dockerfile';
const BASE = 'docker-compose.yml';
const HARDENED = 'docker-compose.hardened.yml';
const DOC = 'docs/operations/docker-hardening.md';

const SERVICES = ['app', 'bot'];

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 500) : '')); }
}

function readIf(root, rel) {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch (e) { return null; }
}

function listOf(v) {
    if (Array.isArray(v)) return v.map(String);
    return v === undefined || v === null ? [] : [String(v)];
}

function service(cfg, name) {
    return (cfg && cfg.services && cfg.services[name]) || null;
}

/** Compose merges a list key by appending; a scalar key is replaced. */
function mergedService(base, over) {
    const out = Object.assign({}, base || {});
    for (const k of Object.keys(over || {})) {
        const v = over[k];
        if (Array.isArray(v) && out[k]) out[k] = listOf(out[k]).concat(listOf(v));
        else out[k] = v;
    }
    return out;
}

function mountTargets(svc) {
    return listOf(svc.volumes)
        .map((v) => v.split(':'))
        .filter((p) => p.length >= 2)
        .map((p) => p[1].replace(/\/$/, ''));
}

function tmpfsTargets(svc) {
    return listOf(svc.tmpfs).map((t) => t.split(':')[0].replace(/\/$/, ''));
}

function covered(p, svc) {
    const roots = mountTargets(svc).concat(tmpfsTargets(svc));
    return roots.some((t) => p === t || p.startsWith(t + '/'));
}

/** The census rows: `| \`/path\` | who writes it | covered by |`. */
function censusRows(doc) {
    const rows = [];
    for (const line of String(doc).split('\n')) {
        const m = line.match(/^\|\s*`(\/[^`]+)`\s*\|/);
        if (m) rows.push(m[1]);
    }
    return rows;
}

function lastUser(dockerfile) {
    const lines = dockerfile.split('\n').map((l) => l.trim());
    let user = null;
    for (const l of lines) {
        const m = l.match(/^USER\s+(\S+)$/i);
        if (m) user = m[1];
    }
    return user;
}

/**
 * Grade four texts. Answer every finding, never throw: a file that does not
 * parse is a finding about that file.
 * @returns {string[]} findings, empty when the posture is sound
 */
function auditFiles(files) {
    const f = [];
    for (const rel of [DOCKERFILE, BASE, HARDENED, DOC]) {
        const key = { [DOCKERFILE]: 'dockerfile', [BASE]: 'base', [HARDENED]: 'hardened', [DOC]: 'doc' }[rel];
        if (!files[key]) f.push(rel + ' is missing');
    }

    let baseCfg = null, hardCfg = null;
    if (files.base) {
        try { baseCfg = YAML.parse(files.base); } catch (e) { f.push(BASE + ' does not parse: ' + e.message); }
    }
    if (files.hardened) {
        try { hardCfg = YAML.parse(files.hardened); } catch (e) { f.push(HARDENED + ' does not parse: ' + e.message); }
    }

    const effective = {};
    for (const name of SERVICES) {
        const b = service(baseCfg, name);
        if (files.base && !b) { f.push('base compose has no `' + name + '` service'); continue; }
        if (files.hardened && !service(hardCfg, name)) {
            f.push(HARDENED + ' has no `' + name + '` service: the posture would not apply to it');
            continue;
        }
        const svc = mergedService(b || {}, service(hardCfg, name) || {});
        effective[name] = svc;

        if (svc.read_only !== true) f.push(name + ': read_only is not true');
        if (!listOf(svc.cap_drop).includes('ALL')) f.push(name + ': cap_drop does not include ALL');
        if (!listOf(svc.security_opt).some((o) => /^no-new-privileges(:true)?$/.test(o))) {
            f.push(name + ': no-new-privileges is not set');
        }
        if (svc.privileged === true) f.push(name + ': privileged: true');
        if (listOf(svc.cap_add).length) f.push(name + ': cap_add re-adds ' + listOf(svc.cap_add).join(','));
        if (svc.network_mode === 'host') f.push(name + ': network_mode: host');
        const user = String(svc.user === undefined ? '' : svc.user);
        if (user === '0' || /^root$/i.test(user)) f.push(name + ': runs as root');
        if (svc.init !== true) f.push(name + ': init is not true (no orphan reaper)');
        const tmp = listOf(svc.tmpfs).filter((t) => t.startsWith('/tmp:') || t === '/tmp');
        if (!tmp.length || !/noexec/.test(tmp[0]) || !/nosuid/.test(tmp[0])) {
            f.push(name + ': /tmp is not a noexec/nosuid tmpfs');
        }
        if (!covered('/app/models/private/vant/x', svc)) {
            f.push(name + ': /app/models has no mount (the brain would be read-only)');
        }
    }

    if (files.dockerfile) {
        const df = files.dockerfile;
        if (!/^FROM\s+node:[^\s@]+@sha256:[0-9a-f]{64}\s*$/m.test(df)) {
            f.push(DOCKERFILE + ': the base is not a node image pinned by sha256 digest');
        }
        if (!/^USER\s+vant\s*$/m.test(df)) f.push(DOCKERFILE + ': no `USER vant` line');
        if (/^(root|0)$/i.test(String(lastUser(df) || ''))) f.push(DOCKERFILE + ': the last USER is root');
        if (!/touch\s+\/app\/models\/state\.json/.test(df)) f.push(DOCKERFILE + ': models/state.json is not created as a file');
        if (/mkdir\s+-p\s+\/app\/models\/state\.json/.test(df)) f.push(DOCKERFILE + ': models/state.json is created as a directory');
        if (/chmod\s+777/.test(df)) f.push(DOCKERFILE + ': chmod 777 in the image');
    }

    if (files.doc) {
        const doc = files.doc;
        for (const flag of ['--read-only', '--cap-drop=ALL', 'no-new-privileges:true', '--tmpfs']) {
            if (!doc.includes(flag)) f.push(DOC + ': does not list `' + flag + '` for a plain docker run');
        }
        if (!/noexec/.test(doc) || !/nosuid/.test(doc)) f.push(DOC + ': does not state the /tmp noexec,nosuid flags');
        if (!/seccomp/.test(doc) || !/default profile/i.test(doc)) {
            f.push(DOC + ': does not state the seccomp decision (no shipped profile, docker default)');
        }
        const rows = censusRows(doc);
        if (rows.length < 6) f.push(DOC + ': the writable-path census has fewer than 6 rows (' + rows.length + ')');
        const svc = effective.app;
        if (svc) {
            for (const p of rows) {
                if (!covered(p, svc)) f.push(DOC + ': census row ' + p + ' has no mount or tmpfs covering it');
            }
        }
        if (!/docker compose -f docker-compose\.yml -f docker-compose\.hardened\.yml/.test(doc)) {
            f.push(DOC + ': does not show how to layer the override on the base file');
        }
    }

    return f;
}

function realFiles(root) {
    return {
        dockerfile: readIf(root, DOCKERFILE),
        base: readIf(root, BASE),
        hardened: readIf(root, HARDENED),
        doc: readIf(root, DOC)
    };
}

function mutated(over) {
    return Object.assign(realFiles(ROOT), over);
}

function why(findings) { return findings.join(' | '); }

console.log('\n\ud83d\udee1  DOCKER RUNTIME HARDENING (#644)\n');

// ------------------------------------------------------------ D1 control ---
{
    const findings = auditFiles(realFiles(ROOT));
    ok('D1 the real tree passes every rule', findings.length === 0, why(findings));
}

// ------------------------------------------------- D2 the pre-fix posture ---
{
    // Before the override shipped, the base compose was the whole file.
    const f = auditFiles(mutated({ hardened: readIf(ROOT, BASE) }));
    ok('D2 the base compose ALONE fails: read_only is never declared',
        f.some((x) => x === 'app: read_only is not true') && f.some((x) => x === 'bot: read_only is not true'),
        why(f));
    const missing = auditFiles(mutated({ hardened: null }));
    ok('D2b a tree with no override fails by name', missing.some((x) => x === HARDENED + ' is missing'), why(missing));
}

// ------------------------------------------------------ D3-D9 one-line off ---
{
    const hard = readIf(ROOT, HARDENED);
    const noReadOnly = hard.split('\n').filter((l) => !/^\s+read_only:\s*true\s*$/.test(l)).join('\n');
    const f = auditFiles(mutated({ hardened: noReadOnly }));
    ok('D3 removing `read_only: true` from the override fails for app and bot',
        f.includes('app: read_only is not true') && f.includes('bot: read_only is not true'), why(f));

    const noCapDrop = hard.replace(/cap_drop:\s*\n\s+- ALL/g, 'cap_drop:\n      - NET_RAW');
    const f2 = auditFiles(mutated({ hardened: noCapDrop }));
    ok('D4 narrowing cap_drop to NET_RAW fails', f2.some((x) => /cap_drop does not include ALL/.test(x)), why(f2));

    const noPriv = hard.replace(/^\s+- no-new-privileges:true\s*$/gm, '');
    const f3 = auditFiles(mutated({ hardened: noPriv }));
    ok('D5 dropping no-new-privileges fails', f3.some((x) => /no-new-privileges is not set/.test(x)), why(f3));

    const looseTmp = hard.replace(/noexec,nosuid,size=256m/, 'rw,size=256m');
    const f4 = auditFiles(mutated({ hardened: looseTmp }));
    ok('D6 a /tmp tmpfs without noexec,nosuid fails', f4.some((x) => /\/tmp is not a noexec\/nosuid tmpfs/.test(x)), why(f4));

    const priv = hard.replace('    read_only: true', '    read_only: true\n    privileged: true');
    const f5 = auditFiles(mutated({ hardened: priv }));
    ok('D7 privileged: true fails', f5.some((x) => /privileged: true/.test(x)), why(f5));

    const df = readIf(ROOT, DOCKERFILE);
    const dirState = df.replace('touch /app/models/state.json', 'mkdir -p /app/models/state.json');
    const f6 = auditFiles(mutated({ dockerfile: dirState }));
    ok('D8 recreating models/state.json as a directory fails', f6.some((x) => /as a directory/.test(x)), why(f6));

    const doc = readIf(ROOT, DOC);
    const noFlags = doc.replace(/--cap-drop=ALL/g, '');
    const f7 = auditFiles(mutated({ doc: noFlags }));
    ok('D9 a docs page that stops listing a run flag fails', f7.some((x) => /does not list `--cap-drop=ALL`/.test(x)), why(f7));

    const strayRow = doc.replace(/(\|------\|---------------\|------------\|)/,
        '$1\n| `/app/cache/new/` | a new writer | nothing yet |');
    const f8 = auditFiles(mutated({ doc: strayRow }));
    ok('D10 a census row with no mount fails', f8.some((x) => /\/app\/cache\/new\/ has no mount/.test(x)), why(f8));
}

// -------------------------------------------------- D11 the base points up ---
{
    const base = readIf(ROOT, BASE);
    ok('D11 the base compose names the hardened override', /docker-compose\.hardened\.yml/.test(base),
        'an operator who reads only the base file cannot find the posture');
    const doc = readIf(ROOT, DOC);
    ok('D12 the docs page names the CI boot check, the read-only proof and the annotation',
        /docker\.yml/.test(doc) && /read-only-proof|read-only proof/.test(doc) && /annotation/i.test(doc),
        'the page must say what the job proves and how to read a red run');
}

// ------------------------------------------- D13-D15 the workflow boots it ---
{
    const wf = readIf(ROOT, '.github/workflows/docker.yml') || '';
    const start = wf.indexOf('Boot under the hardened flags');
    const end = wf.indexOf('\n  build:');
    const step = start >= 0 && end > start ? wf.slice(start, end) : '';
    ok('D13 the docker workflow has the boot step', step.length > 0,
        'a build-only job never starts the image, so the posture stays a claim');

    // The flags the step passes must be the flags the override declares: a
    // boot under a DIFFERENT set proves nothing about the file operators run.
    const hard = YAML.parse(readIf(ROOT, HARDENED) || '') || {};
    const svc = service(hard, 'app') || {};
    const wants = [];
    if (svc.read_only === true) wants.push(['read_only', '--read-only']);
    if (listOf(svc.cap_drop).includes('ALL')) wants.push(['cap_drop: ALL', '--cap-drop=ALL']);
    if (listOf(svc.security_opt).some((o) => /^no-new-privileges(:true)?$/.test(o))) {
        wants.push(['no-new-privileges', 'no-new-privileges:true']);
    }
    const tmp = listOf(svc.tmpfs).find((t) => t.startsWith('/tmp:'));
    if (tmp) wants.push(['the /tmp tmpfs', tmp]);
    const missing = wants.filter(([, flag]) => !step.includes(flag)).map(([name]) => name);
    ok('D14 every effective flag in the compose override reaches the boot command',
        missing.length === 0, 'not run under: ' + missing.join(', '));

    const proofs = [
        ['the /health wait', /\/health/],
        ['the read-only refusal', /touch \/app/],
        ['the volume write', /boot-proof/],
        ['ReadonlyRootfs from inspect', /ReadonlyRootfs/],
        ['the log annotation', /::error title=/],
        ['the uid/gid owning the mount', /chown -R/],
        ['the seed copy out of the image', /docker cp/]
    ];
    const absent = proofs.filter(([, re]) => !re.test(step)).map(([n]) => n);
    ok('D15 the boot step asserts the posture and publishes its log', absent.length === 0,
        'missing: ' + absent.join(', '));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
