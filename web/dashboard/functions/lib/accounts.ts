import type { KVStore } from "./kv";

/**
 * The P2 account layer's pure logic (prd-web.md 3.5) - storage is
 * INJECTED so every rule here unit-tests against an in-memory store
 * with no runtime attached. Stated limits, all from the PRD:
 *   - codes are 6 digits (tunable), ~10-minute expiry, SINGLE-USE
 *   - codes stored HASHED (sha-256 + per-code random salt)
 *   - the account identifier is a HASHED email (deployment salt env)
 *   - verify attempts are budgeted; the request side has a cooldown
 *   - roles: admin|viewer; the FIRST account ever bootstraps as admin
 *     (racing bootstrap resolves to whichever writer lands last - a
 *     single-operator pattern, stated not pretended)
 * Wave 19.16 (owner): BOLETE_ADMIN_ACCOUNT (optional env) makes admin
 * DETERMINISTIC instead of race-won. The email named there is
 *   - bootstrapped straight to admin on first verify for it;
 *   - an EXISTING viewer account promoted to admin on its next verify;
 *   - never demoted and never disable-able (the gate route refuses
 *     E_ADMIN_PROTECTED - auth_guard.ts carries the hash).
 * Pass the value as the third factory arg; unset = today's law.
 * Honest notes kept in code, not swept: the minimal KV shape has no
 * atomic ops, so concurrent first verifies still race to one admin
 * only when the env pin is unset. The OTP attempt budget and request
 * cooldown are serialized per email across every accounts instance within
 * one isolate (the queues are module-scoped); two isolates (or KV's
 * eventual-consistency window) can still both spend the same budget, so
 * the edge per-IP budget and the short code TTL bound that residual race.
 */

// ---- tunables (PRD-shaped; a deployment overrides via env only) ----
export const OTP_TTL_SECONDS = 600;
/** The dashboard session cookie (the bsess_* server-side session). */
export const SESSION_COOKIE = "bdash_session";
export const OTP_MAX_ATTEMPTS = 5;
export const REQUEST_COOLDOWN_SECONDS = 60;
export const SESSION_TTL_SECONDS = 604_800; // 7 days
export const OTP_DIGITS = 6;
/** Operator-seat tunables: scoped pod seat tokens are short-lived and idle out. */
export const OPERATOR_SEAT_TTL_SECONDS = 3_600; // 1 hour absolute cap
export const OPERATOR_SEAT_IDLE_SECONDS = 1_800; // 30 minutes without use
export const OPERATOR_SEAT_TOUCH_MS = 60_000; // refresh last-used at most once per minute

export type DashRole = "admin" | "viewer";

export interface AccountRecord {
  created: number;
  role: DashRole;
  status: "active" | "disabled";
  /** ms timestamp of the last disable; sessions minted at or before it stay dead */
  sessionsInvalidBefore?: number;
}

export interface AccountsRow {
  emailHash: string;
  role: DashRole;
  status: "active" | "disabled";
  created: number;
}

export interface CodeRecord {
  hash: string; // sha-256(salt + ":" + code)
  salt: string;
  expires: number;
  attempts: number;
}

export type SeatKind = "guest" | "operator";

export interface SessionRecord {
  emailHash: string;
  role: DashRole;
  created: number;
  /** pod tokens bound SERVER-SIDE per property (prd-web.md 3.5) */
  tokens: Record<string, string>;
  /** which seat kind the active token per property is; missing = guest */
  seatKinds?: Record<string, SeatKind>;
  /** absolute operator-seat expiry per property (ms); guest seats have none */
  seatExpiresAt?: Record<string, number>;
  /** last operator-seat use per property (ms), for the idle timeout */
  seatLastUsedAt?: Record<string, number>;
}

function subtleAvailable(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new Error("no WebCrypto in this runtime");
  return c.subtle;
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validEmailShape(raw: string): boolean {
  const e = normalizeEmail(raw);
  return (
    e.length >= 3 && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)
  );
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await subtleAvailable().digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function emailHashFor(raw: string, salt: string): Promise<string> {
  return (await sha256Hex(salt + ":" + normalizeEmail(raw))).slice(0, 32);
}

/** 6-digit numeric code with rejection sampling (no modulo bias). */
export function generateOtp(digits: number = OTP_DIGITS): string {
  const c = globalThis.crypto;
  if (!c) throw new Error("no crypto in this runtime");
  const buf = new Uint32Array(1);
  const max = 10 ** digits;
  const limit = Math.floor(0xffff_ffff / max) * max;
  let v = 0;
  do {
    c.getRandomValues(buf);
    v = buf[0] >>> 0;
  } while (v >= limit);
  return String(v % max).padStart(digits, "0");
}

/** Per-code random salt so equal codes never share hashes. */
export async function hashCode(code: string, salt: string): Promise<string> {
  return sha256Hex(salt + ":" + code);
}

/** base64url, no padding. */
export function randomToken(bytes: number): string {
  const c = globalThis.crypto;
  if (!c) throw new Error("no crypto in this runtime");
  const buf = new Uint8Array(bytes);
  c.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A stored code row must carry a hash, salt, absolute expiry, and a
 *  numeric attempt budget; anything else is corrupt state, not a code. */
function validCodeRecord(record: unknown): record is CodeRecord {
  if (!record || typeof record !== "object") return false;
  const rec = record as Partial<CodeRecord>;
  return (
    typeof rec.hash === "string" &&
    rec.hash.length > 0 &&
    typeof rec.salt === "string" &&
    typeof rec.expires === "number" &&
    Number.isFinite(rec.expires) &&
    typeof rec.attempts === "number" &&
    Number.isFinite(rec.attempts)
  );
}

/** A stored account row needs a finite creation time and known role/status;
 *  a foreign or malformed JSON row under acct: must not become a roster row. */
function validAccountRecord(record: unknown): record is AccountRecord {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const rec = record as Partial<AccountRecord>;
  return (
    typeof rec.created === "number" &&
    Number.isFinite(rec.created) &&
    (rec.role === "admin" || rec.role === "viewer") &&
    (rec.status === "active" || rec.status === "disabled")
  );
}

// ---- key layout (single place so an audit reads one block) ----
export const keys = {
  code: (eh: string) => `code:${eh}`,
  throttle: (eh: string) => `throttle:${eh}`,
  account: (eh: string) => `acct:${eh}`,
  bootstrap: () => `meta:bootstrap-admin`,
  session: (id: string) => `sess:${id}`,
};

export interface AccountsApi {
  /** Issue path: "send" when a fresh code was minted (caller delivers
   *  it), "cooldown" when the per-email budget is running, or
   *  "invalid" for a malformed address. */
  requestOtp(
    email: string,
  ): Promise<
    | { verdict: "send"; code: string }
    | { verdict: "cooldown"; retryAfterSeconds: number }
    | { verdict: "invalid" }
  >;
  /** Undo a "send" whose delivery failed: drops the minted code AND the
   *  cooldown row, so a sender outage does not lock the address out of a
   *  retry for the full cooldown window. Never touches a live code that
   *  was actually delivered. */
  releaseOtp(email: string): Promise<void>;
  /** Verify path: burns the code on success. "burned" = attempts
   *  exhausted, then the row is deleted. */
  verifyOtp(
    email: string,
    code: string,
  ): Promise<
    | { verdict: "ok"; sessionId: string; account: AccountRecord }
    | { verdict: "mismatch" | "expired" | "burned" | "invalid" | "disabled" }
  >;
  sessionFor(sessionId: string): Promise<SessionRecord | null>;
  bindToken(
    sessionId: string,
    property: string,
    token: string,
    seat?: SeatKind,
    ttlSeconds?: number,
  ): Promise<boolean>;
  /** Remove the bound token for one property server-side; returns its kind. */
  releaseToken(sessionId: string, property: string): Promise<SeatKind | null>;
  /** The active bound seat for a property, honoring operator expiry/idle/role. */
  seatFor(
    sessionId: string,
    property: string,
    opts?: { idleSeconds?: number; touch?: boolean },
  ): Promise<{ token: string; kind: SeatKind } | null>;
  destroySession(sessionId: string): Promise<boolean>;
  /** Current account-row role (source of truth), falling back to the session. */
  accountFor(sessionId: string): Promise<{ emailHash: string; role: DashRole } | null>;
  /** Remove every operator seat belonging to an account; returns count cleared. */
  clearOperatorSeats(emailHash: string): Promise<number>;
  /** TRUE when the session is live AND its account row is active.
   *  Disabled accounts die at every gate through this one check. */
  accountActive(sessionId: string): Promise<boolean>;
  /** The users-module admin surface (catalog #13): roster + status.
   *  Newest-first, capped 200; the emailHash NEVER expands back. */
  listAccounts(): Promise<AccountsRow[]>;
  setAccountStatus(
    emailHash: string,
    status: AccountRecord["status"],
  ): Promise<boolean>;
}

// Module-scope per-email in-isolate serialization, shared by every
// makeAccounts() instance in this isolate. Each OTP route builds a fresh
// makeAccounts(storeFor(context), salt) per request, so a queue inside the
// factory serialized only one request object. Keyed by deployment salt + email
// hash (the same hash the KV rows use); the entry is removed when its tail
// settles so the map stays bounded. Two isolates still race (documented
// residual in the module note above).
const emailQueues = new Map<string, Promise<void>>();
function withEmailLock<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = emailQueues.get(queueKey) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  emailQueues.set(queueKey, tail);
  void tail.then(() => {
    if (emailQueues.get(queueKey) === tail) emailQueues.delete(queueKey);
  });
  return run;
}

export function makeAccounts(
  store: KVStore,
  emailSalt: string,
  adminEmail?: string,
): AccountsApi {
  const now = () => Date.now();
  const ehFor = (email: string) => emailHashFor(email, emailSalt);
  const lockKey = (eh: string) => `${emailSalt}\u0000${eh}`;
  // The env-pinned admin hash, resolved at most once (no promises start
  // for an unset/empty value - the unset path is byte-identical to the old law).
  const adminEhPromise =
    adminEmail && validEmailShape(adminEmail) ? emailHashFor(adminEmail, emailSalt) : null;

  async function readJson<T>(key: string): Promise<T | null> {
    const raw = await store.get(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null; // a corrupt row behaves as absent: a state, not a crash
    }
  }

  const api: AccountsApi = {
    async requestOtp(email) {
      if (!validEmailShape(email)) return { verdict: "invalid" };
      const eh = await ehFor(email);
      return withEmailLock(lockKey(eh), async () => {
      const throttled = await store.get(keys.throttle(eh));
      if (throttled !== null) {
        // New rows store the absolute end of the cooldown; a legacy "1" row
        // has no clock, so the full window is the honest wait.
        let wait = REQUEST_COOLDOWN_SECONDS;
        try {
          const parsed = JSON.parse(throttled) as { until?: unknown };
          if (parsed && typeof parsed.until === "number" && Number.isFinite(parsed.until)) {
            wait = Math.max(1, Math.ceil((parsed.until - now()) / 1000));
          }
        } catch {
          // legacy row value
        }
        return { verdict: "cooldown", retryAfterSeconds: wait };
      }

      const code = generateOtp();
      const salt = randomToken(12);
      const record: CodeRecord = {
        hash: await hashCode(code, salt),
        salt,
        expires: now() + OTP_TTL_SECONDS * 1000,
        attempts: OTP_MAX_ATTEMPTS,
      };
      await store.put(keys.code(eh), JSON.stringify(record), {
        expirationTtl: OTP_TTL_SECONDS,
      });
      await store.put(keys.throttle(eh), JSON.stringify({ until: now() + REQUEST_COOLDOWN_SECONDS * 1000 }), {
        expirationTtl: REQUEST_COOLDOWN_SECONDS,
      });
      return { verdict: "send", code };
      });
    },

    async verifyOtp(email, code) {
      if (!validEmailShape(email)) return { verdict: "invalid" };
      const eh = await ehFor(email);
      return withEmailLock(lockKey(eh), async () => {
      const record = await readJson<CodeRecord>(keys.code(eh));
      if (!validCodeRecord(record)) {
        // A row that parses as JSON but has the wrong shape (corrupt or
        // pre-attempts) must not crash constantTimeEqual or skip the
        // attempt budget via NaN: drop it and treat it as expired.
        if (record !== null) await store.delete(keys.code(eh));
        return { verdict: "expired" };
      }
      if (record.expires <= now()) {
        await store.delete(keys.code(eh));
        return { verdict: "expired" };
      }
      if (record.attempts <= 0) {
        await store.delete(keys.code(eh));
        return { verdict: "burned" };
      }

      const candidate = await hashCode(code.trim(), record.salt);
      if (!constantTimeEqual(candidate, record.hash)) {
        record.attempts -= 1;
        if (record.attempts <= 0) {
          await store.delete(keys.code(eh));
          return { verdict: "burned" };
        }
        await store.put(keys.code(eh), JSON.stringify(record), {
          expirationTtl: OTP_TTL_SECONDS,
        });
        return { verdict: "mismatch" };
      }

      // SUCCESS: single-use burn, account upsert, session mint
      await store.delete(keys.code(eh));
      let account = await readJson<AccountRecord>(keys.account(eh));
      if (account && account.status === "disabled") {
        return { verdict: "disabled" };
      }
      const adminEh = adminEhPromise ? await adminEhPromise : null;
      const envAdmin = adminEh !== null && eh === adminEh;
      if (!account) {
        account = { created: now(), role: "viewer", status: "active" };
        const bootstrap = await store.get(keys.bootstrap());
        if (envAdmin) {
          // Deterministic admin: the env pin wins the role outright and
          // the race marker is left alone (it never held this address).
          account.role = "admin";
        } else if (bootstrap === null) {
          account.role = "admin";
          await store.put(keys.bootstrap(), eh);
        }
        await store.put(keys.account(eh), JSON.stringify(account));
      } else if (envAdmin && account.role !== "admin") {
        // Promotion (idempotent): an existing viewer account whose
        // address matches the env pin flips to admin on this verify.
        account.role = "admin";
        await store.put(keys.account(eh), JSON.stringify(account));
      }
      const sessionId = `bsess_${randomToken(32)}`;
      // A disable cutoff is an ordering point: a session minted right after a
      // re-enable in the same millisecond must still land strictly after it.
      const cutoff =
        typeof account.sessionsInvalidBefore === "number" && Number.isFinite(account.sessionsInvalidBefore)
          ? account.sessionsInvalidBefore
          : 0;
      const session: SessionRecord = {
        emailHash: eh,
        role: account.role,
        created: Math.max(now(), cutoff + (cutoff > 0 ? 1 : 0)),
        tokens: {},
      };
      await store.put(keys.session(sessionId), JSON.stringify(session), {
        expirationTtl: SESSION_TTL_SECONDS,
      });
      return { verdict: "ok", sessionId, account };
      });
    },

    async sessionFor(sessionId) {
      if (typeof sessionId !== "string" || !sessionId.startsWith("bsess_")) return null;
      const rec = await readJson<SessionRecord>(keys.session(sessionId));
      if (!rec || typeof rec !== "object" || Array.isArray(rec) || typeof rec.created !== "number") return null;
      if (rec.created + SESSION_TTL_SECONDS * 1000 <= now()) return null;
      // A malformed session row is no session (typed 401), never a crash in
      // seatFor/bindToken on a missing tokens map.
      if (typeof rec.emailHash !== "string" || rec.emailHash.length === 0) return null;
      if (!rec.tokens || typeof rec.tokens !== "object" || Array.isArray(rec.tokens)) return null;
      // Disabling an account keeps a live session readable while disabled, so
      // gates still answer E_ACCOUNT_DISABLED. Once the account is active
      // again, every session minted at or before the last disable is dead:
      // disabling and re-enabling must never revive an old cookie.
      const account = await readJson<AccountRecord>(keys.account(rec.emailHash));
      if (account && account.status === "active") {
        const cutoff = account.sessionsInvalidBefore;
        if (typeof cutoff === "number" && Number.isFinite(cutoff) && rec.created <= cutoff) return null;
      }
      return rec;
    },

    async bindToken(sessionId, property, token, seat: SeatKind = "guest", ttlSeconds) {
      const rec = await api.sessionFor(sessionId);
      if (!rec) return false;
      rec.tokens[property] = token;
      const seatKinds = { ...(rec.seatKinds ?? {}) };
      const seatExpiresAt = { ...(rec.seatExpiresAt ?? {}) };
      const seatLastUsedAt = { ...(rec.seatLastUsedAt ?? {}) };
      if (seat === "operator") {
        seatKinds[property] = "operator";
        const ttl = typeof ttlSeconds === "number" && ttlSeconds > 0
          ? ttlSeconds
          : OPERATOR_SEAT_TTL_SECONDS;
        seatExpiresAt[property] = now() + ttl * 1000;
        seatLastUsedAt[property] = now();
      } else {
        delete seatKinds[property];
        delete seatExpiresAt[property];
        delete seatLastUsedAt[property];
      }
      if (Object.keys(seatKinds).length > 0) rec.seatKinds = seatKinds;
      else delete rec.seatKinds;
      if (Object.keys(seatExpiresAt).length > 0) rec.seatExpiresAt = seatExpiresAt;
      else delete rec.seatExpiresAt;
      if (Object.keys(seatLastUsedAt).length > 0) rec.seatLastUsedAt = seatLastUsedAt;
      else delete rec.seatLastUsedAt;
      await store.put(keys.session(sessionId), JSON.stringify(rec), {
        expirationTtl: SESSION_TTL_SECONDS,
      });
      return true;
    },

    async releaseToken(sessionId, property) {
      const rec = await api.sessionFor(sessionId);
      if (!rec) return null;
      const bound = rec.tokens[property];
      if (typeof bound !== "string" || bound.length === 0) return null;
      const kind: SeatKind = rec.seatKinds?.[property] === "operator" ? "operator" : "guest";
      delete rec.tokens[property];
      const seatKinds = { ...(rec.seatKinds ?? {}) };
      const seatExpiresAt = { ...(rec.seatExpiresAt ?? {}) };
      const seatLastUsedAt = { ...(rec.seatLastUsedAt ?? {}) };
      delete seatKinds[property];
      delete seatExpiresAt[property];
      delete seatLastUsedAt[property];
      if (Object.keys(seatKinds).length > 0) rec.seatKinds = seatKinds;
      else delete rec.seatKinds;
      if (Object.keys(seatExpiresAt).length > 0) rec.seatExpiresAt = seatExpiresAt;
      else delete rec.seatExpiresAt;
      if (Object.keys(seatLastUsedAt).length > 0) rec.seatLastUsedAt = seatLastUsedAt;
      else delete rec.seatLastUsedAt;
      await store.put(keys.session(sessionId), JSON.stringify(rec), {
        expirationTtl: SESSION_TTL_SECONDS,
      });
      return kind;
    },

    async seatFor(sessionId, property, opts = {}) {
      const rec = await api.sessionFor(sessionId);
      if (!rec) return null;
      const token = rec.tokens[property];
      if (typeof token !== "string" || token.length === 0) return null;
      const kind: SeatKind = rec.seatKinds?.[property] === "operator" ? "operator" : "guest";
      if (kind !== "operator") return { token, kind };
      const account = await readJson<AccountRecord>(keys.account(rec.emailHash));
      const role = account ? account.role : rec.role;
      if (role !== "admin") {
        await api.releaseToken(sessionId, property);
        return null;
      }
      const n = now();
      const expiresAt = rec.seatExpiresAt?.[property];
      const idleSeconds = typeof opts.idleSeconds === "number" && opts.idleSeconds > 0
        ? opts.idleSeconds
        : OPERATOR_SEAT_IDLE_SECONDS;
      const last = rec.seatLastUsedAt?.[property] ?? rec.created ?? n;
      if (typeof expiresAt !== "number" || expiresAt <= n || n - last > idleSeconds * 1000) {
        await api.releaseToken(sessionId, property);
        return null;
      }
      if (opts.touch !== false && n - last > OPERATOR_SEAT_TOUCH_MS) {
        rec.seatLastUsedAt = { ...(rec.seatLastUsedAt ?? {}), [property]: n };
        await store.put(keys.session(sessionId), JSON.stringify(rec), {
          expirationTtl: SESSION_TTL_SECONDS,
        });
      }
      return { token, kind };
    },

    async destroySession(sessionId) {
      await store.delete(keys.session(sessionId));
      return true;
    },

    async releaseOtp(email) {
      if (!validEmailShape(email)) return;
      const eh = await ehFor(email);
      await withEmailLock(lockKey(eh), async () => {
        await store.delete(keys.code(eh));
        await store.delete(keys.throttle(eh));
      });
    },

    async accountFor(sessionId) {
      const rec = await api.sessionFor(sessionId);
      if (!rec) return null;
      const account = await readJson<AccountRecord>(keys.account(rec.emailHash));
      // The account row is the live role source; the session copy is only
      // the fallback for deployments whose rows predate the role field.
      return { emailHash: rec.emailHash, role: account ? account.role : rec.role };
    },

    async clearOperatorSeats(emailHash) {
      if (!/^[0-9a-f]{32}$/.test(emailHash)) return 0;
      let names: string[] = [];
      try {
        names = (await store.list("sess:")).map((r) => r.name).filter((n) => n.startsWith("sess:bsess_"));
      } catch {
        return 0;
      }
      let cleared = 0;
      for (const name of names.slice(0, 500)) {
        const raw = await store.get(name);
        if (raw === null) continue;
        let rec: SessionRecord;
        try {
          rec = JSON.parse(raw) as SessionRecord;
        } catch {
          continue;
        }
        if (!rec || rec.emailHash !== emailHash) continue;
        const seatKinds = { ...(rec.seatKinds ?? {}) };
        let changed = false;
        for (const [property, kind] of Object.entries(seatKinds)) {
          if (kind !== "operator") continue;
          delete rec.tokens[property];
          delete seatKinds[property];
          if (rec.seatExpiresAt) delete rec.seatExpiresAt[property];
          if (rec.seatLastUsedAt) delete rec.seatLastUsedAt[property];
          cleared += 1;
          changed = true;
        }
        if (!changed) continue;
        const remaining = Math.ceil((rec.created + SESSION_TTL_SECONDS * 1000 - now()) / 1000);
        if (remaining <= 0) continue;
        if (Object.keys(seatKinds).length > 0) rec.seatKinds = seatKinds;
        else delete rec.seatKinds;
        if (rec.seatExpiresAt && Object.keys(rec.seatExpiresAt).length === 0) delete rec.seatExpiresAt;
        if (rec.seatLastUsedAt && Object.keys(rec.seatLastUsedAt).length === 0) delete rec.seatLastUsedAt;
        await store.put(name, JSON.stringify(rec), { expirationTtl: Math.max(60, remaining) });
      }
      return cleared;
    },

    async accountActive(sessionId) {
      const rec = await api.sessionFor(sessionId);
      if (!rec) return false;
      const account = await readJson<AccountRecord>(keys.account(rec.emailHash));
      return account ? account.status === "active" : true;
    },

    async listAccounts() {
      // Shape-gate the key names first, then read in bounded batches. The
      // cap belongs to the valid rows after newest-first sorting: slicing by
      // key order first would let corrupt rows or hash order hide new accounts.
      const names = (await store.list("acct:"))
        .map((r) => r.name)
        .filter((n) => /^acct:[0-9a-f]{32}$/.test(n));
      const rows: AccountsRow[] = [];
      const batchSize = 50;
      for (let start = 0; start < names.length; start += batchSize) {
        const batch = names.slice(start, start + batchSize);
        const accounts = await Promise.all(batch.map((name) => readJson<AccountRecord>(name)));
        for (const [i, name] of batch.entries()) {
          const account = accounts[i];
          if (!validAccountRecord(account)) continue; // honest gaps, never fabricated rows
          rows.push({ emailHash: name.slice("acct:".length), role: account.role, status: account.status, created: account.created });
        }
      }
      rows.sort((a, b) => b.created - a.created || (a.emailHash < b.emailHash ? -1 : a.emailHash > b.emailHash ? 1 : 0));
      return rows.slice(0, 200);
    },

    async setAccountStatus(emailHash, status) {
      if (!/^[0-9a-f]{32}$/.test(emailHash)) return false;
      const account = await readJson<AccountRecord>(keys.account(emailHash));
      if (!account) return false;
      account.status = status;
      if (status === "disabled") {
        const previous =
          typeof account.sessionsInvalidBefore === "number" && Number.isFinite(account.sessionsInvalidBefore)
            ? account.sessionsInvalidBefore
            : 0;
        account.sessionsInvalidBefore = Math.max(previous, now());
      }
      await store.put(keys.account(emailHash), JSON.stringify(account));
      if (status === "disabled") await api.clearOperatorSeats(emailHash);
      return true;
    },
  };

  return api;
}

export { constantTimeEqual };
