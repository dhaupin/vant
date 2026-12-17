import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Forum feed pins: recent posts come from the pod's forum_list answer,
 * decay to an honest empty state, and publish refreshes the feed.
 */

const seat = vi.hoisted(() => ({ value: true }));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => seat.value,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: {
        tools: [
          { name: "forum_publish", description: "Publish a post", guestClass: "write" },
          { name: "forum_list", description: "List visible posts", guestClass: "read" },
          { name: "forum_status", description: "Forum status", guestClass: "read" },
          { name: "forum_enter", guestClass: "write" },
          { name: "forum_vote", guestClass: "write" },
          { name: "forum_castVote", guestClass: "write" },
          { name: "forum_decisions", guestClass: "write" },
          { name: "forum_message", guestClass: "write" },
          { name: "forum_thread_links", guestClass: "write" },
        ],
      },
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn(async () => ({ publications: [], tenancy: {} })) };
});

const api = await import("../src/api");
beforeEach(() => {
  seat.value = true;
});

const {
  default: Forum,
  FORUM_ACTIONS,
  buildForumArgs,
  parseForumPosts,
  forumReadFailure,
  runForumAction,
} = await import("../src/modules/forum");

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

  it("names typed forum read refusals instead of treating them as empty data", () => {
    expect(forumReadFailure({ code: "E_GUEST_ADMIN", error: "guest refused" })).toBe(
      "E_GUEST_ADMIN: guest refused",
    );
    expect(forumReadFailure({ error: "not available" })).toBe("not available");
    expect(forumReadFailure({ publications: [] })).toBeNull();
    expect(forumReadFailure([])).toBeNull();
  });

  it("renders the recent-posts section and a link to Consensus on the page", () => {
    const html = renderToString(<Forum />);
    expect(html).toContain("Recent posts");
    expect(html).toContain("Share a post");
    expect(html).toContain("Votes linked to posts live in");
    expect(html).toContain('href="/consensus"');
  });

  it("hides the Forum action panel without an operator seat", () => {
    seat.value = false;
    const html = renderToString(<Forum />);
    expect(html).not.toContain("Forum actions");
    expect(html).toContain("Voting, messaging, and decision controls need an operator seat.");
  });

  it("hides read-labeled write actions and publish from a guest while keeping reads", () => {
    seat.value = false;
    const html = renderToString(<Forum />);
    expect(html).toContain("Recent posts");
    expect(html).not.toContain("Share a post");
    expect(html).toContain('data-testid="forum-publish-gate"');
    expect(html).toContain("Sharing posts needs an operator seat.");
    expect(html).not.toContain("Read decision trail");
    expect(html).not.toContain("List thread links");
    expect(html).not.toContain("forum_decisions");
    expect(html).not.toContain("forum_thread_links");
  });

  it("renders the Forum action panel with all six C1 controls for an operator", () => {
    const html = renderToString(<Forum />);
    expect(html).toContain("Forum actions");
    expect(html).toContain("Enter forum space");
    expect(html).toContain("Create a vote");
    expect(html).toContain("Cast a vote");
    expect(html).toContain("Message an agent");
    expect(html).toContain("Read decision trail");
    expect(html).toContain("List thread links");
    expect(html).toContain("Run forum action");
    expect(FORUM_ACTIONS.map((item) => item.tool)).toEqual([
      "forum_enter",
      "forum_vote",
      "forum_castVote",
      "forum_message",
      "forum_decisions",
      "forum_thread_links",
    ]);
  });
});

describe("Forum C1 action helpers", () => {
  it("builds the exact args and refuses blank required fields", () => {
    expect(
      buildForumArgs("vote", {
        proposal: " Ship it ",
        options: "yes, no",
        minQuorum: "2",
        useTrustWeight: true,
        deadline: "1000",
        thread: "PUB-1",
        scopeOwner: "org:acme",
        scopeVisibility: "scope",
      }),
    ).toEqual({
      ok: true,
      action: "vote",
      tool: "forum_vote",
      args: {
        proposal: "Ship it",
        options: ["yes", "no"],
        minQuorum: 2,
        useTrustWeight: true,
        deadline: 1000,
        thread: "PUB-1",
        scope: { owner: "org:acme", visibility: "scope" },
      },
    });
    expect(buildForumArgs("vote", { proposal: "Ship it", scopeVisibility: "team" })).toEqual({
      ok: false,
      error: "Scope visibility must be scope or public.",
    });
    expect(buildForumArgs("cast", { voteId: "v1", choice: "yes", agentId: "a1" })).toEqual({
      ok: true,
      action: "cast",
      tool: "forum_castVote",
      args: { voteId: "v1", choice: "yes", agentId: "a1" },
    });
    expect(buildForumArgs("message", { agent: "Ada", content: "Hi" })).toEqual({
      ok: true,
      action: "message",
      tool: "forum_message",
      args: { agent: "Ada", content: "Hi" },
    });
    expect(buildForumArgs("decisions", { thread: "PUB-1" })).toEqual({
      ok: true,
      action: "decisions",
      tool: "forum_decisions",
      args: { thread: "PUB-1" },
    });
    expect(buildForumArgs("enter", {})).toEqual({ ok: true, action: "enter", tool: "forum_enter", args: {} });
    expect(buildForumArgs("links", {})).toEqual({ ok: true, action: "links", tool: "forum_thread_links", args: {} });
    expect(buildForumArgs("vote", {})).toEqual({ ok: false, error: "Enter a proposal." });
    expect(buildForumArgs("cast", { voteId: "v1" })).toEqual({ ok: false, error: "Enter a choice." });
    expect(buildForumArgs("message", { agent: "Ada" })).toEqual({ ok: false, error: "Enter a message." });
    expect(buildForumArgs("decisions", {})).toEqual({ ok: false, error: "Enter a thread ID." });
  });

  it("runs a vote through exec and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockReset();
    vi.mocked(api.exec).mockResolvedValueOnce({ id: "v1" });
    const ok = await runForumAction("vote", { proposal: "Ship it" });
    expect(api.exec).toHaveBeenCalledWith("forum_vote", { proposal: "Ship it" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"id": "v1"');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_FORUM", error: "no access" });
    const refused = await runForumAction("vote", { proposal: "Ship it" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_FORUM: no access");

    const blank = await runForumAction("vote", {});
    expect(blank.bad).toBe(true);

    vi.mocked(api.exec).mockResolvedValueOnce([]);
    const links = await runForumAction("links", {});
    expect(links).toEqual({ text: "The pod returned no thread links.", bad: false });
    expect(api.exec).toHaveBeenCalledTimes(3);
  });
});
