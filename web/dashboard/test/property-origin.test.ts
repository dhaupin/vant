import { describe, expect, it } from "vitest";
import { onRequestGet as listProperties } from "../functions/api/properties";
import { podOriginFor } from "../functions/lib/bridge";
import type { PagesContext } from "../functions/types";

/**
 * The property registry and the bridge must agree on ONE id law
 * (prd-web.md 3.4): GET /api/properties turns VANT_PROPERTY_<ID>_ORIGIN
 * into the switcher id by lower-casing it and mapping `_` to `-`
 * (VANT_PROPERTY_PROD_EU_ORIGIN -> "prod-eu"). The bridge resolves the
 * origin for that SAME id. Regression: podOriginFor only upper-cased the
 * id, so "prod-eu" looked up VANT_PROPERTY_PROD-EU_ORIGIN - a key the
 * registry never lists - and every bridged call for a multi-word
 * property answered 503 "not configured" while the switcher offered it.
 */

function ctx(env: Record<string, string>): PagesContext {
  return {
    request: new Request("https://dash.example/api/properties"),
    env,
    params: {},
  } as unknown as PagesContext;
}

describe("property id law: the registry's ids resolve at the bridge", () => {
  it("every id the registry lists resolves to its configured origin", async () => {
    const env = {
      VANT_PROPERTY_LOCAL_ORIGIN: "https://home-pod.example.com/",
      VANT_PROPERTY_PROD_EU_ORIGIN: "https://eu-pod.example.com",
      VANT_PROPERTY_PROD_EU_NAME: "eu pod",
    };
    const res = await listProperties(ctx(env));
    const { properties } = (await res.json()) as { properties: Array<{ id: string; name: string }> };
    expect(properties.map((p) => p.id).sort()).toEqual(["local", "prod-eu"]);
    expect(podOriginFor(ctx(env), "local")).toBe("https://home-pod.example.com");
    expect(podOriginFor(ctx(env), "prod-eu")).toBe("https://eu-pod.example.com");
  });

  it("an unknown id still answers null (no origin is ever guessed)", () => {
    expect(podOriginFor(ctx({ VANT_PROPERTY_LOCAL_ORIGIN: "https://p.example" }), "work")).toBeNull();
    expect(podOriginFor(ctx({ VANT_PROPERTY_LOCAL_ORIGIN: "https://p.example" }), "Bad_Id")).toBeNull();
  });
});
