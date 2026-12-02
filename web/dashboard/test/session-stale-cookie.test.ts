import { describe, expect, it } from "vitest";
import { onRequestPost as bindSession } from "../functions/api/session";
import { emailHashFor, makeAccounts } from "../functions/lib/accounts";
import { podTokenFor } from "../functions/lib/bridge";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * A bdash_session cookie whose server-side session is GONE (expired, or the
 * KV namespace was re-bound/cleared) is "no account session" - not "a
 * disabled account". accountActive() answers false for both, and the two
 * token paths read that false as DISABLED:
 *   - POST /api/session answered 403 E_ACCOUNT_DISABLED "this account is
 *     disabled" instead of the unbound legacy path (`if (session)` right
 *     below it shows that path was meant for a missing session);
 *   - podTokenFor returned null before reaching the raw-token cookie, the
 *     documented third step of its resolution order.
 * A LIVE session on a disabled account must keep refusing at both.
 */

function memoryStore(): KVStore {
  const rows = new Map<string, string>();
  return {
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value, _options) {
      void _options;
      rows.set(key, value);
    },
    async delete(key) {
      rows.delete(key);
    },
    async list(prefix) {
      return [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    },
  };
}

const TOKEN = "vguest_" + "t".repeat(24);

function ctx(store: KVStore, cookie: string, body?: unknown): PagesContext {
  return {
    request: new Request("https://dash.example/api/session?p=local", {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env: { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt" },
    params: {},
  };
}

async function disabledSession(store: KVStore): Promise<string> {
  const accounts = makeAccounts(store, "salt");
  const sent = await accounts.requestOtp("gone@x.dev");
  if (sent.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp("gone@x.dev", sent.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  await accounts.setAccountStatus(await emailHashFor("gone@x.dev", "salt"), "disabled");
  return made.sessionId;
}

describe("a dead session cookie is no session, not a disabled account", () => {
  it("POST /api/session with a stale cookie takes the unbound path (never E_ACCOUNT_DISABLED)", async () => {
    const res = await bindSession(ctx(memoryStore(), "bdash_session=bsess_gone", { token: TOKEN }));
    const body = (await res.json()) as { ok?: boolean; bound?: boolean; error?: string };
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, bound: false });
    expect(res.headers.get("Set-Cookie")).toContain("vg_session_local=");
  });

  it("podTokenFor falls through a stale session to the raw-token cookie", async () => {
    const c = ctx(memoryStore(), `bdash_session=bsess_gone; vg_session_local=${TOKEN}`);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBe(TOKEN);
  });

  it("a LIVE session on a disabled account still refuses at both", async () => {
    const store = memoryStore();
    const sid = await disabledSession(store);
    const res = await bindSession(ctx(store, `bdash_session=${sid}`, { token: TOKEN }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("E_ACCOUNT_DISABLED");
    const c = ctx(store, `bdash_session=${sid}; vg_session_local=${TOKEN}`);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
  });
});
