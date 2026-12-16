import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * Forum feed pins: recent posts come from the pod's forum_list answer,
 * decay to an honest empty state, and publish refreshes the feed.
 */

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: {
        tools: [
          { name: "forum_publish", description: "Publish a post" },
          { name: "forum_list", description: "List visible posts" },
          { name: "forum_status", description: "Forum status" },
        ],
      },
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn(async () => ({ publications: [], tenancy: {} })) };
});

const { default: Forum, parseForumPosts } = await import("../src/modules/forum");

describe("forum recent posts", () => {
  it("normalizes real publications newest-first and drops empty rows", () => {
    const posts = parseForumPosts({
      publications: [
        { id: "PUB-1", title: "Old post", content: "first", author: "ada", createdAt: 100, tags: ["news", 7] },
        { id: "PUB-3", title: "Newest post", content: "third", author: "grace", createdAt: 300, tags: [] },
        { id: "PUB-2", title: "Middle post", content: "second", createdAt: 200, tags: "junk" },
        null,
        { id: "PUB-0", title: "", content: "" },
      ],
      tenancy: { visible: 3 },
    });
    expect(posts.map((p) => p.id)).toEqual(["PUB-3", "PUB-2", "PUB-1"]);
    expect(posts[2]).toMatchObject({
      id: "PUB-1",
      title: "Old post",
      author: "ada",
      tags: ["news"],
    });
    expect(posts[1].tags).toEqual([]);
    expect(parseForumPosts(null)).toEqual([]);
  });

  it("renders the recent-posts section and a link to Consensus on the page", () => {
    const html = renderToString(<Forum />);
    expect(html).toContain("Recent posts");
    expect(html).toContain("Share a post");
    expect(html).toContain("Votes linked to posts live in");
    expect(html).toContain('href="/consensus"');
  });
});
