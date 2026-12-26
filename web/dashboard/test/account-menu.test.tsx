import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { AccountMenu, accountMenuLabel, accountMenuSummary } from "../src/frame/AccountMenu";
import { signOutSession } from "../src/frame/sign-out";
import { actions, getState } from "../src/state";

afterEach(() => {
  actions.clearAccount();
  actions.setToken("local", null);
  actions.setToken("prod", null);
});

describe("account menu helpers", () => {
  it("labels the trigger from the account role or tab-only seat", () => {
    expect(accountMenuLabel(null, false)).toBe("Account");
    expect(accountMenuLabel(null, true)).toBe("Guest seat");
    expect(accountMenuLabel({ role: "admin" }, false)).toBe("Admin");
    expect(accountMenuLabel({ role: "viewer" }, false)).toBe("Viewer");
  });

  it("summarizes account role, pod seat, tab token, and signed-out states", () => {
    expect(
      accountMenuSummary({
        account: { role: "admin" },
        property: "local",
        bound: true,
        operator: true,
        hasToken: false,
      }),
    ).toEqual({
      title: "Signed in as Admin",
      detail: "Operator seat is active for this pod.",
    });
    expect(
      accountMenuSummary({
        account: { role: "viewer" },
        property: "local",
        bound: true,
        operator: false,
        hasToken: false,
      }).detail,
    ).toContain("Guest seat is saved on the server");
    expect(
      accountMenuSummary({
        account: { role: "viewer" },
        property: "local",
        bound: false,
        operator: false,
        hasToken: false,
      }).detail,
    ).toContain("No pod seat");
    expect(
      accountMenuSummary({
        account: null,
        property: "local",
        bound: false,
        operator: false,
        hasToken: true,
      }),
    ).toEqual({
      title: "Tab-only guest seat",
      detail: "The token stays in this tab only and clears when the tab closes.",
    });
    expect(
      accountMenuSummary({
        account: null,
        property: "local",
        bound: false,
        operator: false,
        hasToken: false,
      }).title,
    ).toBe("Not signed in");
  });
});

describe("account menu trigger", () => {
  it("renders a closed button with the admin role label", () => {
    actions.setAccount({ role: "admin" }, ["local"], []);
    const html = renderToString(<AccountMenu />);
    expect(html).toContain('data-testid="account-menu-button"');
    expect(html).toContain('aria-label="Account menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Admin");
    expect(html).not.toContain('data-testid="account-menu"');
  });

  it("uses the guest label for a tab-only token and Account when empty", () => {
    actions.setToken("local", "vguest_menu_token");
    expect(renderToString(<AccountMenu />)).toContain("Guest seat");
    actions.setToken("local", null);
    const html = renderToString(<AccountMenu />);
    expect(html).toContain("Account");
    expect(html).not.toContain("Guest seat");
  });
});

describe("shared sign-out", () => {
  it("ends the account session on the server and clears every local seat", async () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    actions.setToken("local", "vguest_live_token");
    const calls: Array<{ url: string; method?: string }> = [];

    await signOutSession({
      signedIn: true,
      property: "local",
      fetcher: async (url, init) => {
        calls.push({ url, method: init?.method });
        return new Response("{}", { status: 200 });
      },
    });

    expect(calls).toEqual([
      { url: "/api/session?p=local", method: "DELETE" },
      { url: "/api/auth/session", method: "DELETE" },
    ]);
    expect(getState().account).toBeNull();
    expect(getState().boundFor).toEqual([]);
    expect(getState().operatorFor).toEqual([]);
    expect(getState().tokens).toEqual({});
  });

  it("clears local state even when the session call fails", async () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);
    await signOutSession({
      signedIn: true,
      property: "local",
      fetcher: async () => {
        throw new Error("store unreachable");
      },
    });
    expect(getState().account).toBeNull();
    expect(getState().boundFor).toEqual([]);
  });

  it("still ends the account session when the property-cookie clear fails", async () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    const calls: Array<{ url: string; method?: string }> = [];
    await signOutSession({
      signedIn: true,
      property: "local",
      fetcher: async (url, init) => {
        calls.push({ url, method: init?.method });
        if (calls.length === 1) throw new Error("cookie route unreachable");
        return new Response("{}", { status: 200 });
      },
    });
    expect(calls).toEqual([
      { url: "/api/session?p=local", method: "DELETE" },
      { url: "/api/auth/session", method: "DELETE" },
    ]);
    expect(getState().account).toBeNull();
  });

  it("forgets the active tab token and expires its property cookie when no account is signed in", async () => {
    actions.setToken("local", "vguest_local_token");
    actions.setToken("prod", "vguest_prod_token");
    const calls: Array<{ url: string; method?: string }> = [];

    await signOutSession({
      signedIn: false,
      property: "local",
      fetcher: async (url, init) => {
        calls.push({ url, method: init?.method });
        return new Response("{}", { status: 200 });
      },
    });

    expect(calls).toEqual([{ url: "/api/session?p=local", method: "DELETE" }]);
    expect(getState().tokens.local).toBeUndefined();
    expect(getState().tokens.prod).toBe("vguest_prod_token");
  });
});
