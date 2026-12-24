/**
 * THE SOVEREIGN PROFILE TRANSPORT (prd-relay.md §2.2, web-scale rung —
 * client-held, encrypted, portable).
 *
 * The instance profile — the relay chain, the bound e2e channel keys, the
 * pod guest identities (memory/crypto-held, never a relay surface) and
 * the user's reach preference — moves between devices as ONE encrypted
 * file (`bolete-profile.enc`; the horcrux pattern, web scale).
 *
 * THE KEK IS THE DOCUMENTED UNLOCK PATH (a): a passphrase-derived key
 * through the SAME Encrypt canon the e2e channel rides (PBKDF2-SHA256,
 * 100k iterations, AES-256-GCM, salt:iv:tag:cipher hex). No passphrase —
 * and nothing under it — ever crosses the wire: the bytes are sealed
 * client-side and open client-side only. Unlock path (b) (passkey/
 * WebAuthn PRF) is a later rung and deliberately absent here.
 */

import { sealEnvelope, openEnvelope } from "./seal";

const FRAGMENT_PREFIX = "vprof-1:"; // the fragment envelope marks its version in the PREFIX, not inside the cipher
const MIN_PASSPHRASE = 8;
export const PROFILE_FILENAME = "bolete-profile.enc";

export interface SovereignProfile {
  v: number;
  kind: "bolete-profile";
  exported: number;
  /** the user's chain, order preserved (prd-relay.md 3.3) */
  chain: Array<{ id: string; origin: string; flavor: string; e2e: string; added?: number }>;
  /** the pairwise-bound e2e channel keys (per property) */
  channelKeys: Record<string, string>;
  /** the pod guest identities — memory/crypto-held, riding INSIDE the seal only */
  tokens: Record<string, string>;
  /** the user's reach choice (prd-relay.md 6.1) */
  relayUsage?: boolean;
  /** (wave 19.25) the user's own pod door origin — a non-sensitive route
   *  pref that rides INSIDE the seal like everything else (the browser
   *  never learns nothing about your install from the file's outside). */
  podEndpoint?: string;
}

function assertPassphrase(passphrase: string): string {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`E_PROFILE_KEY: the passphrase must be at least ${MIN_PASSPHRASE} characters — it is the only key for this profile`);
  }
  return passphrase;
}

/** A plain JSON record (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True only for a loopback or private-LAN host (the plain-http reach law).
 *  Exact host shapes, never a prefix match: `localhost.evil.example`,
 *  `127.0.0.1.attacker.example`, and `10.example.com` are public names. */
export function isLocalPodHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "0.0.0.0") return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** The pod-address reach law: https anywhere, http only on a loopback or
 *  private-LAN host. Returns the trimmed address when valid, else null. */
export function allowedPodEndpoint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const candidate = value.trim();
  if (!candidate || candidate.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") return candidate;
  if (parsed.protocol === "http:" && isLocalPodHost(parsed.hostname)) return candidate;
  return null;
}

/** The ONE profile shape law on an already-parsed payload: the device and
 *  PRF loaders call this too, so no unlock lane skips the import checks. */
export function validateProfilePayload(parsed: unknown): SovereignProfile {
  if (!isRecord(parsed) || parsed.kind !== "bolete-profile") {
    throw new Error("E_PROFILE_SHAPE: this is not a bolete profile (the file kind is wrong)");
  }
  const p = parsed;
  if (p.v !== 1) {
    throw new Error(`E_PROFILE_SHAPE: profile version ${String(p.v)} is not supported by this app (expected v1) — refusing, no downgrade`);
  }
  if (!isRecord(p.tokens) || !isRecord(p.channelKeys) || !Array.isArray(p.chain)) {
    throw new Error("E_PROFILE_SHAPE: the profile is missing its connection, key, or saved token data");
  }
  for (const [k, tk] of Object.entries(p.tokens)) {
    if (typeof tk !== "string" || !tk.startsWith("vguest_")) {
      throw new Error(`E_PROFILE_SHAPE: a saved token in the profile is not a vguest_ token (pod ${k})`);
    }
  }
  for (const [k, ck] of Object.entries(p.channelKeys)) {
    if (typeof ck !== "string" || ck.length < 32) {
      throw new Error(`E_PROFILE_SHAPE: a channel key in the profile is shorter than 32 characters (pod ${k})`);
    }
  }
  for (const hop of p.chain) {
    if (!isRecord(hop)) {
      throw new Error("E_PROFILE_SHAPE: a saved connection in the chain is not a hop record");
    }
    let hopOk = false;
    if (typeof hop.origin === "string") {
      try {
        hopOk = new URL(hop.origin).protocol === "https:";
      } catch {
        hopOk = false;
      }
    }
    if (!hopOk) {
      throw new Error("E_PROFILE_SHAPE: a saved connection in the chain does not use an https address");
    }
    if (
      typeof hop.id !== "string" || hop.id.length === 0 ||
      typeof hop.flavor !== "string" ||
      typeof hop.e2e !== "string"
    ) {
      throw new Error("E_PROFILE_SHAPE: a saved connection in the chain is missing its id, flavor, or e2e law");
    }
    if (hop.added !== undefined && (typeof hop.added !== "number" || !Number.isFinite(hop.added))) {
      throw new Error("E_PROFILE_SHAPE: a saved connection in the chain has an invalid added time");
    }
  }
  if (p.podEndpoint !== undefined && allowedPodEndpoint(p.podEndpoint) === null) {
    throw new Error("E_PROFILE_SHAPE: the saved pod address in the profile must use https, or http only for a local-network pod");
  }
  return parsed as unknown as SovereignProfile;
}

/** shape law: the DECRYPTED payload must be this version's profile, or refuse. */
function assertProfileShape(raw: string): SovereignProfile {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("E_PROFILE_SHAPE: the profile could not be read as JSON"); }
  return validateProfilePayload(parsed);
}

/**
 * Export the profile tab-state into ONE passphrase-sealed file body.
 * Everything sensitive rides INSIDE the seal; the returned text is the
 * whole artifact (prefix + envelope) — write it to `bolete-profile.enc`.
 */
export async function exportProfile(
  assets: { chain: SovereignProfile["chain"]; channelKeys: Record<string, string>; tokens: Record<string, string>; relayUsage?: boolean; podEndpoint?: string },
  passphrase: string,
): Promise<{ filename: string; text: string }> {
  const key = assertPassphrase(passphrase);
  const profile: SovereignProfile = {
    v: 1,
    kind: "bolete-profile",
    exported: Date.now(),
    chain: assets.chain,
    channelKeys: assets.channelKeys,
    tokens: assets.tokens,
    relayUsage: assets.relayUsage,
    podEndpoint: assets.podEndpoint,
  };
  // the KEK floor is the profile's own law: 8+ chars (§2.2 unlock path (a))
  const envelope = await sealEnvelope(JSON.stringify(profile), key, { minLen: 8, what: "passphrase" });
  return { filename: PROFILE_FILENAME, text: FRAGMENT_PREFIX + envelope };
}

/**
 * Import a profile fragment: prefix-typed, passphrase-opened, shape-
 * verified. Returns the PROFILE — the caller performs the MERGE (never
 * clobbering what this tab already holds; §2.2: from first import on,
 * the profile is the user's). A wrong passphrase opens to nothing and
 * refuses typed.
 */
export async function importProfile(text: string, passphrase: string): Promise<SovereignProfile> {
  const key = assertPassphrase(passphrase);
  const body = (typeof text === "string" ? text.trim() : "");
  if (!body.startsWith(FRAGMENT_PREFIX) ) {
    throw new Error(`E_PROFILE_SHAPE: this is not a profile backup file (expected the ${FRAGMENT_PREFIX} prefix) — refusing, never guessing`);
  }
  let opened: string;
  try {
    opened = await openEnvelope(body.slice(FRAGMENT_PREFIX.length), key, { minLen: 8, what: "passphrase" });
  } catch (e) {
    const why = e instanceof Error ? e.message : "would not open";
    if (why.includes("wrong key")) {
      throw new Error("E_PROFILE_KEY: the passphrase could not open this profile (wrong passphrase or damaged data)");
    }
    throw new Error("E_PROFILE_SHAPE: " + why);
  }
  return assertProfileShape(opened);
}
