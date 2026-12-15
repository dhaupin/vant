#!/usr/bin/env node
/**
 * dev-mail-sink.js — dependency-free local OTP mailbox for the preview stack.
 *
 * DEV ONLY. Not a deploy artifact and not a production command.
 *
 * The dashboard's existing email sender accepts EMAIL_WEBHOOK_URL and POSTs
 * JSON { to, subject, text } (web/dashboard/functions/lib/email.ts). This
 * module listens on loopback 127.0.0.2 (default port 5468,
 * VANT_DEV_MAIL_PORT) and:
 *   POST /otp     accept one message, keep only the latest in memory, print
 *                 a dev-only recipient line (never writes repo files)
 *   GET  /latest  answer { ok: true, mail: { to, subject, text, at } | null }
 *                 so a local test/browser walk can read the 6-digit code
 *
 * No credentials, no persistence, no public bind. The dashboard stays the
 * sender; this is only the local delivery endpoint for the dev stack.
 */
'use strict';

const http = require('http');

const DEFAULT_HOST = '127.0.0.2';
const DEFAULT_PORT = 5468;
const MAX_BODY_BYTES = 64 * 1024;

function jsonResponse(res, status, payload, extraHeaders) {
    const body = JSON.stringify(payload);
    res.writeHead(status, Object.assign({
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': Buffer.byteLength(body),
    }, extraHeaders || {}));
    res.end(body);
}

/**
 * Start the loopback mail sink. Resolves to { server, host, port, url,
 * latest, close }. Port 0 picks a free port (tests).
 */
function startMailSink(options) {
    const opts = options || {};
    const host = opts.host || DEFAULT_HOST;
    const requestedPort = opts.port !== undefined ? Number(opts.port) : DEFAULT_PORT;
    const log = opts.log === undefined ? (line) => console.log(line) : opts.log;
    let latest = null;

    const server = http.createServer((req, res) => {
        let pathname = '';
        try {
            pathname = new URL(req.url || '/', 'http://dev-mail.local').pathname;
        } catch (e) {
            return jsonResponse(res, 400, { ok: false, error: 'E_BAD_URL' });
        }

        if (pathname === '/latest') {
            if (req.method !== 'GET') {
                return jsonResponse(res, 405, { ok: false, error: 'E_METHOD_NOT_ALLOWED' }, { Allow: 'GET' });
            }
            return jsonResponse(res, 200, { ok: true, mail: latest });
        }

        if (pathname !== '/otp') {
            return jsonResponse(res, 404, { ok: false, error: 'E_NOT_FOUND' });
        }
        if (req.method !== 'POST') {
            return jsonResponse(res, 405, { ok: false, error: 'E_METHOD_NOT_ALLOWED' }, { Allow: 'POST' });
        }

        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
            req.resume();
            return jsonResponse(res, 413, { ok: false, error: 'E_MAIL_TOO_LARGE' });
        }

        const chunks = [];
        let size = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            if (!tooLarge) chunks.push(chunk);
        });
        req.on('error', () => {
            if (!res.headersSent) jsonResponse(res, 400, { ok: false, error: 'E_BAD_BODY' });
        });
        req.on('end', () => {
            if (tooLarge) {
                return jsonResponse(res, 413, { ok: false, error: 'E_MAIL_TOO_LARGE' });
            }
            let parsed;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (e) {
                return jsonResponse(res, 400, { ok: false, error: 'E_BAD_BODY' });
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
                || typeof parsed.to !== 'string' || typeof parsed.subject !== 'string'
                || typeof parsed.text !== 'string') {
                return jsonResponse(res, 400, { ok: false, error: 'E_BAD_BODY' });
            }
            latest = {
                to: parsed.to,
                subject: parsed.subject,
                text: parsed.text,
                at: Date.now(),
            };
            if (log) log('[dev-mail] OTP requested for ' + parsed.to);
            return jsonResponse(res, 200, { ok: true });
        });
    });

    return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(requestedPort, host, () => {
            server.off('error', onError);
            const address = server.address();
            const port = address && typeof address === 'object' ? address.port : requestedPort;
            const url = `http://${host}:${port}`;
            let closed = false;
            const close = () => {
                if (closed) return Promise.resolve();
                closed = true;
                return new Promise((done) => server.close(() => done()));
            };
            resolve({
                server,
                host,
                port,
                url,
                latest: () => latest,
                close,
            });
        });
    });
}

module.exports = {
    DEFAULT_HOST,
    DEFAULT_PORT,
    MAX_BODY_BYTES,
    startMailSink,
};

if (require.main === module) {
    const port = Number(process.env.VANT_DEV_MAIL_PORT || DEFAULT_PORT);
    startMailSink({ port })
        .then((sink) => {
            console.log('[dev-mail] sink listening on ' + sink.url + ' (POST /otp, GET /latest)');
            const stop = () => sink.close().then(() => process.exit(0));
            process.on('SIGINT', stop);
            process.on('SIGTERM', stop);
        })
        .catch((err) => {
            console.error('[dev-mail] failed to start:', err && err.message ? err.message : err);
            process.exit(1);
        });
}
