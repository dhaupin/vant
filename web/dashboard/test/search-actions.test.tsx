import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SEARCH_ACTIONS,
  SearchDepthPanel,
  buildSearchAction,
  runSearchAction,
} from "../src/modules/brains/search-actions";

const mock = vi.hoisted(() => ({
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useOperatorSeat: () => mock.operatorSeat,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const ALL_SEARCH_TOOLS = SEARCH_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: row.tool === "vant_search" ? "read" : "write",
}));

beforeEach(() => {
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("search depth definitions and builders", () => {
  it("covers all eight search tools with readable labels", () => {
    expect(SEARCH_ACTIONS.map((row) => row.tool)).toEqual([
      "vant_search",
      "vant_search_hybrid",
      "vant_search_hyde",
      "vant_search_multiquery",
      "vant_search_semantic",
      "vant_embed",
      "vant_embed_similarity",
      "vant_rerank",
    ]);
    expect(SEARCH_ACTIONS.map((row) => row.label)).toEqual([
      "Search brain",
      "Hybrid search",
      "HyDE search",
      "Multi-query search",
      "Semantic search",
      "Embed text",
      "Compare text similarity",
      "Rerank documents",
    ]);
  });

  it("builds exact search, hybrid, hyde, and multiquery args", () => {
    expect(buildSearchAction("search", { query: "  alpha  " })).toEqual({
      ok: true,
      action: "search",
      tool: "vant_search",
      args: { query: "alpha" },
    });
    expect(buildSearchAction("search", { query: "alpha", limit: "5" })).toEqual({
      ok: true,
      action: "search",
      tool: "vant_search",
      args: { query: "alpha", limit: 5 },
    });
    expect(buildSearchAction("hybrid", { query: "beta" })).toEqual({
      ok: true,
      action: "hybrid",
      tool: "vant_search_hybrid",
      args: { query: "beta" },
    });
    expect(buildSearchAction("hyde", { query: "gamma", topK: " 7 " })).toEqual({
      ok: true,
      action: "hyde",
      tool: "vant_search_hyde",
      args: { query: "gamma", topK: 7 },
    });
    expect(buildSearchAction("multiquery", { query: "delta", topK: "3" })).toEqual({
      ok: true,
      action: "multiquery",
      tool: "vant_search_multiquery",
      args: { query: "delta", topK: 3 },
    });
  });

  it("builds exact semantic args and only sends withProjection true when checked", () => {
    expect(buildSearchAction("semantic", { query: " meaning ", limit: "4" })).toEqual({
      ok: true,
      action: "semantic",
      tool: "vant_search_semantic",
      args: { query: "meaning", limit: 4 },
    });
    expect(
      buildSearchAction("semantic", { query: "meaning", limit: "4", withProjection: false }),
    ).toEqual({
      ok: true,
      action: "semantic",
      tool: "vant_search_semantic",
      args: { query: "meaning", limit: 4 },
    });
    expect(
      buildSearchAction("semantic", { query: "meaning", withProjection: true }),
    ).toEqual({
      ok: true,
      action: "semantic",
      tool: "vant_search_semantic",
      args: { query: "meaning", withProjection: true },
    });
  });

  it("builds exact embed, similarity, and rerank args", () => {
    expect(buildSearchAction("embed", { text: "  hello world  " })).toEqual({
      ok: true,
      action: "embed",
      tool: "vant_embed",
      args: { text: "hello world" },
    });
    expect(
      buildSearchAction("similarity", { textA: " first ", textB: " second " }),
    ).toEqual({
      ok: true,
      action: "similarity",
      tool: "vant_embed_similarity",
      args: { textA: "first", textB: "second" },
    });
    expect(
      buildSearchAction("rerank", {
        query: " best cat ",
        docs: "  First doc  \n\n Second doc\n   \nThird doc",
      }),
    ).toEqual({
      ok: true,
      action: "rerank",
      tool: "vant_rerank",
      args: { query: "best cat", docs: ["First doc", "Second doc", "Third doc"] },
    });
  });

  it("refuses blank or invalid fields before the wire", () => {
    expect(buildSearchAction("search", {})).toEqual({
      ok: false,
      error: "Enter a search query.",
    });
    expect(buildSearchAction("search", { query: "x", limit: "0" })).toEqual({
      ok: false,
      error: "Limit must be a positive whole number.",
    });
    expect(buildSearchAction("search", { query: "x", limit: "1.5" })).toEqual({
      ok: false,
      error: "Limit must be a positive whole number.",
    });
    expect(buildSearchAction("hybrid", { query: "x", topK: "abc" })).toEqual({
      ok: false,
      error: "Top K must be a positive whole number.",
    });
    expect(buildSearchAction("hyde", {})).toEqual({
      ok: false,
      error: "Enter a search query.",
    });
    expect(buildSearchAction("semantic", { query: "   " })).toEqual({
      ok: false,
      error: "Enter a search query.",
    });
    expect(buildSearchAction("embed", {})).toEqual({
      ok: false,
      error: "Enter text to embed.",
    });
    expect(buildSearchAction("similarity", { textB: "b" })).toEqual({
      ok: false,
      error: "Enter the first text.",
    });
    expect(buildSearchAction("similarity", { textA: "a" })).toEqual({
      ok: false,
      error: "Enter the second text.",
    });
    expect(buildSearchAction("rerank", { docs: "one" })).toEqual({
      ok: false,
      error: "Enter a search query.",
    });
    expect(buildSearchAction("rerank", { query: "q", docs: " \n \n" })).toEqual({
      ok: false,
      error: "Enter at least one document (one per line).",
    });
  });
});

describe("search depth run helper", () => {
  it("calls exec and keeps typed refusals and thrown errors", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({
      query: "semantic",
      results: [{ content: "hit" }],
      projection: { dims: 2 },
    });
    const semantic = await runSearchAction("semantic", {
      query: "semantic",
      withProjection: true,
    });
    expect(api.exec).toHaveBeenCalledWith("vant_search_semantic", {
      query: "semantic",
      withProjection: true,
    });
    expect(semantic.bad).toBe(false);
    expect(semantic.text).toContain('"projection"');

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "E_SEARCH_NO_CORPUS",
      error: "no corpus",
      results: [],
    });
    const refused = await runSearchAction("search", { query: "anything" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_SEARCH_NO_CORPUS: no corpus");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("denied", "refused", 403, { code: "E_GUEST_CAP" }),
    );
    const thrown = await runSearchAction("embed", { text: "hello" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_GUEST_CAP: denied");
  });
});

describe("search depth panel SSR", () => {
  it("hides the panel when no search tools are allowed", () => {
    expect(renderToString(<SearchDepthPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<SearchDepthPanel caps={[{ name: "vant_search", allowed: false }]} />),
    ).toBe("");
  });

  it("renders all eight actions without an operator gate or review step", () => {
    const html = renderToString(<SearchDepthPanel caps={ALL_SEARCH_TOOLS} />);
    expect(html).toContain('data-testid="search-depth-panel"');
    expect(html).toContain("Search depth");
    expect(html).toContain("Search brain");
    expect(html).toContain("Hybrid search");
    expect(html).toContain("HyDE search");
    expect(html).toContain("Multi-query search");
    expect(html).toContain("Semantic search");
    expect(html).toContain("Embed text");
    expect(html).toContain("Compare text similarity");
    expect(html).toContain("Rerank documents");
    expect(html).toContain("Run search");
    expect(html).toContain("fail-closed");
    expect(html).not.toMatch(/operator|Review|Confirm/i);
  });

  it("renders semantic projection checkbox and other action fields", () => {
    const semantic = renderToString(
      <SearchDepthPanel caps={[{ name: "vant_search_semantic" }]} />,
    );
    expect(semantic).toContain("withProjection");
    expect(semantic).toContain("Run semantic search");

    const rerank = renderToString(<SearchDepthPanel caps={[{ name: "vant_rerank" }]} />);
    expect(rerank).toContain("Documents (one per line)");
    expect(rerank).toContain("Rerank documents");

    const similarity = renderToString(
      <SearchDepthPanel caps={[{ name: "vant_embed_similarity" }]} />,
    );
    expect(similarity).toContain("Text A");
    expect(similarity).toContain("Text B");
    expect(similarity).toContain("Compare similarity");
  });

  it("shows non-operators only door read-class search tools and gates write-class depth tools", () => {
    mock.operatorSeat = false;
    const html = renderToString(<SearchDepthPanel caps={ALL_SEARCH_TOOLS} />);
    expect(html).toContain('data-testid="search-depth-operator-gate"');
    expect(html).toContain("Search depth tools need an operator seat");
    expect(html).toContain("Search brain");
    expect(html).toContain("Run search");
    expect(html).toContain('<option value="search"');
    for (const value of ["hybrid", "hyde", "multiquery", "semantic", "embed", "similarity", "rerank"]) {
      expect(html).not.toContain(`<option value="${value}"`);
    }

    const depthOnly = renderToString(
      <SearchDepthPanel caps={[{ name: "vant_search_semantic", guestClass: "write" }]} />,
    );
    expect(depthOnly).toContain('data-testid="search-depth-operator-gate"');
    expect(depthOnly).not.toContain('<option value="semantic"');
    expect(depthOnly).not.toContain("<select");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <SearchDepthPanel
        caps={[
          { name: "vant_search", allowed: false },
          { name: "vant_search_hybrid", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("Hybrid search");
    expect(html).toContain("Run hybrid search");
    expect(html).not.toContain("Search brain");
  });
});
