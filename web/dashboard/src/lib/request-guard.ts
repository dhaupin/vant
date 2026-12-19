/**
 * Shared browser request guard: single-flight dedupe and a small burst budget.
 * The edge bridge and pod door stay the authority; this layer stops one tab
 * from spending its retry budget on double-clicks, duplicate mounts, or a
 * tight loop before the wire sees it.
 */

export class RequestGuardError extends Error {
  readonly code = "E_CLIENT_THROTTLED";
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("The dashboard is sending requests too quickly. Wait a moment, then try again.");
    this.name = "RequestGuardError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface RequestGuardOptions {
  maxRequests?: number;
  windowMs?: number;
  now?: () => number;
}

export class RequestGuard {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private hits: number[] = [];

  constructor(options: RequestGuardOptions = {}) {
    this.maxRequests = options.maxRequests ?? 120;
    this.windowMs = options.windowMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;

    const now = this.now();
    this.hits = this.hits.filter((t) => now - t < this.windowMs);
    if (this.hits.length >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this.hits[0] + this.windowMs - now) / 1000));
      return Promise.reject(new RequestGuardError(retryAfterSeconds));
    }
    this.hits.push(now);

    let promise: Promise<T>;
    promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  reset(): void {
    this.inFlight.clear();
    this.hits = [];
  }
}

export const requestGuard = new RequestGuard();

/** Stable JSON for request keys: sorted object keys, with a fallback for non-JSON input. */
export function stableKey(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      // A null prototype, not `{}`: `out["__proto__"] = x` on a plain object
      // re-parents the copy and DROPS the key, so two payloads that differ
      // only under `__proto__` produced the SAME single-flight key and the
      // second request was answered with the first one's response.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        out[key] = sort((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  try {
    return JSON.stringify(sort(value)) ?? String(value);
  } catch {
    return "[unserializable]";
  }
}
