import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A SERVER-BOUND SESSION IS AN IDENTITY (found by running every module
 * against a real pod, 2026-12-14).
 *
 * The bridge lane binds the pod token server-side (prd-web.md 3.5): the
 * session cookie carries it and the browser holds no copy. `useToolsQuery`
 * already honoured that lane, but /work, /brain, /budgets and /config gated
 * on the PASTED token first, so a signed-in, bound session read "No identity
 * is active yet" while /agents, /chat, /forum and /market were live.
 *
 * D1 is the pin: bound server-side, the Work page must not claim there is no
 * identity. Pre-fix it does. D2 and D3 are controls: an anonymous tab still
 * refuses, and a pasted token still opens (the lane that always worked).
 */

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, tools: vi.fn(async () => ({ tools: [] })) };
});

const { default: Work } = await import("../src/modules/work");
const { SetupBanner } = await import("../src/frame/Frame");
const { actions } = await import("../src/state");

const NOT_CONNECTED = "No identity is active yet";

function renderWork(): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToString(
    <QueryClientProvider client={qc}>
      <Work />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  actions.clearAccount();
});

describe("door identity — a server-bound session opens the tool consoles", () => {
  it("D1: bound server-side, Work does not say 'no identity'", () => {
    actions.setAccount({ role: "admin" }, ["local"]);
    const html = renderWork();
    expect(html).not.toContain(NOT_CONNECTED);
  });

  it("D2: an anonymous tab still refuses plainly", () => {
    const html = renderWork();
    expect(html).toContain(NOT_CONNECTED);
  });

  it("D3: a pasted token still opens the same door", () => {
    actions.setToken("local", "vguest_test_token");
    const html = renderWork();
    expect(html).not.toContain(NOT_CONNECTED);
  });

  it("D4: a disconnected page links to onboarding, settings, and status", () => {
    const html = renderWork();
    expect(html).toContain('href="/onboarding"');
    expect(html).toContain('href="/settings"');
    expect(html).toContain('href="/status"');
    expect(html).toContain("Connect your pod");
  });
});

describe("setup banner", () => {
  it("shows for a signed-in account with no pod seat and links to onboarding", () => {
    actions.setAccount({ role: "viewer" }, []);
    const html = renderToString(<SetupBanner pathname="/" property="local" />);
    expect(html).toContain('data-testid="setup-banner"');
    expect(html).toContain('href="/onboarding"');
    expect(html).toContain("Connect your pod");
    expect(html).toContain("Finish setting up your dashboard");
  });

  it("hides once a seat is bound or on the pages that own the fix", () => {
    actions.setAccount({ role: "viewer" }, ["local"]);
    expect(renderToString(<SetupBanner pathname="/" property="local" />)).not.toContain("setup-banner");
    actions.setAccount({ role: "viewer" }, []);
    expect(renderToString(<SetupBanner pathname="/onboarding" property="local" />)).not.toContain("setup-banner");
    expect(renderToString(<SetupBanner pathname="/settings" property="local" />)).not.toContain("setup-banner");
  });
});
