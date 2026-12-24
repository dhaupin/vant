import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Onboarding pins:
 *   - the direct address is saved only after /health AND a usable /mcp/tools
 *     answer both pass; a malformed tools answer is a failed check;
 *   - the site probe reports the same two facts and never invents a pass;
 *   - setup progress is computed from real state (saved address, site check,
 *     active seat);
 *   - the page renders the three honest steps, setup links, and an explicit
 *     disconnected board state.
 */

const {
  default: Onboarding,
  normalizePodEndpoint,
  probeSiteConnection,
  readToolsCount,
  setupProgress,
} = await import("../src/modules/onboarding");
const { ApiError } = await import("../src/api");
const { actions } = await import("../src/state");

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

afterEach(() => {
  actions.setPodEndpoint("");
  actions.clearAccount();
});

describe("onboarding helpers", () => {
  it("counts tools only from an OK answer with an array", () => {
    expect(readToolsCount(true, { tools: [{ name: "a" }, { name: "b" }] })).toBe(2);
    expect(readToolsCount(true, { tools: [] })).toBe(0);
  });

  it("refuses a non-OK, empty, or malformed tools answer", () => {
    expect(readToolsCount(false, { tools: [{ name: "a" }] })).toBeNull();
    expect(readToolsCount(true, null)).toBeNull();
    expect(readToolsCount(true, { tools: "nope" })).toBeNull();
    expect(readToolsCount(true, {})).toBeNull();
    expect(readToolsCount(true, [])).toBeNull();
  });

  it("normalizes an http(s) pod address and refuses junk", () => {
    expect(normalizePodEndpoint("  http://localhost:3457///  ")).toEqual({
      ok: true,
      origin: "http://localhost:3457",
    });
    expect(normalizePodEndpoint("https://pod.example/path")).toEqual({
      ok: true,
      origin: "https://pod.example",
    });
    expect(normalizePodEndpoint("localhost:3457").ok).toBe(false);
    expect(normalizePodEndpoint("ftp://pod.example").ok).toBe(false);
    expect(normalizePodEndpoint("").ok).toBe(false);
  });

  it("probes the site bridge with health and tools together", async () => {
    expect(
      await probeSiteConnection(
        async () => ({ status: "ok" }),
        async () => ({ tools: [{ name: "a" }, { name: "b" }] }),
      ),
    ).toEqual({ ok: true, tools: 2 });

    expect(await probeSiteConnection(async () => ({ status: "down" }), async () => ({ tools: [] }))).toMatchObject({
      ok: false,
    });
    expect(
      await probeSiteConnection(
        async () => ({ status: "ok" }),
        async () => ({ tools: "nope" }),
      ),
    ).toMatchObject({ ok: false });
    expect(
      await probeSiteConnection(
        async () => {
          throw new ApiError("The pod sent a reply this page could not read.", "shape");
        },
        async () => ({ tools: [] }),
      ),
    ).toMatchObject({
      ok: false,
      why: expect.stringContaining("did not answer like a Vant pod"),
    });
  });

  it("computes setup progress from the real connection and seat state", () => {
    expect(setupProgress({ directSaved: false, siteOk: false, seatReady: false })).toMatchObject({
      done: 0,
      total: 3,
      complete: false,
    });
    expect(setupProgress({ directSaved: false, siteOk: true, seatReady: true })).toMatchObject({
      done: 3,
      complete: true,
    });
    expect(setupProgress({ directSaved: true, siteOk: false, seatReady: false })).toMatchObject({
      done: 1,
      complete: false,
    });
  });
});

describe("onboarding page", () => {
  it("renders the three guided steps, alternatives, and links without a saved pod", () => {
    actions.setPodEndpoint("");
    actions.clearAccount();
    actions.setAccount({ role: "admin" }, []);
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain("Connect your Vant");
    expect(html).toContain('data-testid="setup-progress"');
    expect(html).toContain("0 of 3 ready");
    expect(html).toContain("This site's connection");
    expect(html).toContain("Direct pod address");
    expect(html).toContain("Add a guest token");
    expect(html).toContain("Open your board");
    expect(html).toContain("No guest token added yet.");
    expect(html).toContain("No seat is connected yet");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/chain"');
    expect(html).toContain('href="/pairing"');
    expect(html).toContain('href="/settings"');
  });

  it("offers sign-in guidance when signed out with no seat", () => {
    actions.setPodEndpoint("");
    actions.clearAccount();
    actions.setToken("local", null);
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain('data-testid="onboarding-signin-hint"');
    expect(html).toContain("Go to sign in");
    expect(html).not.toContain('href="/settings"');
  });

  it("states when a guest token is kept in this tab only", () => {
    actions.setPodEndpoint("");
    actions.setToken("local", "vguest_test_token");
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain("A guest token is kept for this tab only.");
    expect(html).toContain("1 of 3 ready");
    expect(html).not.toContain('data-testid="setup-complete"');
  });

  it("shows a complete setup when a verified direct pod and seat are present", () => {
    actions.setPodEndpoint("http://localhost:3457");
    actions.setToken("local", "vguest_test_token");
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain("3 of 3 ready");
    expect(html).toContain('data-testid="setup-complete"');
    expect(html).toContain('data-testid="direct-connection"');
    expect(html).toContain("Start the MCP door and enter its address");
    expect(html).toContain("vant headless");
    expect(html).not.toContain("vant all");
    expect(html).toContain("Pod address saved:");
  });
});
