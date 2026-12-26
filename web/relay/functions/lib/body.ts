/**
 * Streamed request-body cap for the solo relay edge.
 *
 * A declared Content-Length over the limit refuses before the body is read.
 * A streamed body with no declared length is read chunk by chunk and
 * cancelled once the UTF-8 byte count crosses the cap, so one request
 * cannot make the isolate buffer an unbounded body just to answer 413.
 */

export type BodyText =
    | { ok: true; text: string }
    | { ok: false; tooLarge: true };

function declaredTooLarge(request: Request, limit: number): boolean {
    const raw = request.headers.get("content-length");
    if (raw === null || !/^\d+$/.test(raw.trim())) return false;
    const n = Number(raw.trim());
    return Number.isFinite(n) && n > limit;
}

export async function readBodyText(request: Request, limit: number): Promise<BodyText> {
    if (declaredTooLarge(request, limit)) return { ok: false, tooLarge: true };
    const body = request.body;
    if (!body) return { ok: true, text: "" };
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > limit) {
                try {
                    await reader.cancel();
                } catch {
                    // stream already closed
                }
                return { ok: false, tooLarge: true };
            }
            chunks.push(value);
        }
    } catch {
        // An aborted or broken request stream is an empty body: the caller
        // answers its own typed 400 refusal, never a 500.
        return { ok: true, text: "" };
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(bytes) };
}

export type CappedResponse =
    | { ok: true; text: string }
    | { ok: false; tooLarge: boolean };

/** Release an upstream answer body the relay will not read (redirects, non-2xx). */
export async function cancelResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // stream already closed
    }
}

/** Read an upstream answer under a byte cap, cancelling the stream on overflow. */
export async function readCappedResponse(response: Response, limit: number): Promise<CappedResponse> {
    const declared = response.headers.get("content-length");
    if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > limit) {
        try {
            await response.body?.cancel();
        } catch {
            // stream already closed
        }
        return { ok: false, tooLarge: true };
    }
    const body = response.body;
    if (!body) return { ok: true, text: "" };
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > limit) {
                try {
                    await reader.cancel();
                } catch {
                    // stream already closed
                }
                return { ok: false, tooLarge: true };
            }
            chunks.push(value);
        }
    } catch {
        return { ok: false, tooLarge: false };
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(bytes) };
}
