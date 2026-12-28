#!/usr/bin/env node
/**
 * Vant VAF CLI
 * Validation & Audit Framework
 *
 * (round 54) This CLI used to print `Validating: <arg>` and fall through
 * without ever calling lib/vaf, so `vant vaf validate` certified anything -
 * a missing file, malformed JSON and a valid object all exited 0 with the
 * same line. Every subcommand now runs the module and exits on the verdict:
 *
 *   0  the input passed (or help/rules was printed)
 *   1  the input was REFUSED (the reason and code are printed)
 *   2  usage error (no target, unknown subcommand, unreadable path)
 *
 * Usage:
 *   vant vaf validate <file|json|text>   # Validate a file or inline input
 *   vant vaf check <file|json|text>      # Show each check's verdict
 *   vant vaf audit                       # Audit VAF's own posture
 *   vant vaf rules                       # Print the effective rule set
 *   vant vaf blocked                     # List live brute-force blocks (address, wait, reason)
 *   vant vaf unblock <ip>                # Lift a brute-force block (operator escape)
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant VAF CLI - Validation & Audit Framework

Usage:
  vant vaf validate <file|json|text>   Validate data (file, JSON or raw text)
  vant vaf check <file|json|text>      Show each check's verdict
  vant vaf audit                       Audit VAF's own posture
  vant vaf blocked                     List live brute-force blocks
  vant vaf unblock <ip>                Lift a brute-force block on an address
  vant vaf rules                       Print the effective rule set

Exit: 0 passed/printed, 1 refused, 2 usage error.
`);
    process.exit(0);
}

/** Read a target argument as {kind, name, text, value}. Throws a usage error. */
function readTarget(target) {
    const looksJson = /\.json$/i.test(target) || /^[\s]*[{[]/.test(target);
    let text = target;
    let kind = 'text';
    let name = '<inline>';
    try {
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            text = fs.readFileSync(target, 'utf8');
            kind = 'file';
            name = path.basename(target);
        }
    } catch (e) {
        const err = new Error(`cannot read ${target}: ${e.code || e.message}`);
        err.usage = true;
        throw err;
    }
    let value;
    if (looksJson) {
        try {
            value = JSON.parse(text);
        } catch (e) {
            const err = new Error(`${name} is not valid JSON: ${e.message}`);
            err.refusal = true;
            err.code = 'VAF_JSON_INVALID';
            throw err;
        }
        if (kind === 'text') kind = 'json';
    }
    return { kind, name, text, value, path: kind === 'file' ? target : null };
}

function refuse(e) {
    const code = (e && (e.code || (e.details && e.details.code))) || null;
    console.error(`INVALID: ${e && e.message ? e.message : e}${code ? ' [' + code + ']' : ''}`);
    process.exit(1);
}

function usage(message) {
    if (message) console.error(message);
    console.error('Usage: vant vaf <validate|check|audit|rules|blocked|unblock> [target]');
    process.exit(2);
}

function run() {
    const vaf = require('../lib/vaf');

    if (subcmd === 'validate' || subcmd === 'valid') {
        const target = args.slice(1).join(' ');
        if (!target) usage('validate needs a file, JSON value or text');
        let t;
        try { t = readTarget(target); } catch (e) { e.usage ? usage(e.message) : refuse(e); }
        try {
            // A file is graded as a file (extension + traversal) AND as its
            // content; inline text/json is graded as content only.
            if (t.kind === 'file') {
                const ext = vaf.checkFileExtension(t.path);
                if (ext.blocked) {
                    const err = new Error(`File type not allowed: ${ext.extension}`);
                    err.code = 'VAF_FILE_TYPE';
                    throw err;
                }
                // The operator's own file argument is not caller input: an
                // absolute path is not a traversal attempt, and checkPathTraversal
                // blocks every /tmp/, /home/... prefix by design. A RELATIVE path
                // (or an absolute one still carrying '..') is graded for escape.
                const escape = !path.isAbsolute(t.path) || t.path.split(path.sep).includes('..');
                if (escape) {
                    const p = vaf.checkPathTraversal(t.path);
                    if (p.blocked) {
                        const err = new Error('Path blocked: ' + (p.reason || 'traversal'));
                        err.code = 'SECURITY_PATH_TRAVERSAL';
                        throw err;
                    }
                }
            }
            if (t.value !== undefined) {
                // check(obj, {type:'object'}) runs the module's FLEXIBLE-CTX
                // extraction first (it reads ctx.input/text/query/name), so a
                // raw payload object must go to validateObject directly or
                // every object reads as an empty required field.
                vaf.validateObject(t.value);
            } else {
                vaf.check(t.text, { type: 'string', name: t.name });
            }
        } catch (e) { refuse(e); }
        console.log(`VALID: ${t.name} (${t.kind}, ${Buffer.byteLength(t.text, 'utf8')} bytes)`);
        process.exit(0);
    }

    if (subcmd === 'check' || subcmd === 'verify') {
        const target = args.slice(1).join(' ');
        if (!target) usage('check needs a file, JSON value or text');
        let t;
        try { t = readTarget(target); } catch (e) { e.usage ? usage(e.message) : refuse(e); }
        // Each row is the module's own verdict; the CLI adds a failure only
        // where the module refused. A blocked row is a refusal of the input.
        const rows = [];
        if (t.kind === 'file') {
            const ext = vaf.checkFileExtension(t.path);
            rows.push(['file extension', ext.blocked
                ? { ok: false, message: 'File type not allowed: ' + ext.extension, code: 'VAF_FILE_TYPE' }
                : { ok: true }]);
            const escape = !path.isAbsolute(t.path) || t.path.split(path.sep).includes('..');
            const p = escape ? vaf.checkPathTraversal(t.path) : { blocked: false };
            rows.push(['traversal', p.blocked
                ? { ok: false, message: p.reason || 'path blocked', code: 'SECURITY_PATH_TRAVERSAL' }
                : { ok: true }]);
        }
        if (t.value !== undefined) {
            let depthVerdict;
            try { vaf.validateObject(t.value); depthVerdict = { ok: true }; }
            catch (e) { depthVerdict = { ok: false, message: e.message, code: e.code }; }
            rows.push(['object shape', depthVerdict]);
        } else {
            let lengthVerdict;
            try {
                vaf.validateString(t.text, { minLength: 1, maxLength: vaf.CONFIG.MAX_STRING_LENGTH, name: t.name });
                lengthVerdict = { ok: true };
            } catch (e) { lengthVerdict = { ok: false, message: e.message, code: e.code }; }
            rows.push(['length', lengthVerdict]);
            const pathCheck = vaf.checkPathTraversal(t.text);
            rows.push(['traversal', pathCheck.blocked
                ? { ok: false, message: pathCheck.reason || 'path blocked' }
                : { ok: true }]);
            const contentCheck = vaf.checkContent(t.text);
            rows.push(['content', contentCheck.blocked
                ? { ok: false, message: contentCheck.pattern || 'content blocked' }
                : { ok: true }]);
        }
        for (const [label, v] of rows) {
            console.log(`${v.ok ? 'PASS' : 'FAIL'}: ${label}${v.ok ? '' : ' - ' + v.message + (v.code ? ' [' + v.code + ']' : '')}`);
        }
        const failed = rows.filter(([, v]) => !v.ok).length;
        console.log(failed ? `CHECK REFUSED: ${failed} of ${rows.length} check(s) failed` : `CHECK PASSED: ${rows.length} check(s)`);
        process.exit(failed ? 1 : 0);
    }

    if (subcmd === 'audit' || subcmd === 'run') {
        // A real posture audit: the module's effective config, graded. There is
        // no separate "run the whole framework" API, and pretending to run one
        // is exactly what this subcommand used to do.
        let status;
        try { status = vaf.getStatus(); }
        catch (e) { console.error('AUDIT FAILED: ' + (e.message || e)); process.exit(1); }
        const cfg = status.config || {};
        const rows = [
            ['maxStringLength is a positive bound', Number.isFinite(cfg.maxStringLength) && cfg.maxStringLength > 0],
            ['maxDepth is at least 1', Number.isFinite(cfg.maxDepth) && cfg.maxDepth >= 1],
            ['blockedExtensions is a non-empty list', Array.isArray(cfg.blockedExtensions) && cfg.blockedExtensions.length > 0],
            ['state counters are present', !!status.state && typeof status.state === 'object']
        ];
        for (const [label, ok] of rows) console.log(`${ok ? 'PASS' : 'FAIL'}: ${label}`);
        const failed = rows.filter(([, ok]) => !ok).length;
        console.log(failed ? `AUDIT REFUSED: ${failed} of ${rows.length} invariant(s) failed` : `AUDIT PASSED: ${rows.length} invariant(s)`);
        process.exit(failed ? 1 : 0);
    }

    if (subcmd === 'blocked') {
        // (round 349, T1071) the operator's view of the block store: an address,
        // the wait and the reason. `vaf status` prints a COUNT, which cannot be
        // acted on - the escape hatch needs a name.
        const list = typeof vaf.blockedList === 'function' ? vaf.blockedList() : [];
        if (!list.length) {
            console.log('No active blocks.');
            return;
        }
        console.log(`Active blocks (${list.length}):`);
        for (const b of list) {
            console.log(`  ${b.ip}  ${b.secondsLeft}s left  until ${new Date(b.until).toISOString()}  (${b.reason})`);
        }
        console.log('Lift one with: vant vaf unblock <ip>');
        return;
    }

    if (subcmd === 'unblock') {
        // (round 346) the escape hatch the BLOCKED_IP refusal names: a block on
        // a loopback pod is the operator's own host, so refusing without a way
        // back is a self-lockout with a policy name on it.
        const ip = args[1];
        if (ip === '-h' || ip === '--help') {
            console.log('Usage: vant vaf unblock <ip>\nLift a brute-force block on an address.');
            return;
        }
        if (!ip || ip.startsWith('-')) {
            console.error('Usage: vant vaf unblock <ip>');
            process.exitCode = 2;
            return;
        }
        const out = vaf.clearBlocked(ip);
        console.log(out.cleared
            ? `Unblocked ${ip}`
            : `No active block for ${ip} (nothing to lift)`);
        return;
    }

    if (subcmd === 'rules' || subcmd === 'list') {
        let status;
        try { status = vaf.getStatus(); }
        catch (e) { console.error('RULES FAILED: ' + (e.message || e)); process.exit(1); }
        const cfg = status.config || {};
        console.log('Validation rules (effective):');
        console.log('  maxStringLength:', cfg.maxStringLength);
        console.log('  maxDepth:', cfg.maxDepth);
        console.log('  maxRequestsPerMinute:', cfg.maxRequestsPerMinute);
        console.log('  blockedExtensions:', (cfg.blockedExtensions || []).join(' '));
        process.exit(0);
    }

    usage(`unknown subcommand: ${subcmd}`);
}

run();
