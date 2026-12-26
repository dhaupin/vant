/**
 * One shared request-body reader for the JSON API routes.
 *
 * Every JSON POST/PUT route carries the doors' 1 MiB UTF-8 byte cap. A
 * declared Content-Length is checked first as a cheap refusal, then the
 * streamed byte count is the enforcement: a multi-MB body is cancelled
 * before JSON.parse can buffer it in the Worker.
 */

export const BODY_LIMIT_BYTES = 1024 * 1024; // 1 MiB

export type BodyText =
  | { ok: true; text: string }
  | { ok: false; tooLarge: true };

/** The typed 413 for an oversized request body (same shape on every route). */
export function bodyTooLargeResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "E_BODY_TOO_LARGE",
      detail: "The request body is too large. The limit is 1 MiB.",
    }),
    {
      status: 413,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    },
  );
}

function declaredTooLarge(request: Request, limit: number): boolean {
  const raw = request.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return false;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > limit;
}

/** Read the request body as UTF-8 text, refusing once bytes exceed the cap. */
export async function readBodyText(
  request: Request,
  limit = BODY_LIMIT_BYTES,
): Promise<BodyText> {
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
    // An aborted or broken request stream is an empty body: callers answer
    // their own typed 400 body refusal, never a 500.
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

/** Release an upstream answer body the relay will not read (for example a
 *  redirect answer). */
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

export type JsonBody =
  | { ok: true; value: unknown }
  | { ok: false; tooLarge: boolean };

/** Read + parse JSON under the shared cap. `tooLarge` maps to the 413. */
export async function readJsonBody(
  request: Request,
  limit = BODY_LIMIT_BYTES,
): Promise<JsonBody> {
  const raw = await readBodyText(request, limit);
  if (!raw.ok) return { ok: false, tooLarge: true };
  try {
    return { ok: true, value: JSON.parse(raw.text) as unknown };
  } catch {
    return { ok: false, tooLarge: false };
  }
}
