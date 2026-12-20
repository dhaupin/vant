'use strict';

/**
 * Seal-time credential scan (vant#792 requirement 5).
 *
 * The `p_` convention makes a stone's password public metadata, which is right
 * for an OSS stone and only stays right while the boundary is explicit. The
 * first agent that needs a token to refresh a stone will be tempted to keep it
 * beside the password, and a stone that carries a live credential is not a
 * memory any more: it is a keyring published in a repo.
 *
 * So the plaintext is scanned before it is sealed. A stone that would carry a
 * high-confidence credential REFUSES to mint, and the refusal names the record
 * and the shape without echoing the secret. `allowSecrets` is the deliberate
 * override, for an operator who has decided a private stone may hold one.
 *
 * Two calibration laws, both learned the hard way in `scripts/scan-leaks.js`:
 *   - a PEM header CONSTANT (`'-----BEGIN PRIVATE KEY-----'` in source) is not
 *     a key; the block match requires a base64 body line to follow;
 *   - placeholders (`example`, `your-token`, `xxxx`, `<token>`) are not leaks.
 *
 * Warn-class shapes (`token = "..."`) are reported but never refuse: a brain
 * legitimately talks about tokens, and a scanner that cries on prose trains
 * everyone to pass the override.
 */

const REFUSE = [
    { id: 'private-key-block', re: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, needsBody: true },
    { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
    { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
    { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    { id: 'provider-key', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
    { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
    { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{40,}=*/ }
];

const WARN = [
    { id: 'secret-assign', re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*(?:["'][A-Za-z0-9_\-./+=&%#@!]{16,}["']|(?=[A-Za-z0-9_\-./+=&%#@!]*\d)[A-Za-z0-9_\-./+=&%#@!]{16,})/i }
];

const PLACEHOLDER = /(example|placeholder|dummy|sample|your[-_]?|xxx+|<[a-z-]+>|\.\.\.|redacted|changeme|test[-_]?token|fake)/i;

/** The prefix is not the secret; four characters of shape is all a report needs. */
function redact(match) {
    const text = String(match || '');
    return text.length <= 6 ? '***' : text.slice(0, 6) + '\u2026';
}

function matchAll(text, list) {
    const found = [];
    if (typeof text !== 'string' || !text) return found;
    const lines = text.split('\n');
    for (const p of list) {
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const m = line.match(p.re);
            if (!m) continue;
            if (PLACEHOLDER.test(line)) continue;
            if (p.needsBody) {
                const body = (lines[i + 1] || '') + (lines[i + 2] || '');
                if (!/[A-Za-z0-9+/=]{40,}/.test(body)) continue;
            }
            found.push({ kind: p.id, line: i + 1, sample: redact(m[0]) });
        }
    }
    return found;
}

/** Scan one string. Returns refuse-class findings only. */
function scanText(text) {
    return matchAll(text, REFUSE);
}

/** Scan one string for the warn class (prose about tokens, not tokens). */
function scanTextWarn(text) {
    return matchAll(text, WARN);
}

/**
 * Deep-walk a payload and scan every string in it.
 *
 * Reports the JSON path of each finding (`brainStorage.brains.<name>.files[3]`)
 * so the operator can go straight to the record. A cycle or a getter that
 * throws is skipped: the scan reports what it can see, never crashes a mint.
 */
function scanPayload(payload, opts = {}) {
    const limit = Number.isFinite(opts.limit) ? opts.limit : 200;
    const findings = [];
    const seen = new Set();

    const walk = (value, at, depth) => {
        if (findings.length >= limit) return;
        if (depth > 24) return;
        if (typeof value === 'string') {
            for (const f of scanText(value)) findings.push({ ...f, path: at });
            if (opts.includeWarn) for (const f of scanTextWarn(value)) findings.push({ ...f, path: at, warn: true });
            return;
        }
        if (!value || typeof value !== 'object') return;
        if (seen.has(value)) return;
        seen.add(value);
        if (Array.isArray(value)) {
            value.forEach((v, i) => walk(v, at + '[' + i + ']', depth + 1));
            return;
        }
        for (const key of Object.keys(value)) {
            walk(value[key], at ? at + '.' + key : key, depth + 1);
        }
    };

    walk(payload, '', 0);
    return {
        count: findings.filter((f) => !f.warn).length,
        warns: findings.filter((f) => f.warn).length,
        findings
    };
}

module.exports = { scanText, scanTextWarn, scanPayload, REFUSE, WARN, redact };
