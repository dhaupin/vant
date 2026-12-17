import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Settings from "../src/modules/settings";
import { actions, getState } from "../src/state";

/**
 * Pod seat UI pins: one unified card, admin-only operator controls, honest
 * active-seat/memory-only status, and per-property seat clearing.
 */

beforeEach(() => {
  const rows = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      get length() {
        return rows.size;
      },
      key(i: number) {
        return [...rows.keys()][i] ?? null;
      },
      getItem(k: string) {
        return rows.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        rows.set(k, v);
      },
      removeItem(k: string) {
        rows.delete(k);
      },
    },
  });
  actions.clearAccount();
});

afterEach(() => {
  actions.clearAccount();
});

describe("pod seat state transitions", () => {
  it("tracks operator vs guest bound seats and clears the operator label on guest bind", () => {
    actions.setAccount({ role: "admin" }, [], []);
    actions.markBound("local", true);
    expect(getState().boundFor).toContain("local");
    expect(getState().operatorFor).toContain("local");

    actions.markBound("local");
    expect(getState().boundFor).toContain("local");
    expect(getState().operatorFor).not.toContain("local");
  });

  it("clearSeat removes only that property's token, bound seat and saved tab copy", () => {
    actions.setAccount({ role: "admin" }, [], []);
    actions.markBound("local", true);
    actions.markBound("other", true);
    actions.setToken("local", "vguest_local_token");
    actions.setToken("other", "vguest_other_token");

    actions.clearSeat("local");

    const s = getState();
    expect(s.tokens["local"]).toBeUndefined();
    expect(s.tokens["other"]).toBe("vguest_other_token");
    expect(s.boundFor).toEqual(["other"]);
    expect(s.operatorFor).toEqual(["other"]);
    expect(sessionStorage.getItem("bolete-token-local")).toBeNull();
    expect(sessionStorage.getItem("bolete-token-other")).toBe("vguest_other_token");
  });

  it("clearAccount resets operator seat state", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    actions.clearAccount();
    const s = getState();
    expect(s.account).toBeNull();
    expect(s.boundFor).toEqual([]);
    expect(s.operatorFor).toEqual([]);
    expect(s.tokens).toEqual({});
  });
});

describe("unified pod seat card", () => {
  it("admin sees the operator controls, warning, release and status on one card", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    const html = renderToString(<Settings />);

    expect(html).toContain('data-testid="pod-seat-card"');
    expect(html).toContain('data-testid="pod-seat-status"');
    expect(html).toContain("Active seat: operator");
    expect(html).toContain('data-testid="operator-token-input"');
    expect(html).toContain("Operator token");
    expect(html).toContain('data-testid="operator-bind-button"');
    expect(html).toContain('data-testid="guest-token-input"');
    expect(html).toContain('data-testid="guest-bind-button"');
    expect(html).toContain('data-testid="seat-release-button"');
    expect(html).toContain("vopcap_...");
    expect(html).toContain("vant guest seat --name dashboard");
    expect(html).toContain("Warning:");
    expect(html).toContain("short-lived");
    expect(html).not.toContain("shared operator key");
  });

  it("viewer sees the guest controls but never the operator bind controls", () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);
    const html = renderToString(<Settings />);

    expect(html).toContain('data-testid="pod-seat-card"');
    expect(html).toContain("Active seat: guest");
    expect(html).toContain('data-testid="guest-token-input"');
    expect(html).toContain('data-testid="guest-bind-button"');
    expect(html).not.toContain('data-testid="operator-token-input"');
    expect(html).not.toContain('data-testid="operator-bind-button"');
    expect(html).not.toContain("Bind operator seat");
  });

  it("shows memory-only token status and a clear button when no seat is server-bound", () => {
    actions.setToken("local", "vguest_memory_only");
    const html = renderToString(<Settings />);

    expect(html).toContain("Memory-only guest token");
    expect(html).toContain('data-testid="clear-tab-token-button"');
    expect(html).toContain('data-testid="seat-release-button"');
  });

  it("warns and offers clear when a carried tab token overlaps an operator seat", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    actions.setToken("local", "vguest_stale_tab_token");
    const html = renderToString(<Settings />);

    expect(html).toContain("Active seat: operator");
    expect(html).toContain("saved guest token");
    expect(html).toContain('data-testid="clear-tab-token-button"');
  });

  it("shows the dashboard display setting to an admin with an operator seat", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    const html = renderToString(<Settings />);

    expect(html).toContain('data-testid="dashboard-display-card"');
    expect(html).toContain('data-testid="show-private-models-toggle"');
    expect(html).toContain("Show private models");
    expect(html).not.toContain('data-testid="dashboard-display-seat-note"');
  });

  it("disables the dashboard display setting for an admin without an operator seat", () => {
    actions.setAccount({ role: "admin" }, ["local"], []);
    const html = renderToString(<Settings />);

    expect(html).toContain('data-testid="dashboard-display-card"');
    expect(html).toMatch(/<input[^>]*data-testid="show-private-models-toggle"[^>]*disabled/);
    expect(html).toContain('data-testid="dashboard-display-seat-note"');
  });

  it("hides the dashboard display setting from a viewer", () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);
    const html = renderToString(<Settings />);

    expect(html).not.toContain('data-testid="dashboard-display-card"');
    expect(html).not.toContain('data-testid="show-private-models-toggle"');
  });

  it("shows the lander editor to an admin and hides it from a viewer", () => {
    actions.setAccount({ role: "admin" }, ["local"], []);
    const admin = renderToString(<Settings />);
    expect(admin).toContain('data-testid="lander-card"');
    expect(admin).toContain("Save page content");
    expect(admin).toContain("Use built-in page");
    expect(admin).not.toContain('data-testid="lander-reset-confirm"');

    actions.setAccount({ role: "viewer" }, ["local"], []);
    const viewer = renderToString(<Settings />);
    expect(viewer).not.toContain('data-testid="lander-card"');
    expect(viewer).not.toContain("Save page content");
  });
});
