import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chat page pins: channel names and message lists normalize honestly, writes
 * need the operator seat, tail is a safe poll (not a fake push stream), and
 * the tenant refusal copy stays visible.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [] as Array<{ name: string; allowed?: boolean; guestClass?: string }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

const {
  default: Chat,
  parseChannelName,
  readMessages,
  readMessageList,
  messageSendFailure,
  TAIL_INTERVAL_MS,
} = await import("../src/modules/chat");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [
    { name: "msg_list", guestClass: "read" },
    { name: "msg_send", guestClass: "write" },
  ];
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "bolete-channels" ? JSON.stringify(["general"]) : null),
    setItem: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chat helpers", () => {
  it("normalizes channel names and keeps the refusal text", () => {
    expect(parseChannelName("  General Chat  ")).toEqual({ ok: true, name: "General-Chat" });
    expect(parseChannelName("ops-1")).toEqual({ ok: true, name: "ops-1" });
    expect(parseChannelName("  ")).toEqual({
      ok: false,
      error: "Use letters, numbers, and dashes, and start with a letter or number.",
    });
    expect(parseChannelName("-bad").ok).toBe(false);
  });

  it("reads only object messages and keeps the tail interval safe", () => {
    expect(readMessages([{ from: "ada", content: "hi" }, null, "bad", 7])).toEqual([
      { from: "ada", content: "hi" },
    ]);
    expect(readMessages(null)).toEqual([]);
    expect(TAIL_INTERVAL_MS).toBe(5000);
  });

  it("keeps returned msg_list and msg_send refusals typed", () => {
    expect(readMessageList({ code: "E_TENANT_CHANNEL", error: "foreign channel" })).toEqual({
      ok: false,
      text: "refused — E_TENANT_CHANNEL: foreign channel",
    });
    expect(readMessageList({ error: "nope" })).toEqual({ ok: false, text: "refused — nope" });
    expect(readMessageList({ weird: true })).toEqual({
      ok: false,
      text: "The pod sent a message list this page could not read.",
    });
    expect(readMessageList([{ content: "hi" }])).toEqual({ ok: true, messages: [{ content: "hi" }] });
    expect(messageSendFailure({ code: "E_TENANT_CHANNEL", error: "foreign channel" })).toContain(
      "refused — E_TENANT_CHANNEL: foreign channel",
    );
    expect(messageSendFailure({ sent: false })).toContain("refused");
    expect(messageSendFailure(true)).toBeNull();
  });
});

describe("Chat page gate", () => {
  it("shows Not connected when no seat is signed in", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Refresh messages");
  });

  it("reads with an operator seat and allows sending", () => {
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("Start tail");
    expect(html).toContain("Refresh messages");
    expect(html).toContain("Tail polls every 5 seconds");
    expect(html).toContain("Write a message in #general");
    expect(html).toContain("If a channel belongs to another workspace");
    expect(html).not.toContain("Sending messages needs an operator seat");
  });

  it("keeps read and tail for a non-operator but hides sending", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("Start tail");
    expect(html).toContain("Refresh messages");
    expect(html).toContain("Sending messages needs an operator seat");
    expect(html).not.toContain("Write a message in #general");
  });

  it("hides sending when msg_send is marked allowed:false", () => {
    mock.tools = [
      { name: "msg_list" },
      { name: "msg_send", allowed: false },
    ];
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("Sending messages needs an operator seat");
    expect(html).not.toContain("Write a message in #general");
  });

  it("says plainly when msg_list is not available", () => {
    mock.tools = [{ name: "msg_send" }];
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("cannot read chat messages");
    expect(html).not.toContain("Refresh messages");
  });

  it("drops stored channel names that fail the channel-name rule and never selects them", () => {
    const overlong = "long-" + "b".repeat(36);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === "bolete-channels"
          ? JSON.stringify([
              "bad name",
              "<img src=x onerror=alert(1)>",
              "x\u0000y",
              "../etc",
              "-dash",
              42,
              null,
              "general",
              "ops-1",
              "general",
              overlong,
            ])
          : null,
      setItem: vi.fn(),
    });
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("Write a message in #general");
    expect(html).toContain("ops-1");
    expect(html).not.toContain("bad name");
    expect(html).not.toContain("bad-name");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("../etc");
    expect(html).not.toContain("-dash");
    expect(html).not.toContain(overlong);
  });
});
