import { createHmac } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { isHardPrivateIp, isPrivateIp } from "../functions/lib/relay-contract.cjs";

/**
 * The edge hop's SSRF wall (relay-contract r/2: "metadata/hard-private
 * NEVER pass"), pinned at the intake with a VALID HMAC so the only thing
 * standing between the frame and the forward is the guard itself.
 *
 *   G1 - IPv6 literals that EMBED an IPv4 address. The WHATWG URL parser
 *        re-spells https://[::ffff:169.254.169.254]/ as [::ffff:a9fe:a9fe]
 *        (hex groups), and the kit only knew the dotted ::ffff:a.b.c.d
 *        spelling, so every v4-mapped/compatible/NAT64 literal of a
 *        loopback, RFC1918 or metadata address judged PUBLIC.
 */

const GATE = "k".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";

function signedHop(frame: { origin: string; path: string }) {
  const raw = JSON.stringify({
    event: "relay.hop",
    from: "crew",
    ts: Date.now(),
    nonce: "n",
    payload: { ...frame, ct: CT },
    v: { major: 2 },
  });
  return {
    env: { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE },
    params: {},
    request: new Request("https://dash.example.com/api/r/relay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
    }),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("kit isPrivateIp: IPv4 embedded in IPv6 literals", () => {
  it("G1a: the URL-normalized hex spellings judge by the IPv4 they embed", () => {
    for (const url of [
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:169.254.169.254]/",
      "https://[::ffff:10.0.0.5]/",
      "https://[0:0:0:0:0:ffff:192.168.1.5]/",
      "https://[::127.0.0.1]/",
      "https://[64:ff9b::169.254.169.254]/",
    ]) {
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      expect(isPrivateIp(host), url + " -> " + host).toBe(true);
    }
    expect(isHardPrivateIp(new URL("https://[::ffff:169.254.169.254]/").hostname.replace(/^\[|\]$/g, ""))).toBe(true);
  });

  it("G1b: public v6 and public embedded v4 stay public", () => {
    expect(isPrivateIp("2606:4700::1111")).toBe(false);
    expect(isPrivateIp(new URL("https://[::ffff:8.8.8.8]/").hostname.replace(/^\[|\]$/g, ""))).toBe(false);
    expect(isHardPrivateIp("::ffff:a00:5")).toBe(false); // 10.0.0.5: private, not HARD-private
  });

  it("G1c: the intake refuses a v4-mapped metadata origin typed BAD_ORIGIN, never fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const res = await onRequestPost(signedHop({ origin: "https://[::ffff:169.254.169.254]", path: "/latest/meta-data/" }));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string } };
    expect(res.status).toBe(200);
    expect(ack.reply?.code).toBe("E_RELAY_BAD_ORIGIN");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
