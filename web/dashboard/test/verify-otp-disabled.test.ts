import { describe, expect, it } from "vitest";
import { onRequestPost } from "../functions/api/auth/verify-otp";
import { emailHashFor, keys, makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import { PROVIDER_ENV_KEYS } from "../functions/lib/provider";
import type { PagesContext } from "../functions/types";

/**
 * POST /api/auth/verify-otp for a DISABLED account: the typed 403 carries a
 * support sentence ONLY when EMAIL_SUPPORT is set, and it names the mailbox
 * (the value), never anything else. Regression: the route tested the
 * module-scope `support` FUNCTION instead of calling it, so the detail always
 * carried " - reach the operator at function support(context) {...}" - the
 * handler's own source text - with or without EMAIL_SUPPORT.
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

/** A disabled account with a fresh, valid code waiting for it. */
async function disabledWithCode(store: KVStore): Promise<string> {
  const accounts = makeAccounts(store, "salt");
  const first = await accounts.requestOtp("gone@x.dev");
  if (first.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp("gone@x.dev", first.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  const eh = await emailHashFor("gone@x.dev", "salt");
  await accounts.setAccountStatus(eh, "disabled");
  await store.delete(keys.throttle(eh));
  const again = await accounts.requestOtp("gone@x.dev");
  if (again.verdict !== "send") throw new Error("expected send #2");
  return again.code;
}

async function verify(store: KVStore, code: string, env: Record<string, unknown> = {}) {
  const context: PagesContext = {
    request: new Request("https://brain.example/api/auth/verify-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify({ email: "gone@x.dev", code }),
    }),
    env: { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt", ...env },
    params: {},
  };
  const res = await onRequestPost(context);
  return { status: res.status, body: (await res.json()) as { error?: string; detail?: string } };
}

describe("verify-otp: the disabled-account refusal", () => {
  it("without EMAIL_SUPPORT the detail carries no support sentence (and no source text)", async () => {
    const store = memoryStore();
    const code = await disabledWithCode(store);
    const { status, body } = await verify(store, code);
    expect(status).toBe(403);
    expect(body.error).toBe("E_ACCOUNT_DISABLED");
    expect(body.detail).toBe("this account is disabled; an admin re-enables it");
    expect(body.detail).not.toContain("function");
  });

  it("with EMAIL_SUPPORT the detail names the configured mailbox", async () => {
    const store = memoryStore();
    const code = await disabledWithCode(store);
    const { status, body } = await verify(store, code, { [PROVIDER_ENV_KEYS.supportEmail]: " Help@Example.org " });
    expect(status).toBe(403);
    expect(body.error).toBe("E_ACCOUNT_DISABLED");
    expect(body.detail).toBe(
      "this account is disabled; an admin re-enables it - reach the operator at help@example.org if that was a mistake",
    );
  });
});
