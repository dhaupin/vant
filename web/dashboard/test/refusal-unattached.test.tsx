import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, exec, tools } from "../src/api";
import { Refusal } from "../src/frame/Refusal";

/**
 * A deploy whose property has no VANT_PROPERTY_<ID>_ORIGIN answers the
 * bridge's typed 503 ("VANT_PROPERTY_LOCAL_ORIGIN is not configured" +
 * the Pages-settings hint) - the FIRST state every fresh dashboard is in.
 * Refusal.tsx carries a dedicated "This property is not attached yet"
 * mode for it, keyed on "is not configured". Regression: the typed client
 * flattened EVERY 503 into "breaker open: pod bridge cooling down" (and
 * readJson never even read the body), so that mode was unreachable and
 * every module told a first-run operator to wait out a circuit breaker
 * that never tripped.
 */

const unattached = () =>
  new Response(
    JSON.stringify({
      error: "VANT_PROPERTY_LOCAL_ORIGIN is not configured",
      hint: "set it in this Pages project's settings (prd-web.md 3.7)",
    }),
    { status: 503, headers: { "content-type": "application/json" } },
  );

async function refusalOf(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected a refusal");
}

afterEach(() => vi.unstubAllGlobals());

describe("an unattached property is named, not mistaken for the breaker", () => {
  it("tools() (the module query) surfaces the missing key and the not-attached mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => unattached()));
    const err = await refusalOf(tools());
    expect(err.message).toContain("VANT_PROPERTY_LOCAL_ORIGIN is not configured");
    const html = renderToString(<Refusal error={err} />);
    expect(html).toContain("This property is not attached yet");
    expect(html).not.toContain("give it a moment");
  });

  it("exec() says the same", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => unattached()));
    const err = await refusalOf(exec("guest_list", {}));
    expect(err.message).toContain("VANT_PROPERTY_LOCAL_ORIGIN is not configured");
  });

  it("the real breaker 503 still reads as the breaker", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "E_BRIDGE_BREAKER", detail: "breaker open: pod bridge cooling down" }), { status: 503 }),
    ));
    const err = await refusalOf(tools());
    expect(err.message).toContain("breaker open");
    expect(renderToString(<Refusal error={err} />)).toContain("give it a moment");
  });
});
