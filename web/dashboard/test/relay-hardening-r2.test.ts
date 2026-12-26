import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { wireTraveler } from "../functions/lib/traveler-contract.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Dashboard relay hardening (round 3 QA):
 *   - in-band pod refusals inside HTTP 200 `{ result }` are failures, stop the
 *     family, and never echo free text;
 *   - relay.sync refuses batches over 64 before any door call;
 *   - dashboard hops send x-relay-forward (HMAC over method, origin, path,
 *     body), matching the solo edge;
 *   - a present but malformed seal on a header-signed hop refuses 401 and only
 *     a validated seal is forwarded;
 *   - posture-off 404 keeps the JSON + no-sniff + no-referrer headers.
 */

const GATE = "r".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
const POD = "https://pod.example.com";

function browserCtx(body: unknown): PagesContext {
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok" },
      body: JSON.stringify(body),
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: POD },
    params: {},
  } as unknown as PagesContext;
}

function event(name: string, payload: unknown) {
  return { event: name, from: "suite", ts: Date.now(), nonce: "n1", payload, v: { major: 2 } };
}

function signedHop(payload: Record<string, unknown>): { ctx: PagesContext; raw: string } {
  return signedHopAt("https://up.example.com", "/relay", payload);
}

function signedHopAt(origin: string, path: string, extra: Record<string, unknown> = {}) {
  const raw = JSON.stringify(event("relay.hop", { origin, path, ct: CT, ...extra }));
  const ctx = {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE },
    params: {},
  } as unknown as PagesContext;
  return { ctx, raw };
}

function sealedHopCtx() {
  const seal = { sig: createHmac("sha256", GATE).update(CT).digest("hex"), ts: Date.now() };
  const raw = JSON.stringify(event("relay.hop", {
    origin: "https://up.example.com",
    path: "/relay",
    ct: CT,
    seal,
  }));
  const ctx = {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE },
    params: {},
  } as unknown as PagesContext;
  return { ctx, raw, seal };
}

function travelerPacket() {
  return wireTraveler({
    id: "a".repeat(32),
    from: "suite",
    slots: { title: "x" },
    steps: [{ seq: 1, op: "open", by: "suite", ts: 0 }],
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("relay.sync: in-band pod refusals are failures and stop the family", () => {
  it("first entry result.isError -> reply ok:false, next entry is not sent", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({
        result: bodies.length === 1
          ? { ok: false, isError: true, error: "E_OPERATOR_TOOL_DENIED" }
          : { ok: true },
      }), { status: 200 });
    });
    const res = await onRequestPost(browserCtx(event("relay.sync", {
      entries: [{ name: "a.md", content: "1" }, { name: "b.md", content: "2" }],
    })));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_OPERATOR_TOOL_DENIED");
    expect(bodies.length).toBe(1);
  });

  it("result.isError alone (no ok field) is still a refusal", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { isError: true, error: "E_OPERATOR_TOOL_DENIED" },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} })));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_OPERATOR_TOOL_DENIED");
  });

  it("result.ok=false with free text -> generic refusal, no free text leak", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { ok: false, error: "internal path /srv/secret leaked here" },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} })));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The pod did not accept the bridge call.");
    expect(ack.reply?.error ?? "").not.toContain("/srv/secret");
  });

  it("truncated guest answer marker is a refusal naming its safe code", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { ok: true, truncated: true, code: "E_GUEST_RESPONSE_CAPPED" },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} })));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_GUEST_RESPONSE_CAPPED");
  });

  it("relay.travel in-band refusal is typed UPST and never a success wrapper", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({
        result: { ok: false, isError: true, code: "E_OPERATOR_TOOL_DENIED" },
      }), { status: 200 });
    });
    const res = await onRequestPost(browserCtx(event("relay.travel", travelerPacket())));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string; family?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_OPERATOR_TOOL_DENIED");
    expect(ack.reply?.family).toBeUndefined();
    expect(bodies.length).toBe(1);
  });

  it("second entry in-band isError stops the family before the third", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({
        result: bodies.length === 1
          ? { ok: true }
          : { isError: true, error: "E_OPERATOR_TOOL_DENIED" },
      }), { status: 200 });
    });
    const res = await onRequestPost(browserCtx(event("relay.sync", {
      entries: [
        { name: "a.md", content: "1" },
        { name: "b.md", content: "2" },
        { name: "c.md", content: "3" },
      ],
    })));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_OPERATOR_TOOL_DENIED");
    expect(bodies.length).toBe(2);
  });

  it("truncated marker without a code still fails as E_RELAY_UPST", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { ok: true, truncated: true, bytes: 999999 },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} })));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The pod did not accept the bridge call.");
  });

  it("free text in an in-band code is never echoed", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { ok: false, code: "E_BAD /srv/secret", error: "path /srv/secret failed" },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} })));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The pod did not accept the bridge call.");
    expect(ack.reply?.error ?? "").not.toContain("/srv/secret");
  });

  it("control: a clean result still answers ok:true", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ result: { ok: true, saved: true } }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.sync", { name: "a.md", content: "x" })));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; family?: string } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.family).toBe("relay.sync");
  });
});

describe("relay.sync: batches over 64 refuse before any door call", () => {
  it("65 valid entries -> E_RELAY_NEEDS_ENVELOPE, no fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const entries = Array.from({ length: 65 }, (_, i) => ({ name: `n${i}.md`, content: "x" }));
    const res = await onRequestPost(browserCtx(event("relay.sync", { entries })));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_NEEDS_ENVELOPE");
    expect(ack.reply?.error ?? "").toMatch(/64/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: 64 entries are accepted", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ result: { ok: true } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const entries = Array.from({ length: 64 }, (_, i) => ({ name: `n${i}.md`, content: "x" }));
    const res = await onRequestPost(browserCtx(event("relay.sync", { entries })));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; family?: string } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.family).toBe("relay.sync");
    expect(fetchSpy).toHaveBeenCalledTimes(64);
  });
});

describe("relay.hop: forward credential and seal shape", () => {
  it("sends x-relay-forward = HMAC(POST\\norigin\\npath\\nbody) and keeps the secret out of the body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHop({});
    const res = await onRequestPost(ctx);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    const body = String(init.body ?? "");
    const expected = createHmac("sha256", GATE)
      .update(["POST", "https://up.example.com", "/relay", body].join("\n"))
      .digest("hex");
    expect(headers.get("x-relay-forward")).toBe(expected);
    expect(body).not.toContain(GATE);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; raw?: string } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("pong");
  });

  it("a valid sealed hop forwards the seal and signs the exact sealed body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx, seal } = sealedHopCtx();
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(200);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    const body = String(init.body ?? "");
    const expected = createHmac("sha256", GATE)
      .update(["POST", "https://up.example.com", "/relay", body].join("\n"))
      .digest("hex");
    expect(JSON.parse(body)).toEqual({ ct: CT, seal });
    expect(headers.get("x-relay-forward")).toBe(expected);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; raw?: string } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("pong");
  });

  it("a header-signed hop with an invalid seal signature refuses 401 before fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHop({ seal: { sig: "a".repeat(64), ts: Date.now() } });
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toMatch(/seal signature/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a stale seal timestamp refuses 401 before fetch even with a valid header signature", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const staleSig = createHmac("sha256", GATE).update(CT).digest("hex");
    const { ctx } = signedHop({ seal: { sig: staleSig, ts: Date.now() - 11 * 60 * 1000 } });
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toMatch(/seal timestamp/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a header-signed hop with a malformed present seal refuses 401 before fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHop({ seal: { sig: "not-a-number-ts", ts: "bad" } });
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/seal/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a header-signed hop with no seal still forwards bare { ct }", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHop({});
    await onRequestPost(ctx);
    const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toEqual({ ct: CT });
  });
});

describe("posture-off relay 404 carries the hardening headers", () => {
  it("answers JSON Not Found with nosniff and no-referrer", async () => {
    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      env: {},
      params: {},
    } as unknown as PagesContext);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.json()).toEqual({ error: "Not Found" });
  });
});
