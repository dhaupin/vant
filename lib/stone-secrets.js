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
    { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{40,}=*/ },
    // (T1058) a JWT is a bearer credential: three dot-separated base64url segments
    { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ }
];

const WARN = [
    { id: 'secret-assign', re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*(?:["'][A-Za-z0-9_\-./+=&%#@!]{16,}["']|(?=[A-Za-z0-9_\-./+=&%#@!]*\d)[A-Za-z0-9_\-./+=&%#@!]{16,})/i }
];

const PLACEHOLDER = /(example|placeholder|dummy|sample|your[-_]?|xxx+|<[a-z-]+>|\.\.\.|redacted|changeme|test[-_]?token|fake)/i;

/**
 * The placeholder exemption applies to the MATCHED text only.
 *
 * It used to test the whole line, so one word anywhere on it ("a url of
 * https://api.example.com", a comment saying "your token goes here") blinded
 * the scan for every secret on that line: a real token beside a sample URL
 * read clean. Prose about a token is not evidence that the token is fake, so
 * the exemption now has to be inside the secret-shaped text itself.
 */
function isPlaceholder(match) {
    return PLACEHOLDER.test(String(match || ''));
}

/**
 * A PEM header is a key only when a base64 body follows it. The window is
 * characters, not lines, so a one-line JSON document (a brain file sealed as
 * a single line) is scanned the same as a pretty-printed one.
 */
function bodyFollows(text, index, length) {
    return /[A-Za-z0-9+/=]{40,}/.test(text.slice(index + length, index + length + 240));
}

/** The prefix is not the secret; four characters of shape is all a report needs. */
function redact(match) {
    const text = String(match || '');
    return text.length <= 6 ? '***' : text.slice(0, 6) + '\u2026';
}

function matchAll(text, list) {
    const found = [];
    if (typeof text !== 'string' || !text) return found;
    const lines = text.split('\n');
    const offsets = [];
    let offset = 0;
    for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
    for (const p of list) {
        const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(line)) !== null) {
                if (m[0] === '') { re.lastIndex++; continue; }
                if (isPlaceholder(m[0])) continue;
                if (p.needsBody && !bodyFollows(text, offsets[i] + m.index, m[0].length)) continue;
                found.push({ kind: p.id, line: i + 1, sample: redact(m[0]) });
                break;
            }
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
 * so the operator can go straight to the record. A cycle is skipped; a getter
 * that throws is skipped and counted as unreadable (`truncated: true`), never
 * crashes a mint. An incomplete scan is not a clean scan.
 */
function scanPayload(payload, opts = {}) {
    const limit = Number.isFinite(opts.limit) ? opts.limit : 200;
    const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 64;
    const findings = [];
    const seen = new Set();
    // A scan that stopped early is not a clean scan. The caller can refuse on
    // this instead of trusting a count it never had a chance to earn.
    let skippedDeep = 0;
    let skippedLimit = 0;
    let skippedUnreadable = 0;

    const walk = (value, at, depth) => {
        if (findings.length >= limit) { skippedLimit++; return; }
        if (depth > maxDepth) { skippedDeep++; return; }
        if (typeof value === 'string') {
            for (const f of scanText(value)) findings.push({ ...f, path: at });
            if (opts.includeWarn) for (const f of scanTextWarn(value)) findings.push({ ...f, path: at, warn: true });
            return;
        }
        if (!value || typeof value !== 'object') return;
        if (seen.has(value)) return;
        seen.add(value);
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                let v;
                try { v = value[i]; } catch (_e) { skippedUnreadable++; continue; }
                walk(v, at + '[' + i + ']', depth + 1);
            }
            return;
        }
        for (const key of Object.keys(value)) {
            let child;
            try { child = value[key]; } catch (_e) { skippedUnreadable++; continue; }
            walk(child, at ? at + '.' + key : key, depth + 1);
        }
    };

    walk(payload, '', 0);
    return {
        count: findings.filter((f) => !f.warn).length,
        warns: findings.filter((f) => f.warn).length,
        findings,
        truncated: skippedDeep > 0 || skippedLimit > 0 || skippedUnreadable > 0,
        skippedDeep,
        skippedLimit,
        skippedUnreadable,
        maxDepth
    };
}

module.exports = {
    scanText, scanTextWarn, scanPayload, REFUSE, WARN, redact,
    isPlaceholder, bodyFollows, PLACEHOLDER
};
