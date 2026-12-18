import { beforeEach, describe, expect, it } from "vitest";
import {
  clearUiState,
  loadUiState,
  parseUiState,
  routeToRestore,
  saveUiState,
  setUiCategory,
  setUiInstance,
  setUiRoute,
  uiStateKey,
} from "../src/frame/uistate";

/** UI-state memory (prd-web.md 10): per-property positions - the last nav
 *  category, the last module route, the last instance per module. Non-
 *  sensitive by contract; every read is validated. */

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
});

describe("ui-state memory", () => {
  it("round-trips category, route and instances per property", () => {
    setUiCategory("prop-a", "ops");
    setUiRoute("prop-a", "/budgets");
    setUiInstance("prop-a", "chat", "channel-7");
    const s = loadUiState("prop-a");
    expect(s.category).toBe("ops");
    expect(s.route).toBe("/budgets");
    expect(s.instance.chat).toBe("channel-7");
  });

  it("isolates properties from each other", () => {
    setUiCategory("prop-a", "ops");
    setUiCategory("prop-b", "work");
    expect(loadUiState("prop-a").category).toBe("ops");
    expect(loadUiState("prop-b").category).toBe("work");
    expect(uiStateKey("prop-a")).not.toBe(uiStateKey("prop-b"));
  });

  it("clearing an instance removes only that module's row", () => {
    setUiInstance("prop-a", "chat", "c1");
    setUiInstance("prop-a", "era", "e1");
    setUiInstance("prop-a", "chat", null);
    const s = loadUiState("prop-a");
    expect(s.instance.chat).toBeUndefined();
    expect(s.instance.era).toBe("e1");
  });

  it("drops hostile or malformed stored values instead of rendering them", () => {
    const hostile = {
      category: "../../etc",
      route: "javascript:alert(1)",
      instance: { ["__proto__"]: "x", chat: "ok", big: "y".repeat(500), n: 5 },
    };
    const clean = parseUiState(hostile);
    expect(clean.category).toBeNull();
    expect(clean.route).toBeNull();
    expect(clean.instance.chat).toBe("ok");
    expect(clean.instance.big).toBeUndefined();
    expect(clean.instance.n).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(clean.instance, "__proto__")).toBe(false);
  });

  it("survives a corrupt JSON blob", () => {
    store.set(uiStateKey("prop-a"), "{not json");
    expect(loadUiState("prop-a")).toEqual({ category: null, route: null, instance: {} });
  });

  it("clears only one property's remembered view", () => {
    setUiCategory("prop-a", "ops");
    setUiRoute("prop-a", "/budgets");
    setUiCategory("prop-b", "work");
    clearUiState("prop-a");
    expect(loadUiState("prop-a")).toEqual({ category: null, route: null, instance: {} });
    expect(loadUiState("prop-b").category).toBe("work");
  });

  it("survives a blocked localStorage (private mode)", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
      },
    });
    expect(() => saveUiState("prop-a", { category: "ops", route: "/budgets", instance: {} })).not.toThrow();
    expect(loadUiState("prop-a")).toEqual({ category: null, route: null, instance: {} });
  });
});

describe("boot route restore", () => {
  const routes = ["/", "/budgets", "/chat"];

  it("restores the remembered route when the person landed on the root", () => {
    const s = { category: null, route: "/budgets", instance: {} };
    expect(routeToRestore(s, "/", routes)).toBe("/budgets");
  });

  it("an explicit navigation always wins (deep link / returnTo)", () => {
    const s = { category: null, route: "/budgets", instance: {} };
    expect(routeToRestore(s, "/chat", routes)).toBeNull();
  });

  it("never restores the root or a route the registry does not serve", () => {
    expect(routeToRestore({ category: null, route: "/", instance: {} }, "/", routes)).toBeNull();
    expect(routeToRestore({ category: null, route: "/gone", instance: {} }, "/", routes)).toBeNull();
    expect(routeToRestore({ category: null, route: null, instance: {} }, "/", routes)).toBeNull();
  });

  it("never restores the onboarding task over the root board", () => {
    expect(routeToRestore({ category: null, route: "/onboarding", instance: {} }, "/", ["/", "/onboarding", "/budgets"])).toBeNull();
  });
});
