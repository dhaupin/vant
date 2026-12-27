import type { KVNamespaceLike, PagesContext } from "../types";

/**
 * The account store access (prd-web.md 3.5, build-day decision): the
 * binding is K V, chosen at build time over D1 because codes and
 * sessions need native TTLs and the map stays tiny. The binding NAME is
 * the only thing code knows - `BOLETE_KV` is configured in Pages
 * settings per deployment (prd-web.md 3.7: zero wrangler strings).
 * Missing binding = a typed 503 the UI renders honestly, never a
 * pretend record.
 */

export const KV_BINDING = "BOLETE_KV";

export class StoreUnavailableError extends Error {
  constructor(message?: string, options?: { cause?: unknown }) {
    super(
      message ??
        `This site's account store is not set up. Add a ${KV_BINDING} binding in the Pages project settings.`,
      options,
    );
    this.name = "StoreUnavailable";
  }
}

/** A configured binding answered an operation by failing (network, quota,
 *  platform error). The failure is typed and still an instance of
 *  StoreUnavailableError so existing route catches answer one honest 503
 *  shape instead of leaking a raw 500 or pretending the store is empty. */
export class StoreFailureError extends StoreUnavailableError {
  readonly code = "E_STORE_FAILURE";

  constructor(cause?: unknown) {
    super("The account store could not be reached. Try again later.", { cause });
    this.name = "StoreFailureError";
  }
}

/** One typed 503 JSON shape for every configured/missing KV failure. Route
 *  handlers map store errors through this helper so a failing KV get/list/put
 *  never escapes as an unhandled rejection or a bare HTML 500. */
export function storeErrorResponse(error: unknown): Response | null {
  if (!(error instanceof StoreUnavailableError)) return null;
  const code = error instanceof StoreFailureError ? "E_STORE_FAILURE" : "E_STORE_UNCONFIGURED";
  return new Response(JSON.stringify({ error: code, detail: error.message }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export interface KVStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<Array<{ name: string }>>;
}

/** What a REAL Workers KV namespace answers from list(): a page object
 *  with cursor pagination - not the plain row array the KVStore
 *  contract (and every consumer) speaks. The adapter lives HERE, the
 *  one choke point every store consumer rides (accounts roster, audit
 *  ledger), instead of trusting the wishful declaration. Live-caught
 *  2026-11-02 on brain.creadev.org: /api/users answered 500 because
 *  listAccounts().map() hit this page object; the in-test memory
 *  stores hid it because they already answered the array shape. */
interface RealListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

interface RealListPage {
  keys?: Array<{ name?: string }>;
  list_complete?: boolean;
  cursor?: string;
}

/** Bounded paging: at most 100 x 1000 keys per request-path call.
 *  Honesty over unbounded traversal. */
const MAX_LIST_PAGES = 100;

/** TRUE when the BOLETE_KV binding has every method the account store calls.
 *  provider.ts's storeReady check asks THIS helper, so the two readiness
 *  laws cannot drift apart (a binding without list() answers 503 here). */
export function kvBindingReady(env: Record<string, unknown>): boolean {
  const binding = env[KV_BINDING];
  if (!binding || typeof binding !== "object") return false;
  const ns = binding as Partial<KVNamespaceLike>;
  return (
    typeof ns.get === "function" &&
    typeof ns.put === "function" &&
    typeof ns.delete === "function" &&
    typeof ns.list === "function"
  );
}

/** The deployment leaves the binding undefined until an owner attaches
 *  it; callers treat that as a STATE (typed refusal), not a crash. */
export function storeFor(context: PagesContext): KVStore {
  if (!kvBindingReady(context.env)) throw new StoreUnavailableError();
  const ns = context.env[KV_BINDING] as Partial<KVNamespaceLike>;
  const get = (ns.get as (key: string) => Promise<string | null>).bind(ns);
  const put = (ns.put as (
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ) => Promise<void>).bind(ns);
  const del = (ns.delete as (key: string) => Promise<void>).bind(ns);
  // The runtime's list() takes the OBJECT-options form; the declared
  // KVNamespaceLike is the wish. Narrow cast at the one call site.
  // (wave 19.19) get/put/delete are .bind()-ed above, but list was left
  // detached - the one prod-only 500 left standing: every test shim
  // hangs list on a plain object (a free function), while the REAL
  // workerd namespace is a class-backed platform object whose methods
  // need `this`. A detached ns.list(...) threw inside the adapter on
  // EVERY production list call - /api/users and /api/audit answered
  // bare "error code: 1101" for live admin sessions while
  // /api/auth/session (which never lists) sailed through 200.
  // Live-caught 2026-11-02 by signing in as the operator and bracketing
  // the failure between fake-cookie (typed 401) and the roster/audit
  // routes: same binding, same get() - only the detached list was left.
  const realList = (ns.list as unknown as (
    options: RealListOptions,
  ) => Promise<Array<{ name: string }> | RealListPage>).bind(ns);

  // The pages-walk helper + the dual-contract normalization (wave 19.22):
  // the OBJECT-options call is the real workerd law, but the plain-object
  // test shims (and the cyber page adapters) speak the positional-prefix
  // KVStore contract - live-caught by the crashtest run root: a positional
  // shim given the object form prefix-matches the literal
  // "[object Object]" and answers an honest-looking empty array, which
  // the roster/audit inboxes dutifully read back as count=0. So: ask
  // object-first; whenever the object answer is an ARRAY (could be an
  // honest array-shaped store, could be a positional shim silently lying
  // empty), re-ask positionally and prefer whichever answer carries rows.
  // A real namespace NEVER answers an array, so the page-walk only ever
  // serves the platform binding.
  const normalizeRows = (
    answer: Array<{ name: string }> | RealListPage | undefined,
  ): Array<{ name: string }> | null => {
    if (Array.isArray(answer)) {
      // A row shaped wrong (null, primitive, non-string name) is skipped,
      // never dereferenced into a raw TypeError out of the roster/audit path.
      const rows: Array<{ name: string }> = [];
      for (const r of answer as unknown[]) {
        const name = r && typeof r === "object" ? (r as { name?: unknown }).name : undefined;
        if (typeof name === "string") rows.push({ name });
      }
      return rows;
    }
    if (answer && typeof answer === "object" && Array.isArray(answer.keys)) {
      const rows: Array<{ name: string }> = [];
      for (const k of answer.keys as unknown[]) {
        const name = k && typeof k === "object" ? (k as { name?: unknown }).name : undefined;
        if (typeof name === "string") rows.push({ name });
      }
      return rows;
    }
    return null; // not a shape we can read
  };
  const callPositional = async (
    prefix: string,
  ): Promise<{ rows: Array<{ name: string }> | null; error?: unknown }> => {
    try {
      const answer = (await (realList as unknown as (p: string) => Promise<unknown>)(prefix)) as
        | Array<{ name: string }>
        | RealListPage
        | undefined;
      return { rows: normalizeRows(answer) };
    } catch (error) {
      return { rows: null, error };
    }
  };
  const failure = (cause: unknown): StoreUnavailableError =>
    cause instanceof StoreUnavailableError ? cause : new StoreFailureError(cause);

  return {
    async get(key) {
      try {
        return await get(key);
      } catch (error) {
        throw failure(error);
      }
    },
    async put(key, value, options) {
      try {
        await put(key, value, options);
      } catch (error) {
        throw failure(error);
      }
    },
    async delete(key) {
      try {
        await del(key);
      } catch (error) {
        throw failure(error);
      }
    },
    async list(prefix) {
      let objectAnswer: Awaited<ReturnType<typeof realList>> | undefined;
      let objectError: unknown;
      try {
        objectAnswer = await realList({ prefix, limit: 1000 });
      } catch (error) {
        objectError = error;
      }
      if (objectError !== undefined) {
        // The binding tolerates only the positional contract on this
        // shelf (old adapters, custom shims): read positionally and
        // normalize whatever shape comes back. If that fails too, the
        // store is failing, not empty: surface the typed failure.
        const positional = await callPositional(prefix);
        if (positional.rows) return positional.rows;
        throw failure(positional.error ?? objectError);
      }
      if (!objectAnswer || typeof objectAnswer !== "object") {
        // A null/primitive page answer is not a page; try the positional
        // contract once, then answer an honest empty list.
        const positional = await callPositional(prefix);
        if (positional.rows) return positional.rows;
        if (positional.error !== undefined) throw failure(positional.error);
        return [];
      }
      if (!Array.isArray(objectAnswer)) {
        // The platform page-walk path (real workerd namespaces only).
        const rows: Array<{ name: string }> = [];
        let page: unknown = objectAnswer;
        try {
          for (let i = 0; i < MAX_LIST_PAGES; i++) {
            if (!page || typeof page !== "object") return rows;
            const current = page as RealListPage;
            const keys = Array.isArray(current.keys) ? current.keys : [];
            for (const key of keys as unknown[]) {
              const name = key && typeof key === "object" ? (key as { name?: unknown }).name : undefined;
              if (typeof name === "string") rows.push({ name });
            }
            if (current.list_complete) return rows;
            if (typeof current.cursor !== "string") return rows; // nothing to follow; stop quietly
            page = await realList({ prefix, cursor: current.cursor, limit: 1000 });
          }
        } catch (error) {
          throw failure(error);
        }
        return rows;
      }
      // Array answer: ambiguous between "honest array-shaped store" and
      // "positional shim that silently returned [] for the object arg".
      // The positional re-ask decides: whoever holds more truth rides.
      const objectRows = normalizeRows(objectAnswer) ?? [];
      const positional = await callPositional(prefix);
      if (positional.rows && positional.rows.length > objectRows.length) return positional.rows;
      return objectRows;
    },
  };
}
