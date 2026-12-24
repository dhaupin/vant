import { useSyncExternalStore } from "react";
import { allowedPodEndpoint, type SovereignProfile } from "./lib/profile";

/**
 * The frontend's own state, keyed per attached property (prd-web.md 3.4).
 * Tokens live in MEMORY ONLY (MVP paste; worker-side session binding is
 * the P2 upgrade - prd-web.md 3.5). Nothing here touches localStorage
 * except non-sensitive UI prefs (theme, help visibility).
 */

export type Tier = "O" | "H" | "A" | "S";

/** The dashboard account (P2 email-OTP, prd-web.md 3.5). The server
 *  never shows the email or its hash to the browser - only the role.
 *  Pod guest tokens stay MEMORY ONLY below. */
export type DashRole = "admin" | "viewer";

export interface AppState {
  /** one pasted vguest_ token per property id (never persisted) */
  tokens: Record<string, string>;
  /** live dashboard session, probed from the server on load; null =
   *  no account session (the paste gate stays the fallback) */
  account: { role: DashRole } | null;
  /** properties with a SERVER-BOUND pod token for this session */
  boundFor: string[];
  /** properties whose server-bound token is an ADMIN operator seat */
  operatorFor: string[];
  /** URL ride-along property id (prd-web.md 3.4); default single property */
  property: string;
  theme: "light" | "dark" | "system";
  help: boolean;
  /** the USER'S relay-usage choice (prd-relay.md 6.1: reach this pod
   *  through relay hops = on / direct = off). Non-sensitive UI pref,
   *  persisted like theme; the SERVING posture is the operator's and
   *  lives in Pages/pod env - the two sides never blur (6.1). */
  relayUsage: boolean;
  /** (pass 274, §2.2 storage rung) the DEVICE STORE state: what the
   *  IndexedDB device lane reports (an honest read — tokens/keys/hops
   *  counts, or null when nothing is stored / the store is unavailable). */
  deviceProfile: { sealed: boolean; tokens: number; keys: number; hops: number } | null;
  /** (r/2 §2.2 SEALED lane) the pod's own webhook transport base (e.g.
   *  http://127.0.0.1:3467 on the pod's LAN). Non-sensitive route pref,
   *  persisted like the other reach prefs: the SEARED CRUISE lane posts
   *  the seal-In-the-payload crew envelope straight at <base>/relay — the
   *  channel key (bound at pairwise redeem) is the whole credential, the
   *  browser rider never holds a gate key. */
  podWebhook: string;
  /** the web/relay endpoint the user runs the dashboard WITH (the owner's
   *  corrected arc: dashboard USES /web/relay as a setting, pass-233).
   *  A plain origin URL the user enters + verifies live against that
   *  relay's public capabilities page; non-sensitive (caps are public,
   *  secrets-free by contract), persisted like the other reach prefs. */
  relayEndpoint: string;
  /** (wave 19.25) THE USER'S OWN POD DOOR origin (e.g.
   *  http://localhost:3457). When set, exec + the board stream ride the
   *  pod door's OWN CORS posture browser-direct instead of the operator's
   *  edge bridge — the enter-your-endpoint lane (the dashboard then knows
   *  where to connect). Non-sensitive route pref, persisted like the
   *  other reach prefs; the door's own gates stay the authority. */
  podEndpoint: string;
  /** (P6b rung, prd-relay.md 3.3/6.1) THE USER'S chain, order matters:
   *  the hops added by decision in Settings, each badged from its OWN
   *  verified caps read (never a guess). Non-sensitive entries only:
   *  origins + caps metadata, persisted like the other reach prefs. */
  chain: ChainHop[];
  /** the e2e channel key BOUND at pairwise redeem (per property; the binding
   *  moment's one-time delivery). Held like the pasted tokens: memory AND a
   *  sessionStorage copy — never localStorage, never any server surface. */
  channelKeys: Record<string, string>;
  /** the honest ROUTE RECORD from the last door call: which lane actually
   *  answered, named plainly ('sealed-ride-e2e' | 'own-edge-bridge' |
   *  'direct' | a fail-over story). Memory-only, read by /chain. */
  lastRoute: string | null;
  /** bumps whenever the pod credential or seat status changes (token swap,
   *  account probe, bind, release, sign-out). Per-seat cached reads key on
   *  it so a new seat never shows the previous seat's tool list. */
  seatRevision: number;
}

/** a chain hop: the user's verified read of one origin's caps (P6b). */
export interface ChainHop {
  id: string;
  origin: string;
  flavor: string;
  e2e: string;
  added: number;
}

const listeners = new Set<() => void>();
let state: AppState = {
  tokens: {},
  account: null,
  boundFor: [],
  operatorFor: [],
  property: readPropertyFromUrl(),
  theme: (readRawPref("bolete-theme") as AppState["theme"] | null) ?? "system",
  help: readRawPref("bolete-help") !== "0",
  relayUsage: readRawPref("bolete-relay-usage") === "1",
  relayEndpoint: readRawPref("bolete-relay-endpoint") ?? "",
  podEndpoint: readPodEndpoint(),
  chain: readChain("bolete-chain"),
  channelKeys: {},
  deviceProfile: null,
  podWebhook: readRawPref("bolete-pod-webhook") ?? "",
  lastRoute: null,
  seatRevision: 0,
};

function isHttpsOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !!parsed.hostname;
  } catch {
    return false;
  }
}

/** Shape-gate persisted chain hops (localStorage or a restored profile):
 *  only complete https entries with the five known fields survive, so a
 *  corrupt row never renders "[object Object]" or "undefined" in /chain. */
export function sanitizeChain(raw: unknown): ChainHop[] {
  if (!Array.isArray(raw)) return [];
  const hops: ChainHop[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id || rec.id.length > 64) continue;
    if (typeof rec.origin !== "string" || !rec.origin || rec.origin.length > 512) continue;
    if (typeof rec.flavor !== "string" || !rec.flavor) continue;
    if (typeof rec.e2e !== "string" || !rec.e2e) continue;
    if (typeof rec.added !== "number" || !Number.isFinite(rec.added)) continue;
    if (!isHttpsOrigin(rec.origin)) continue;
    hops.push({
      id: rec.id,
      origin: rec.origin,
      flavor: rec.flavor,
      e2e: rec.e2e,
      added: rec.added,
    });
    if (hops.length >= 16) break;
  }
  return hops;
}

/** the persisted chain read (non-sensitive: origins + caps metadata only). */
function readChain(key: string): ChainHop[] {
  try {
    return sanitizeChain(JSON.parse(localStorage.getItem(key) || "[]") as unknown);
  } catch {
    return [];
  }
}

function readRawPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // private mode: session-only preference
  }
}

/** Only a stored pod address that still passes the reach law is restored:
 *  https anywhere, http only on a loopback or private-LAN host. */
function readPodEndpoint(): string {
  const raw = readRawPref("bolete-pod-endpoint");
  return raw ? (allowedPodEndpoint(raw) ?? "") : "";
}

export function readPropertyFromUrl(): string {
  try {
    const p = new URLSearchParams(window.location.search).get("p");
    // strict charset - property ids are simple kebab ids
    return p && /^[a-z0-9-]{1,40}$/.test(p) ? p : "local";
  } catch {
    return "local";
  }
}

function set(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(state));
}

export function useAppRaw(): AppState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

export const getState = () => state;

/**
 * The shared HONEST MERGE LAW of every profile restore (device lane and
 * PRF lane alike): tokens/channel keys bind only EMPTY seats (a restore
 * never overwrites a live surface of this tab), hops dedupe by origin,
 * and a reach upgrade is one-way. Returns whether anything landed.
 */
const PROFILE_PROPERTY_RE = /^[a-z0-9-]{1,40}$/;

function mergeProfileBack(p: SovereignProfile): number {
  if (!p || typeof p !== "object" || Array.isArray(p)) return 0;
  const tokens = { ...state.tokens };
  let tok = 0;
  const savedTokens = p.tokens && typeof p.tokens === "object" && !Array.isArray(p.tokens) ? p.tokens : {};
  for (const [prop, tk] of Object.entries(savedTokens)) {
    // Same law as the profile shape: a token is a vguest_ identity under a
    // real property id. Anything else never becomes a live tab token.
    if (!PROFILE_PROPERTY_RE.test(prop)) continue;
    if (!tokens[prop] && typeof tk === "string" && tk.startsWith("vguest_")) {
      tokens[prop] = tk; actions.setToken(prop, tk); tok++;
    }
  }
  let keys = 0;
  const savedKeys = p.channelKeys && typeof p.channelKeys === "object" && !Array.isArray(p.channelKeys) ? p.channelKeys : {};
  for (const [prop, ck] of Object.entries(savedKeys)) {
    if (!PROFILE_PROPERTY_RE.test(prop)) continue;
    if (!state.channelKeys[prop] && typeof ck === "string" && ck.length >= 32) { actions.bindChannelKey(prop, ck); keys++; }
  }
  // A tampered or old record must not throw on a non-array chain: each hop
  // goes through addHop, which keeps only https origins with string caps.
  const savedChain = Array.isArray(p.chain) ? p.chain : [];
  for (const h of savedChain) {
    if (!h || typeof h !== "object" || Array.isArray(h)) continue;
    const rec = h as Record<string, unknown>;
    if (typeof rec.origin !== "string" || typeof rec.flavor !== "string" || typeof rec.e2e !== "string") continue;
    actions.addHop({ origin: rec.origin, flavor: rec.flavor, e2e: rec.e2e });
  }
  if (p.relayUsage === true && !state.relayUsage) actions.setRelayUsage(true);
  // (wave 19.25) the door origin rides the profile too — an upgrade that
  // never clobbers a live one (same one-way law as the reach choice).
  const endpoint = allowedPodEndpoint(p.podEndpoint);
  if (endpoint && !state.podEndpoint) actions.setPodEndpoint(endpoint);
  return tok + keys;
}

export const actions = {
  setToken(property: string, token: string | null) {
    const tokens = { ...state.tokens };
    if (token) tokens[property] = token;
    else delete tokens[property];
    set({ tokens, seatRevision: state.seatRevision + 1 });
    // sessionStorage persistence (prd-web.md 3.5 still honored: never
    // localStorage, never a shared disk cache — one tab, one scope, wiped
    // at tab close). Live-caught on the Freebuff preview: a full page load
    // (mobile nav or refresh) used to drop the pasted token and flash the
    // login gate. The raw vguest_ value is carried because the tab IS the
    // device boundary here; the server-side bind (account session) stays
    // the stronger path when email/OTP is configured.
    try {
      if (token) {
        sessionStorage.setItem("bolete-token-" + property, token);
      } else {
        sessionStorage.removeItem("bolete-token-" + property);
      }
    } catch { /* private mode: memory-only, the pre-fix behavior */ }
  },
  /** rehydrate the pasted token(s) for THIS tab from sessionStorage.
   *  Called once on AuthGate mount BEFORE the session probe; a token
   *  found here short-circuits the gate the same way a memory token does. */
  restoreToken(property: string) {
    try {
      const saved = sessionStorage.getItem("bolete-token-" + property);
      if (saved && saved.startsWith("vguest_") && !state.tokens[property]) {
        set({ tokens: { ...state.tokens, [property]: saved } });
      }
    } catch { /* private mode: memory-only */ }
  },
  /** (P6b) restore the pairwise-bound e2e channel key for THIS tab — the
   *  same one-tab scope as the pasted token, wiped with it on sign-out. */
  restoreChannelKey(property: string) {
    try {
      const saved = sessionStorage.getItem("bolete-ck-" + property);
      if (saved && saved.length >= 32 && !state.channelKeys[property]) {
        set({ channelKeys: { ...state.channelKeys, [property]: saved } });
      }
    } catch { /* private mode: memory-only */ }
  },
  /** (P6b, the binding moment's client half) the redeem reply delivered
   *  the RAW e2e channelKey exactly once — bind it into the sovereign
   *  profile HERE, the only surface that ever holds it client-side. */
  bindChannelKey(property: string, key: string) {
    if (!key || key.length < 32) return;
    set({ channelKeys: { ...state.channelKeys, [property]: key } });
    try {
      sessionStorage.setItem("bolete-ck-" + property, key);
    } catch { /* private mode: memory-only */ }
  },
  unbindChannelKey(property: string) {
    const keys = { ...state.channelKeys };
    delete keys[property];
    set({ channelKeys: keys });
    try {
      sessionStorage.removeItem("bolete-ck-" + property);
    } catch { /* private mode: nothing to wipe */ }
  },
  /** (pass 274, §2.2 storage rung) THE DEVICE PROFILE: seal the whole
   *  current profile into IndexedDB under the NON-EXTRACTABLE device key
   *  (possession = unlock), then refresh the honest device read. */
  async storeDeviceProfile() {
    const { storeProfileOnDevice, indexeddbKV, loadProfileFromDevice } = await import("./lib/profile-store");
    const profile = {
      v: 1 as const,
      kind: "bolete-profile" as const,
      exported: Date.now(),
      chain: state.chain,
      channelKeys: state.channelKeys,
      tokens: state.tokens,
      relayUsage: state.relayUsage,
      podEndpoint: state.podEndpoint || undefined,
    };
    try {
      await storeProfileOnDevice(indexeddbKV(), profile);
      const back = await loadProfileFromDevice(indexeddbKV());
      set({ deviceProfile: {
        sealed: !!back,
        tokens: Object.keys(back?.tokens ?? {}).length,
        keys: Object.keys(back?.channelKeys ?? {}).length,
        hops: (back?.chain ?? []).length,
      } });
      return back;
    } catch (e) {
      set({ deviceProfile: null });
      throw e;
    }
  },
  /** restore: open the device profile and merge with the honest law
   *  (binds only empty seats; hop dedupe; reach upgrades only). */
  async restoreDeviceProfile(): Promise<boolean> {
    try {
      const { loadProfileFromDevice, indexeddbKV } = await import("./lib/profile-store");
      const p = await loadProfileFromDevice(indexeddbKV());
      if (!p) {
        set({ deviceProfile: null });
        return false;
      }
      const landed = mergeProfileBack(p);
      set({ deviceProfile: {
        sealed: true,
        tokens: Object.keys(p.tokens ?? {}).length,
        keys: Object.keys(p.channelKeys ?? {}).length,
        hops: (p.chain ?? []).length,
      } });
      return landed > 0;
    } catch {
      set({ deviceProfile: null });
      return false;
    }
  },
  /** (§2.2, PRF rung) THE BIND HALF: create a PRF-capable passkey and
   *  seal the CURRENT profile into the binding record — the unlock lane
   *  (b) becomes usable end-to-end. Honest read after; the device lane
   *  stays armed beside the PRF seal. */
  async bindPrfKey(): Promise<void> {
    const profile = {
      v: 1 as const,
      kind: "bolete-profile" as const,
      exported: Date.now(),
      chain: state.chain,
      channelKeys: state.channelKeys,
      tokens: state.tokens,
      relayUsage: state.relayUsage,
      podEndpoint: state.podEndpoint || undefined,
    };
    const { bindPrfProfile, indexeddbKV } = await import("./lib/profile-store");
    await bindPrfProfile(indexeddbKV(), profile);
    set({ deviceProfile: {
      sealed: true,
      tokens: Object.keys(state.tokens).length,
      keys: Object.keys(state.channelKeys).length,
      hops: state.chain.length,
    } });
  },
  /** (§2.2, PRF rung) UNLOCK LANE (b) FOR REAL: assert the stored passkey,
   *  derive the SAME KEK from the stored salt, and merge with the honest
   *  law (binds only empty seats; hop dedupe — identical to the device
   *  lane's restore). Refuses untuned when no binding exists. */
  async restorePrfProfile(): Promise<boolean> {
    try {
      const { loadProfileFromPrfDevice, indexeddbKV } = await import("./lib/profile-store");
      const p = await loadProfileFromPrfDevice(indexeddbKV());
      if (!p) {
        set({ deviceProfile: null });
        return false;
      }
      const landed = mergeProfileBack(p);
      set({ deviceProfile: {
        sealed: true,
        tokens: Object.keys(p.tokens ?? {}).length,
        keys: Object.keys(p.channelKeys ?? {}).length,
        hops: (p.chain ?? []).length,
      } });
      return landed > 0;
    } catch {
      set({ deviceProfile: null });
      return false;
    }
  },
  /** forget THIS device's stored profile entirely (explicit housekeeping). */
  async forgetDeviceProfile() {
    try {
      const { wipeDeviceProfile, indexeddbKV } = await import("./lib/profile-store");
      await wipeDeviceProfile(indexeddbKV());
    } catch { /* no store available: the honest read below still runs */ }
    set({ deviceProfile: null });
  },
  /** the honest ROUTE RECORD from the last door call (memory-only). */
  markRoute(route: string | null) {
    set({ lastRoute: route });
  },
  /** add a verified hop (its caps verdict arrived from the origin's own
   *  PUBLIC capabilities page in api.relayCaps — a record, not a guess). */
  addHop(caps: { origin: string; flavor: string; e2e: string }): void {
    const origin = typeof caps?.origin === "string" ? caps.origin.trim() : "";
    const flavor = typeof caps?.flavor === "string" ? caps.flavor : "";
    const e2e = typeof caps?.e2e === "string" ? caps.e2e : "";
    if (!origin || !flavor || !e2e || !isHttpsOrigin(origin)) return;
    if (state.chain.some((h) => h.origin === origin)) return;
    const hop: ChainHop = {
      id: "hop-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
      origin,
      flavor,
      e2e,
      added: Date.now(),
    };
    const chain = [...state.chain, hop];
    set({ chain });
    try {
      localStorage.setItem("bolete-chain", JSON.stringify(chain));
    } catch { /* private mode: session-only chain */ }
  },
  removeHop(id: string) {
    const chain = state.chain.filter((h) => h.id !== id);
    set({ chain });
    try {
      localStorage.setItem("bolete-chain", JSON.stringify(chain));
    } catch { /* private mode: session-only chain */ }
  },
  moveHop(id: string, dir: -1 | 1) {
    const i = state.chain.findIndex((h) => h.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= state.chain.length) return;
    const chain = [...state.chain];
    const [moved] = chain.splice(i, 1);
    chain.splice(j, 0, moved);
    set({ chain });
    try {
      localStorage.setItem("bolete-chain", JSON.stringify(chain));
    } catch { /* private mode: session-only chain */ }
  },
  setTheme(theme: AppState["theme"]) {
    set({ theme });
    try {
      localStorage.setItem("bolete-theme", theme);
    } catch { /* private mode: session-only preference */ }
  },
  toggleHelp(on: boolean) {
    set({ help: on });
    try {
      localStorage.setItem("bolete-help", on ? "1" : "0");
    } catch { /* private mode: session-only preference */ }
  },
  /** (wave 19.25) the user's own pod door origin — verified live against
   *  the door's /health + /mcp/tools before it lands (no blind origins).
   *  Non-sensitive route pref; the door's own gates stay the authority. */
  setPodEndpoint(url: string) {
    if (url === "") {
      set({ podEndpoint: "" });
      try {
        localStorage.setItem("bolete-pod-endpoint", "");
      } catch { /* private mode: session-only preference */ }
      return;
    }
    // Only a valid reach-law address is stored: https anywhere, http only
    // on a loopback or private-LAN host. A refused address changes nothing.
    const clean = allowedPodEndpoint(url);
    if (!clean) return;
    set({ podEndpoint: clean });
    try {
      localStorage.setItem("bolete-pod-endpoint", clean);
    } catch { /* private mode: session-only preference */ }
  },
  /** the web/relay endpoint this dashboard RUNS WITH (owner's corrected
   *  arc: dashboard uses /web/relay, pass 233). Non-sensitive origin
   *  URL; verified live against the relay's public caps on entry. */
  setRelayEndpoint(url: string) {
    set({ relayEndpoint: url });
    try {
      localStorage.setItem("bolete-relay-endpoint", url);
    } catch { /* private mode: session-only preference */ }
  },
  /** (r/2 §2.2 SEALED lane) the pod's webhook transport base — a
   *  non-sensitive route pref, verified live by the cruise verdict (no
   *  caps read: the webhook transport has no public caps surface). */
  setPodWebhook(url: string) {
    set({ podWebhook: url });
    try {
      localStorage.setItem("bolete-pod-webhook", url);
    } catch { /* private mode: session-only preference */ }
  },
  /** the user's reach-my-pod-through-relays choice (persisted non-sensitive
   *  pref; prd-relay.md 6.1 - the usage side of the two-sided contract) */
  setRelayUsage(on: boolean) {
    set({ relayUsage: on });
    try {
      localStorage.setItem("bolete-relay-usage", on ? "1" : "0");
    } catch { /* private mode: session-only preference */ }
  },
  /** switching context preserves the route; the caller updates ?p= */
  switchProperty(id: string) {
    set({ property: id });
  },
  /** re-read ?p= after route changes (frame calls this on navigation) */
  switchPropertyFromUrl() {
    const fromUrl = readPropertyFromUrl();
    if (fromUrl !== state.property) set({ property: fromUrl });
  },
  /** account session probed/verified (P2; the server owns the truth) */
    setAccount(account: { role: DashRole }, boundFor: string[], operatorFor: string[] = []) {
    set({ account, boundFor, operatorFor, seatRevision: state.seatRevision + 1 });
  },
  markBound(property: string, operator = false) {
    if (!state.account) return;
    const boundFor = state.boundFor.includes(property)
      ? state.boundFor
      : [...state.boundFor, property];
    const operatorFor = operator
      ? state.operatorFor.includes(property)
        ? state.operatorFor
        : [...state.operatorFor, property]
      : state.operatorFor.filter((p) => p !== property);
    if (boundFor === state.boundFor && operatorFor === state.operatorFor) return;
    set({ boundFor, operatorFor, seatRevision: state.seatRevision + 1 });
  },
  /** release/clear ONE property's pod seat (server-bound and/or carried in
   * this tab) without touching other properties or their channel keys. */
  clearSeat(property: string) {
    const tokens = { ...state.tokens };
    delete tokens[property];
    set({
      tokens,
      boundFor: state.boundFor.filter((p) => p !== property),
      operatorFor: state.operatorFor.filter((p) => p !== property),
      seatRevision: state.seatRevision + 1,
    });
    try {
      sessionStorage.removeItem("bolete-token-" + property);
    } catch { /* private mode: nothing to wipe */ }
  },
  /** sign out: clear the account session AND pasted tokens (memory
    *  AND the sessionStorage copies — a stale saved token must never
    *  resurrect a signed-out tab: the rehydrate would beat the empty
    *  probe). Keys are wiped by suffix so every property clears. */
  clearAccount() {
    set({
      account: null,
      boundFor: [],
      operatorFor: [],
      tokens: {},
      channelKeys: {},
      seatRevision: state.seatRevision + 1,
    });
    try {
      const kill: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        // the e2e channel keys share the token's scope: signed out = gone
        if (k && (k.startsWith("bolete-token-") || k.startsWith("bolete-ck-"))) kill.push(k);
      }
      for (const k of kill) sessionStorage.removeItem(k);
    } catch { /* private mode: nothing to wipe */ }
  },
};
