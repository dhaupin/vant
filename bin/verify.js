#!/usr/bin/env node
/**
 * `vant verify <artifact>` (vant#539) — the consumer-side release check.
 *
 *   vant verify vant-os-0.8.6.tgz \
 *     --provenance provenance.json \
 *     --sbom sbom.cdx.json \
 *     --bundle vant-os-0.8.6.tgz.sigstore.json
 *
 * Exit: 0 verified, 1 a check failed, 2 usage or an unreadable input. The
 * grading lives in lib/release-verify.js; this file reads flags and prints.
 */

'use strict';

const { verify, CODE, DEFAULT_IDENTITY } = require('../lib/release-verify');

const USAGE = `Usage: vant verify <artifact> --provenance <file> --sbom <file> --bundle <file> [--identity <url>] [--json]

Checks the artifact against a SLSA/in-toto provenance statement, an SBOM,
and a cosign bundle. Identity defaults to:
  ${DEFAULT_IDENTITY}

Exit 0 verified, 1 failed, 2 usage/unreadable input.`;

function parse(argv) {
    const out = { artifact: null, json: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json') { out.json = true; continue; }
        if (arg === '-h' || arg === '--help' || arg === 'help') { out.help = true; continue; }
        if (arg === '--provenance' || arg === '--sbom' || arg === '--bundle' || arg === '--identity') {
            const value = argv[i + 1];
            if (!value || value.startsWith('--')) return { error: arg + ' needs a value' };
            out[arg.slice(2)] = value;
            i += 1;
            continue;
        }
        if (arg.startsWith('--')) return { error: 'unknown flag: ' + arg };
        if (!out.artifact) { out.artifact = arg; continue; }
        return { error: 'one artifact only (got an extra argument: ' + arg + ')' };
    }
    return out;
}

function main() {
    const args = parse(process.argv.slice(2));
    if (args.help) { console.log(USAGE); return 0; }
    if (args.error) { console.error('vant verify: ' + args.error + '\n\n' + USAGE); return 2; }
    if (!args.artifact || !args.provenance || !args.sbom || !args.bundle) {
        // The smoke pass spawns every bin with no args and accepts a usage
        // screen only on STDOUT (tests/ci.js). A bare call is a help request,
        // not a failure, so the usage goes to stdout; the exit stays 2 because
        // the command did not run.
        console.log('vant verify: artifact, --provenance, --sbom and --bundle are required\n\n' + USAGE);
        return 2;
    }

    let result;
    try {
        result = verify(args);
    } catch (e) {
        console.error('vant verify: ' + (e && e.message ? e.message : String(e)));
        return 2;
    }

    if (args.json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        console.log('vant verify: ' + result.artifact);
        for (const check of result.checks) {
            console.log('  ' + (check.ok ? '\u2713' : '\u2717') + ' ' + check.name + ' — ' + check.detail);
        }
        console.log('  sha512: ' + result.digest.sha512);
        console.log('  note: ' + result.offlineNote);
    }
    if (result.ok) {
        if (!args.json) console.log('VERIFIED');
        return 0;
    }
    if (!args.json) console.error('REFUSED (' + CODE + '): ' + result.errors.length + ' check(s) failed');
    return 1;
}

process.exitCode = main();
