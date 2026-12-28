#!/usr/bin/env node
/**
 * Vant Model Provenance CLI (vant#631)
 *
 * THE GAP this closes: `lib/model-provenance.js` shipped `pin()`, `pins()` and
 * `declared()` as library functions only. An operator could not pin a model,
 * list the pins, or check that the model it declared still matches the pin -
 * the surface most likely to be used in an incident review was a `require()`
 * away from nobody.
 *
 * Usage:
 *   vant model pin <provider> <model> [--version <v>] [--template <id>]
 *                                   [--by <who>] [--json]
 *   vant model list [--json]
 *   vant model verify [--json]
 *   vant model verify --response-file <path> --attestation-file <path> [--json]
 *   vant model sign --response-file <path> --provider <p> --model <m>
 *                   [--model-version <v>] [--prompt-template-id <id>]
 *                   [--source provider|gateway] [--kid <kid>]
 *                   (--key-file <pem> | --secret-file <path>) [--json]
 *
 * Contract:
 *   - `pin` writes the pin store and one `model:pin` row (or `model:drift` when
 *     the version changed) through the module's own `pin()`, so the CLI and a
 *     library caller cannot record two different things.
 *   - A malformed provider/model is the module's typed refusal
 *     (`E_MODEL_PROVENANCE_INVALID`), printed with its code, exit 1.
 *   - A missing verb or argument is a usage error, exit 2.
 *   - `verify` without file flags answers the DECLARATION against the pin: 0
 *     when model, version and prompt template match (or nothing is declared),
 *     1 when any identity field drifted or the declaration is malformed.
 *   - `verify --response-file <path> --attestation-file <path>` verifies an
 *     offline signed response row (the JSON printed by `vant model sign`)
 *     against the pinned provider/gateway public keys or gateway secret. Both
 *     files are required, the row must carry responseSha256 equal to the exact
 *     response bytes digest, and unbound, mismatched, tampered, wrong-source,
 *     wrong-kid, malformed or unknown-key rows refuse exit 1. Success is exit
 *     0; an unreadable file or missing companion flag is a usage/input exit 2.
 *
 * RESIDUAL: a declaration is self-attestation. The pin records who claimed
 * which model and when; it cannot prove the provider served it. A gateway
 * attestation can use HMAC-SHA256 or Ed25519 and may bind the response bytes
 * with responseSha256 (from lib/model-provenance responseDigest()). A provider
 * that supplies its own Ed25519 response attestation is verified against
 * pinned keys in VANT_MODEL_PROVIDER_PUBLIC_KEYS and must bind responseSha256;
 * stock providers must call model-provenance.signProviderResponse() or sit
 * behind a signing gateway. `vant model sign` signs a response row from key
 * files without printing key material, and `vant model verify` with files
 * verifies that row offline. An install can opt into signed-response
 * provenance with VANT_MODEL_GATEWAY_REQUIRED=1|true; declared provenance then
 * refuses typed and gateway or provider attestations must carry
 * responseSha256. Vant still calls no model, so verification is only as strong
 * as trust in the pinned provider or gateway key.
 */

'use strict';

const fs = require('fs');

const args = process.argv.slice(2);
const sub = args[0] || '';
const jsonOut = args.includes('--json');

function usage(code) {
    console.log(`
Vant Model Provenance CLI - which model produced the reasoning

Usage:
  vant model pin <provider> <model> [--version <v>] [--template <id>]
                                  [--by <who>] [--json]
        Record the model this install uses for a provider. The first pin for a
        provider is the baseline; a later pin with a different --version appends
        a model:drift row naming both versions.

  vant model list [--json]
        Show the pinned model per provider (file: <brain>/state/model-pins.json).

  vant model verify [--json]
        Compare the DECLARED model (VANT_MODEL_PROVIDER / VANT_MODEL /
        VANT_MODEL_VERSION / VANT_PROMPT_TEMPLATE_ID) with its pin. Exit 1 on
        drift or a malformed declaration.

  vant model verify --response-file <path> --attestation-file <path> [--json]
        Verify an offline signed response row (the JSON printed by vant model
        sign) against pinned provider/gateway public keys or the gateway
        secret. Both files are required; the row must carry responseSha256 that
        matches the exact response bytes. Unbound, mismatched, tampered,
        wrong-source, wrong-kid, malformed and unknown-key rows refuse.
        Exit: 0 verified, 1 refused, 2 usage/input.

  vant model sign --response-file <path> --provider <p> --model <m>
                  [--model-version <v>] [--prompt-template-id <id>]
                  [--source provider|gateway] [--kid <kid>]
                  (--key-file <pem> | --secret-file <path>) [--json]
        Sign a response-bound provenance row over the exact response bytes
        (Ed25519 for a provider; Ed25519 or HMAC-SHA256 for a gateway) and
        print the JSON row to stdout. Key material is read from files and
        never printed. Exit: 0 signed, 1 signing refusal, 2 usage/input.

The pin is a record, not proof: an agent declares its model, and the ledger
proves who claimed what and when.
`);
    process.exit(code === undefined ? 0 : code);
}

function flag(name) {
    const i = args.indexOf(name);
    if (i === -1) return null;
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) return null;
    return v;
}

function _print(value) {
    if (jsonOut) console.log(JSON.stringify(value, null, 2));
}

function _fail(message, code) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, code: code || 'E_MODEL_PROVENANCE', error: message }, null, 2));
    else console.error((code ? '[' + code + '] ' : '') + message);
}

/** Refuse offline response verification with one stable shape and exit 1. */
function _refuseResponseVerify(state, message, attFile, responseFile, code) {
    const out = {
        ok: false,
        mode: 'response-attestation',
        state,
        code: code || 'E_MODEL_PROVENANCE_INVALID',
        detail: message,
        error: message,
        attestationFile: attFile,
        responseFile
    };
    if (jsonOut) console.log(JSON.stringify(out, null, 2));
    else console.log('\u2717 Model response provenance: REFUSED (' + state + ') - ' + message);
    process.exit(1);
}

/**
 * `vant model verify --response-file ... --attestation-file ...`:
 * verify a signed provenance row offline against pinned keys and bind it to
 * the exact response bytes. This mode is always response-bound (even when the
 * library's default policy still accepts legacy untied gateway rows), because
 * an operator who supplies response bytes asked for that binding.
 */
function _verifyResponseFiles(provenance, attFile, responseFile) {
    let responseBytes;
    try {
        responseBytes = fs.readFileSync(responseFile);
    } catch (e) {
        console.error('Cannot read --response-file: ' + e.message);
        return usage(2);
    }
    let attRaw;
    try {
        attRaw = fs.readFileSync(attFile, 'utf8');
    } catch (e) {
        console.error('Cannot read --attestation-file: ' + e.message);
        return usage(2);
    }
    let row;
    try {
        row = JSON.parse(attRaw);
    } catch (e) {
        return _refuseResponseVerify('invalid-attestation-file',
            'attestation file is not valid JSON: ' + e.message, attFile, responseFile);
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return _refuseResponseVerify('invalid-attestation-file',
            'attestation file must be one JSON provenance row object (the output of `vant model sign`)',
            attFile, responseFile);
    }
    let normalized;
    try {
        normalized = provenance.normalize(row);
    } catch (e) {
        return _refuseResponseVerify('refused', (e && e.message) || String(e),
            attFile, responseFile, (e && e.code) || 'E_MODEL_PROVENANCE_INVALID');
    }
    if (!normalized.attested || !normalized.attestation) {
        return _refuseResponseVerify('refused',
            'attestation row did not normalize as a verified gateway or provider attestation',
            attFile, responseFile);
    }
    if (!normalized.responseSha256) {
        return _refuseResponseVerify('unbound',
            'response-bound attestation required: responseSha256 is missing from the attestation row',
            attFile, responseFile);
    }
    let digest;
    try {
        digest = provenance.responseDigest(responseBytes);
    } catch (e) {
        return _refuseResponseVerify('refused', (e && e.message) || String(e),
            attFile, responseFile, (e && e.code) || 'E_MODEL_PROVENANCE_INVALID');
    }
    if (normalized.responseSha256 !== digest) {
        return _refuseResponseVerify('response-mismatch',
            'responseSha256 does not match the response bytes: row ' + normalized.responseSha256
                + ', response ' + digest,
            attFile, responseFile);
    }
    let verified = false;
    try {
        verified = provenance.verifyAttestation(row) === true;
    } catch (e) {
        verified = false;
    }
    if (!verified) {
        return _refuseResponseVerify('refused',
            'attestation did not verify against the pinned key configuration',
            attFile, responseFile);
    }
    const attestation = {
        alg: normalized.attestation.alg,
        kid: normalized.attestation.kid
    };
    const out = {
        ok: true,
        mode: 'response-attestation',
        state: 'verified',
        detail: 'signed ' + normalized.source + ' provenance verified and bound to the response bytes',
        source: normalized.source,
        provider: normalized.provider,
        model: normalized.model,
        modelVersion: normalized.modelVersion,
        promptTemplateId: normalized.promptTemplateId,
        responseSha256: normalized.responseSha256,
        responseDigest: digest,
        responseBound: true,
        alg: attestation.alg,
        kid: attestation.kid,
        attestation,
        attestationFile: attFile,
        responseFile
    };
    if (jsonOut) console.log(JSON.stringify(out, null, 2));
    else {
        console.log('\u2713 Model response provenance: VERIFIED - ' + out.detail);
        console.log('  Model: ' + out.provider + '/' + out.model
            + (out.modelVersion ? ' (' + out.modelVersion + ')' : '')
            + (out.promptTemplateId ? ' template=' + out.promptTemplateId : ''));
        console.log('  Attestation: ' + out.source + ' ' + out.alg
            + (out.kid ? ' kid=' + out.kid : ''));
        console.log('  Response: sha256 ' + out.responseSha256 + ' matches ' + out.responseFile);
        console.log('  Row: ' + out.attestationFile);
    }
    process.exit(0);
}

async function run() {
    if (sub === '-h' || sub === '--help' || sub === 'help') return usage(0);
    if (!sub) return usage(2);

    const provenance = require('../lib/model-provenance');

    if (sub === 'pin' || sub === 'pinset' || sub === 'set') {
        const provider = args[1];
        const model = args[2];
        if (!provider || !model) return usage(2);
        const by = flag('--by') || process.env.VANT_ADMIN_ID || 'cli-admin';
        let result;
        try {
            result = provenance.pin({
                provider,
                model,
                modelVersion: flag('--version'),
                promptTemplateId: flag('--template'),
                // An operator pin is a DECLARATION: the value comes from the
                // person running the command, not from a caller's argument.
                source: 'declared'
            }, { by });
        } catch (e) {
            _fail(e.message, e.code || 'E_MODEL_PROVENANCE_INVALID');
            process.exit(1);
        }
        if (result.error) {
            // The store could not be read or written: the pin did NOT land, so
            // this is a refusal (1), never a success with a warning.
            _fail('pin not recorded: ' + result.error, 'E_MODEL_PROVENANCE_STORE');
            process.exit(1);
        }
        const current = result.current;
        const out = {
            ok: true,
            action: result.drift ? 'model:drift' : 'model:pin',
            by,
            provider: current.provider,
            model: current.model,
            modelVersion: current.modelVersion,
            promptTemplateId: current.promptTemplateId,
            source: current.source,
            pinned: result.pinned,
            recorded: result.recorded,
            drift: result.drift,
            previous: result.previous
                ? {
                    model: result.previous.model,
                    modelVersion: result.previous.modelVersion,
                    promptTemplateId: result.previous.promptTemplateId !== undefined ? result.previous.promptTemplateId : null,
                    at: result.previous.at
                }
                : null,
            audited: result.audited,
            file: result.file
        };
        if (jsonOut) console.log(JSON.stringify(out, null, 2));
        else {
            console.log('✓ Model pin: ' + current.provider + ' → ' + current.model
                + (current.modelVersion ? ' (' + current.modelVersion + ')' : ' (no version)'));
            if (result.drift) {
                const changes = [];
                if (result.previous.model !== current.model) {
                    changes.push('model ' + result.previous.model + ' -> ' + current.model);
                }
                if ((result.previous.modelVersion || null) !== (current.modelVersion || null)) {
                    changes.push('version ' + (result.previous.modelVersion || 'unversioned')
                        + ' -> ' + (current.modelVersion || 'unversioned'));
                }
                if ((result.previous.promptTemplateId || null) !== (current.promptTemplateId || null)) {
                    changes.push('template ' + (result.previous.promptTemplateId || 'none')
                        + ' -> ' + (current.promptTemplateId || 'none'));
                }
                console.log('  DRIFT: ' + changes.join(', ') + ' - a model:drift row was recorded');
            } else if (result.pinned) {
                console.log('  First pin for this provider: this is the baseline the next version is compared with.');
            }
            console.log('  By: ' + by + (result.audited ? ' (audited)' : ' (audit row NOT written)'));
            console.log('  Store: ' + result.file);
        }
        return;
    }

    if (sub === 'list' || sub === 'ls' || sub === 'status') {
        const store = provenance.pins();
        const providers = Object.keys(store.pins || {});
        const out = {
            ok: !store.unreadable,
            file: store.file,
            version: store.version,
            unreadable: store.unreadable || null,
            count: providers.length,
            pins: providers.map((p) => Object.assign({ provider: p }, store.pins[p]))
        };
        if (jsonOut) {
            console.log(JSON.stringify(out, null, 2));
            process.exit(store.unreadable ? 1 : 0);
        }
        console.log('Model pins (' + (store.unreadable ? 'store UNREADABLE' : providers.length + ' provider(s)') + ')');
        if (store.unreadable) {
            console.error('  [' + 'E_MODEL_PROVENANCE_STORE' + '] ' + store.unreadable + ' at ' + store.file);
            process.exit(1);
        }
        if (!providers.length) console.log('  (none) - pin one: vant model pin <provider> <model> [--version <v>]');
        for (const p of providers) {
            const row = store.pins[p];
            console.log('  ' + (row.provider || p) + ': ' + (row.model || '(no model)')
                + (row.modelVersion ? ' (' + row.modelVersion + ')' : '')
                + (row.promptTemplateId ? ' template=' + row.promptTemplateId : '')
                + (row.at ? ' pinned ' + row.at : ''));
        }
        console.log('  File: ' + store.file);
        return;
    }

    if (sub === 'sign' || sub === 'attest') {
        const takes = new Set(['--response-file', '--provider', '--model', '--model-version', '--prompt-template-id', '--source', '--kid', '--key-file', '--secret-file']);
        const values = {};
        for (let i = 1; i < args.length; i++) {
            const token = args[i];
            if (token === '--json') continue;
            if (!token.startsWith('--')) {
                console.error('Unexpected argument: ' + token);
                return usage(2);
            }
            if (!takes.has(token)) {
                console.error('Unknown option: ' + token);
                return usage(2);
            }
            const value = args[i + 1];
            if (value === undefined || value === '' || value.startsWith('--')) {
                console.error(token + ' needs a value');
                return usage(2);
            }
            values[token] = value;
            i++;
        }
        const source = (values['--source'] || 'provider').trim();
        if (source !== 'provider' && source !== 'gateway') {
            console.error('--source must be provider or gateway');
            return usage(2);
        }
        const responseFile = values['--response-file'];
        const keyFile = values['--key-file'];
        const secretFile = values['--secret-file'];
        if (!responseFile || !values['--provider'] || !values['--model']) {
            console.error('model sign needs --response-file, --provider and --model');
            return usage(2);
        }
        if (source === 'provider' && (!keyFile || secretFile)) {
            console.error('model sign --source provider needs --key-file and no --secret-file');
            return usage(2);
        }
        if (source === 'gateway' && (!!keyFile === !!secretFile)) {
            console.error('model sign --source gateway needs exactly one of --key-file or --secret-file');
            return usage(2);
        }
        let response;
        try {
            response = fs.readFileSync(responseFile);
        } catch (e) {
            console.error('Cannot read --response-file: ' + e.message);
            return usage(2);
        }
        const input = {
            response,
            provider: values['--provider'],
            model: values['--model'],
            modelVersion: values['--model-version'],
            promptTemplateId: values['--prompt-template-id']
        };
        const signOpts = {};
        if (values['--kid'] !== undefined) signOpts.kid = values['--kid'];
        try {
            let signed;
            if (keyFile) {
                let pem;
                try { pem = fs.readFileSync(keyFile, 'utf8'); } catch (e) {
                    console.error('Cannot read --key-file: ' + e.message);
                    return usage(2);
                }
                signOpts.privateKey = pem;
                signed = source === 'provider'
                    ? provenance.signProviderResponse(input, signOpts)
                    : provenance.signGatewayResponse(input, signOpts);
            } else {
                let secret;
                try { secret = fs.readFileSync(secretFile, 'utf8'); } catch (e) {
                    console.error('Cannot read --secret-file: ' + e.message);
                    return usage(2);
                }
                secret = secret.replace(/\r?\n$/, '');
                if (!secret) {
                    console.error('--secret-file is empty');
                    return usage(2);
                }
                signOpts.secret = secret;
                signed = provenance.signGatewayResponse(input, signOpts);
            }
            console.log(JSON.stringify(signed, null, 2));
            process.exit(0);
        } catch (e) {
            console.error((e.code ? '[' + e.code + '] ' : '') + e.message);
            process.exit(1);
        }
    }

    if (sub === 'verify' || sub === 'check') {
        const verifyTakes = new Set(['--attestation-file', '--response-file']);
        const verifyValues = {};
        for (let i = 1; i < args.length; i++) {
            const token = args[i];
            if (token === '--json') continue;
            if (!token.startsWith('--')) {
                console.error('Unexpected argument: ' + token);
                return usage(2);
            }
            if (!verifyTakes.has(token)) {
                console.error('Unknown option: ' + token);
                return usage(2);
            }
            const value = args[i + 1];
            if (value === undefined || value === '' || value.startsWith('--')) {
                console.error(token + ' needs a value');
                return usage(2);
            }
            verifyValues[token] = value;
            i++;
        }
        const attFile = verifyValues['--attestation-file'] || null;
        const responseFile = verifyValues['--response-file'] || null;
        if (attFile || responseFile) {
            if (!attFile || !responseFile) {
                console.error('model verify response mode needs both --response-file and --attestation-file');
                return usage(2);
            }
            return _verifyResponseFiles(provenance, attFile, responseFile);
        }
        const store = provenance.pins();
        let declared = null;
        let declaredError = null;
        try {
            declared = provenance.declared();
        } catch (e) {
            // A malformed declaration is a refusal, not "no model": the typo
            // must not read as a clean verification.
            declaredError = { code: e.code || 'E_MODEL_PROVENANCE_INVALID', message: e.message };
        }
        let state = 'match';
        let ok = true;
        let detail = '';
        let pinned = null;
        if (declaredError) {
            state = 'invalid-declaration';
            ok = false;
            detail = declaredError.message;
        } else if (store.unreadable) {
            state = 'unreadable';
            ok = false;
            detail = 'pin store unreadable: ' + store.unreadable;
        } else if (!declared) {
            state = 'undeclared';
            detail = 'no model is declared (VANT_MODEL_PROVIDER / VANT_MODEL unset) - nothing to compare';
        } else if (!store.pins[declared.provider]) {
            state = 'unpinned';
            detail = 'declared ' + declared.provider + '/' + declared.model + ' has no pin yet - pin it: vant model pin '
                + declared.provider + ' ' + declared.model + (declared.modelVersion ? ' --version ' + declared.modelVersion : '');
        } else {
            pinned = store.pins[declared.provider];
            const pinnedTemplate = pinned.promptTemplateId !== undefined ? pinned.promptTemplateId : null;
            const declaredTemplate = declared.promptTemplateId !== undefined ? declared.promptTemplateId : null;
            const sameModel = pinned.model === declared.model;
            const sameVersion = (pinned.modelVersion || null) === (declared.modelVersion || null);
            const sameTemplate = pinnedTemplate === declaredTemplate;
            if (!sameModel || !sameVersion || !sameTemplate) {
                state = 'drift';
                ok = false;
                detail = 'pinned ' + pinned.model + ' (' + (pinned.modelVersion || 'unversioned')
                    + ') but declared ' + declared.model + ' (' + (declared.modelVersion || 'unversioned') + ')';
                if (!sameTemplate) {
                    detail += ' (template pinned ' + (pinnedTemplate || 'none')
                        + ', declared ' + (declaredTemplate || 'none') + ')';
                }
            } else {
                detail = 'declared model matches the pin';
            }
        }
        const out = {
            ok,
            state,
            detail,
            declared,
            declaredError,
            pinned,
            file: store.file
        };
        if (jsonOut) console.log(JSON.stringify(out, null, 2));
        else {
            console.log((ok ? '✓ ' : '✗ ') + 'Model provenance: ' + state.toUpperCase() + ' - ' + detail);
            if (pinned) console.log('  Pin: ' + pinned.model + (pinned.modelVersion ? ' (' + pinned.modelVersion + ')' : '') + (pinned.at ? ', ' + pinned.at : ''));
            console.log('  File: ' + store.file);
        }
        process.exit(ok ? 0 : 1);
    }

    return usage(2);
}

run().catch((e) => {
    if (jsonOut) console.log(JSON.stringify({ ok: false, code: e.code || 'E_MODEL_PROVENANCE', error: e.message }, null, 2));
    else console.error((e.code ? '[' + e.code + '] ' : '') + e.message);
    process.exit(1);
});
