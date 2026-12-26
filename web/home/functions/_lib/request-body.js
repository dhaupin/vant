/**
 * request-body.js (vant-home)
 * ============================
 * Read a Pages Function request body under a hard UTF-8 byte cap before
 * buffering it whole. `request.json()` buffers whatever the client sends,
 * so a declared cap inside the handler (the paste cap, the admin key check)
 * never stopped a giant body from burning edge memory and CPU first.
 *
 * Two layers:
 *   - an early refusal when a numeric Content-Length already exceeds the cap;
 *   - a streamed reader that cancels on the first chunk past the cap, so a
 *     chunked or lying body cannot grow past it either.
 *
 * Returns { ok: true, text } or { ok: false, tooLarge: true, limit }.
 */

const encoder = new TextEncoder();

export async function readTextCapped(request, maxBytes) {
    const limit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
    if (limit <= 0) throw new RangeError('maxBytes must be a positive number');

    const headers = request && request.headers;
    const declared = headers && typeof headers.get === 'function'
        ? headers.get('content-length')
        : null;
    if (declared !== null && declared !== undefined && declared !== '') {
        const n = Number(declared);
        if (Number.isFinite(n) && n > limit) return { ok: false, tooLarge: true, limit };
    }

    const stream = request && request.body;
    if (!stream || typeof stream.getReader !== 'function') {
        const text = request && typeof request.text === 'function' ? await request.text() : '';
        if (encoder.encode(text).byteLength > limit) return { ok: false, tooLarge: true, limit };
        return { ok: true, text };
    }

    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
            total += chunk.byteLength;
            if (total > limit) {
                try { await reader.cancel(); } catch (_e) { /* stream already closed */ }
                return { ok: false, tooLarge: true, limit };
            }
            chunks.push(chunk);
        }
    } finally {
        try { reader.releaseLock(); } catch (_e) { /* already released */ }
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(bytes) };
}

/** Same cap, then JSON.parse. Invalid JSON answers { ok: true, value: null }. */
export async function readJsonCapped(request, maxBytes) {
    let read;
    try {
        read = await readTextCapped(request, maxBytes);
    } catch (_e) {
        return { ok: true, value: null };
    }
    if (!read.ok) return read;
    try {
        return { ok: true, value: JSON.parse(read.text) };
    } catch (_e) {
        return { ok: true, value: null };
    }
}
