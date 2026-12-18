import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, appAudit } from "../src/api";

/**
 * App audit client pins: the inbox read goes through the shared client
 * (timeout signal and typed error codes) instead of a bare fetch.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("appAudit client", () => {
  it("reads the configured limit with a signal and parses events", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          events: [{ at: 1765792800000, kind: "sign_in", detail: { property: "local" } }],
          count: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await appAudit(7);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/api/audit?limit=7");
    expect(init.signal).toBeDefined();
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ kind: "sign_in", at: 1765792800000 });
  });

  it("maps a typed edge refusal to an ApiError with status and code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "E_FORBIDDEN", detail: "admin only" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    await expect(appAudit(9)).rejects.toMatchObject({
      name: "ApiError",
      kind: "refused",
      status: 403,
      code: "E_FORBIDDEN",
    });
    await expect(appAudit(10)).rejects.toBeInstanceOf(ApiError);
  });

  it("maps a network failure to a plain network ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(appAudit(11)).rejects.toMatchObject({ kind: "network" });
  });
});
