import { describe, expect, it } from "vitest";
import {
  onRequestGet as readSettings,
  onRequestPut as saveSettings,
} from "../functions/api/dashboard-settings";
import {
  DASHBOARD_SETTINGS_KEY,
  DEFAULT_DASHBOARD_SETTINGS,
  parseDashboardSettings,
  readDashboardSettings,
  shapeDashboardSettings,
  writeDashboardSettings,
} from "../functions/lib/dashboard-settings";
import { makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Round 176: the dashboard-wide Show private models setting. Reads default to
 * false and survive bad rows; writes require an admin account with an active
 * operator seat for the named property.
 */

type Store = KVStore & { rows: Map<string, string> };

function memoryStore(): Store {
  const rows = new Map<string, string>();
  return {
    rows,
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value) {
      rows.set(key, value);
    },
    async delete(key) {
      rows.delete(key);
    },
    async list(prefix) {
      return [...rows.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name }));
    },
  };
}

function ctx(
  store: KVStore | undefined,
  cookie: string,
  body?: unknown,
  method: "GET" | "PUT" = body === undefined ? "GET" : "PUT",
  property = "local",
): PagesContext {
  return {
    request: new Request(`https://dash.example/api/dashboard-settings?p=${property}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env: {
      ...(store ? { [KV_BINDING]: store } : {}),
      VANT_EMAIL_SALT: "salt",
    },
    params: {},
  } as unknown as PagesContext;
}

async function sessionForEmail(
  store: KVStore,
  email: string,
): Promise<{ sid: string; role: "admin" | "viewer" }> {
  const accounts = makeAccounts(store, "salt");
  const sent = await accounts.requestOtp(email);
  if (sent.verdict !== "send") throw new Error("expected OTP send");
  const made = await accounts.verifyOtp(email, sent.code);
  if (made.verdict !== "ok") throw new Error("expected OTP ok");
  return { sid: made.sessionId, role: made.account.role };
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: string }).error;
}

describe("dashboard settings store", () => {
  it("defaults to hiding private models and tolerates missing or corrupt rows", async () => {
    const store = memoryStore();
    expect(await readDashboardSettings(store)).toEqual(DEFAULT_DASHBOARD_SETTINGS);
    store.rows.set(DASHBOARD_SETTINGS_KEY, "not json");
    expect(await readDashboardSettings(store)).toEqual({ showPrivateModels: false });
    store.rows.set(DASHBOARD_SETTINGS_KEY, JSON.stringify({ showPrivateModels: "yes" }));
    expect(await readDashboardSettings(store)).toEqual({ showPrivateModels: false });
    expect(parseDashboardSettings({ showPrivateModels: true })).toEqual({ showPrivateModels: true });
  });

  it("writes a strict boolean shape and rejects other request shapes", async () => {
    const store = memoryStore();
    await writeDashboardSettings(store, { showPrivateModels: true });
    expect(await readDashboardSettings(store)).toEqual({ showPrivateModels: true });
    expect(shapeDashboardSettings({ showPrivateModels: true })).toEqual({
      ok: true,
      settings: { showPrivateModels: true },
    });
    expect(shapeDashboardSettings({ showPrivateModels: "true" })).toMatchObject({ ok: false });
    expect(shapeDashboardSettings({})).toMatchObject({ ok: false });
    expect(shapeDashboardSettings(null)).toMatchObject({ ok: false });
  });
});

describe("/api/dashboard-settings", () => {
  it("GET returns the default or saved dashboard setting", async () => {
    const store = memoryStore();
    const initial = await readSettings(ctx(store, ""));
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ settings: { showPrivateModels: false } });

    await writeDashboardSettings(store, { showPrivateModels: true });
    const saved = await readSettings(ctx(store, ""));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ settings: { showPrivateModels: true } });

    const noStore = await readSettings(ctx(undefined, ""));
    expect(noStore.status).toBe(200);
    expect(await noStore.json()).toMatchObject({
      settings: { showPrivateModels: false },
      error: "E_STORE_UNCONFIGURED",
    });
  });

  it("PUT requires an admin account with an active operator seat", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    expect(admin.role).toBe("admin");
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    expect(viewer.role).toBe("viewer");
    const cookie = `bdash_session=${admin.sid}`;

    const signedOut = await saveSettings(ctx(store, "", { showPrivateModels: true }));
    expect(signedOut.status).toBe(401);
    expect(await errorCode(signedOut)).toBe("E_NO_SESSION");

    const viewerRes = await saveSettings(
      ctx(store, `bdash_session=${viewer.sid}`, { showPrivateModels: true }),
    );
    expect(viewerRes.status).toBe(403);
    expect(await errorCode(viewerRes)).toBe("E_FORBIDDEN");

    const adminNoSeat = await saveSettings(ctx(store, cookie, { showPrivateModels: true }));
    expect(adminNoSeat.status).toBe(403);
    expect(await errorCode(adminNoSeat)).toBe("E_OPERATOR_SEAT_REQUIRED");

    const accounts = makeAccounts(store, "salt");
    await accounts.bindToken(admin.sid, "local", "vguest_aaaaaaaaaaaaaaaaaaaaaaaa_" + "c".repeat(24));
    const guestSeat = await saveSettings(ctx(store, cookie, { showPrivateModels: true }));
    expect(guestSeat.status).toBe(403);
    expect(await errorCode(guestSeat)).toBe("E_OPERATOR_SEAT_REQUIRED");

    const operatorToken = "vopcap_aaaaaaaaaaaaaaaaaa_" + "b".repeat(64);
    await accounts.bindToken(admin.sid, "local", operatorToken, "operator", 3600);
    const saved = await saveSettings(ctx(store, cookie, { showPrivateModels: true }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, settings: { showPrivateModels: true } });

    const probe = await readSettings(ctx(store, ""));
    expect(await probe.json()).toEqual({ settings: { showPrivateModels: true } });

    const badShape = await saveSettings(ctx(store, cookie, { showPrivateModels: "yes" }));
    expect(badShape.status).toBe(400);
    expect(await errorCode(badShape)).toContain("E_DASHBOARD_SETTINGS_SHAPE");
  });
});
