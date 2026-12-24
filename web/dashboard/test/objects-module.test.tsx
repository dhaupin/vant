import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Objects page pins: real object/port shapes normalize without inventing
 * fields, malformed rows and ports drop out, the define form validates
 * before any door call, and only an operator seat sees reads or controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean }>,
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (
    data: { tools?: Array<{ name: string; description?: string }> } | undefined,
    prefix: string,
  ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: ObjectsModule,
  ObjectChassis,
  ObjectsList,
  loadTickets,
  normalizeObjects,
  splitRef,
  parseRefs,
  validateDefineForm,
  formatTime,
  ATTACH_TYPES,
} = await import("../src/modules/objects");

const TOOLS = [
  "object_list",
  "object_get",
  "object_define",
  "object_attach",
  "object_detach",
  "object_delete",
];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("object shape helpers", () => {
  it("splits typed ports and rejects malformed references", () => {
    expect(splitRef("agent: agent-1 ")).toEqual({
      type: "agent",
      target: "agent-1",
      raw: "agent: agent-1",
    });
    expect(splitRef("tool:work_assign")).toMatchObject({ type: "tool", target: "work_assign" });
    expect(splitRef("link:https://example.org/a:b")).toEqual({
      type: "link",
      target: "https://example.org/a:b",
      raw: "link:https://example.org/a:b",
    });
    expect(splitRef("no-colon")).toBeNull();
    expect(splitRef(":missing-type")).toBeNull();
    expect(splitRef("agent:")).toBeNull();
    expect(splitRef(42)).toBeNull();
    expect(parseRefs(["agent:agent-1", "bad", "agent:agent-1", "object:dispatch", null])).toEqual([
      { type: "agent", target: "agent-1", raw: "agent:agent-1" },
      { type: "object", target: "dispatch", raw: "object:dispatch" },
    ]);
    expect(ATTACH_TYPES).toContain("object");
  });

  it("normalizes { objects } and bare arrays, dropping malformed rows and duplicates", () => {
    const rows = normalizeObjects({
      result: {
        objects: [
          {
            id: "dispatch-backbone",
            kind: "service",
            title: "Dispatch backbone",
            attaches: ["agent:agent-1", "nonsense", "tool:work_assign"],
            schema: { color: "accent" },
            createdAt: 1700000000000,
            definedBy: "operator",
          },
          { id: "dispatch-backbone", kind: "duplicate", title: "Second" },
          { id: "", kind: "empty" },
          { kind: "no id" },
          null,
          { id: "bare", kind: "note" },
        ],
        count: 2,
      },
    });
    expect(rows.map((row) => row.id)).toEqual(["dispatch-backbone", "bare"]);
    expect(rows[0]).toMatchObject({
      kind: "service",
      title: "Dispatch backbone",
      definedBy: "operator",
      schema: { color: "accent" },
    });
    expect(rows[0].attaches.map((port) => port.raw)).toEqual([
      "agent:agent-1",
      "tool:work_assign",
    ]);
    expect(rows[1]).toMatchObject({ id: "bare", kind: "note", title: "bare", attaches: [] });

    expect(normalizeObjects([{ id: "array-form", kind: "file", title: "Array" }])[0].id).toBe(
      "array-form",
    );
    expect(normalizeObjects({ nope: true })).toEqual([]);
    expect(normalizeObjects(null)).toEqual([]);
  });

  it("validates the define form before any door call", () => {
    expect(validateDefineForm({ id: "", kind: "service", title: "Dispatch", attaches: "" })).toEqual({
      ok: false,
      error:
        "Object ID must start with a lowercase letter and use 2 to 48 lowercase letters, numbers, or dashes.",
    });
    expect(validateDefineForm({ id: "Bad_ID", kind: "service", title: "Dispatch", attaches: "" }).ok).toBe(
      false,
    );
    expect(validateDefineForm({ id: "dispatch", kind: " ", title: "Dispatch", attaches: "" })).toEqual({
      ok: false,
      error: "Enter a kind for this object.",
    });
    expect(validateDefineForm({ id: "dispatch", kind: "service", title: "", attaches: "" })).toEqual({
      ok: false,
      error: "Enter a title for this object.",
    });
    expect(
      validateDefineForm({
        id: "dispatch",
        kind: "service",
        title: "Dispatch",
        attaches: "agent:agent-1\nnot a ref",
      }),
    ).toEqual({
      ok: false,
      error: "Port line 2 must look like type:target, for example agent:agent-1.",
    });
    expect(
      validateDefineForm({
        id: "dispatch",
        kind: "service",
        title: "Dispatch",
        attaches: "agent:agent-1\n\nagent:agent-1\ntool:work_assign\n",
      }),
    ).toEqual({
      ok: true,
      args: {
        id: "dispatch",
        kind: "service",
        title: "Dispatch",
        attaches: ["agent:agent-1", "tool:work_assign"],
      },
    });
  });

  it("formats timestamps without inventing a date", () => {
    expect(formatTime(1700000000000)).toContain("2023-11-14");
    expect(formatTime("yesterday")).toBe("yesterday");
    expect(formatTime(null)).toBe("not reported");
    expect(formatTime(0)).toBe("not reported");
  });
});

describe("Objects tree rendering", () => {
  it("renders an object chassis row with its ports and nested-object label", () => {
    const html = renderToString(
      <ObjectChassis
        object={{
          id: "dispatch-backbone",
          kind: "service",
          title: "Dispatch backbone",
          attaches: [
            { type: "agent", target: "agent-1", raw: "agent:agent-1" },
            { type: "object", target: "exhibit", raw: "object:exhibit" },
          ],
          raw: {},
        }}
        canAttach
        canDetach
        canDelete
        onChanged={() => {}}
      />,
    );
    expect(html).toContain("Dispatch backbone");
    expect(html).toContain("dispatch-backbone");
    expect(html).toContain("agent-1");
    expect(html).toContain("exhibit");
    expect(html).toContain("Nested object");
    expect(html).toContain("Attach port");
    expect(html).toContain("Detach");
    expect(html).toContain("Delete object");
    expect(html).toContain("Ports (2)");
  });

  it("hides write controls when those tools are not on the pod and lists the empty state", () => {
    const empty = renderToString(
      <ObjectsList objects={[]} caps={["object_list"]} onChanged={() => {}} />,
    );
    expect(empty).toContain("No objects yet");
    expect(empty).not.toContain("Define one below");

    const readOnly = renderToString(
      <ObjectsList
        objects={[
          {
            id: "solo",
            kind: "container",
            title: "Solo container",
            attaches: [],
            raw: {},
          },
        ]}
        caps={["object_list"]}
        onChanged={() => {}}
      />,
    );
    expect(readOnly).toContain("Solo container");
    expect(readOnly).toContain("No ports attached.");
    expect(readOnly).not.toContain("Detach");
    expect(readOnly).not.toContain("Attach port");
    expect(readOnly).not.toContain("Delete object");
  });
});

describe("Objects page gate", () => {
  it("shows a plain admin notice to a guest seat with no reads or controls", () => {
    mock.operatorSeat = false;
    const html = renderToString(<ObjectsModule />);
    expect(html).toContain("Viewing objects needs admin access");
    expect(html).not.toContain("Define object");
    expect(html).not.toContain("Refresh list");
    expect(html).not.toContain("Where this data comes from");
    expect(html).not.toContain("Loading");
  });

  it("shows Not connected when no account is signed in", () => {
    mock.doorOpen = false;
    const html = renderToString(<ObjectsModule />);
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Define object");
  });

  it("shows a plain message when the pod offers no object tools", () => {
    mock.tools = ["agent_list"];
    const html = renderToString(<ObjectsModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot use object actions");
    expect(html).not.toContain("Define object");
  });

  it("hides reads and controls when object tools are marked allowed:false", () => {
    mock.tools = [
      { name: "object_list", allowed: false },
      { name: "object_define", allowed: false },
    ];
    const html = renderToString(<ObjectsModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot use object actions");
    expect(html).not.toContain("Define object");
    expect(html).not.toContain("Refresh list");
  });

  it("renders the page, define form labels, and source note for an operator seat", () => {
    const html = renderToString(<ObjectsModule />);
    expect(html).toContain("<h1");
    expect(html).toContain("Objects");
    expect(html).toContain("Define object");
    expect(html).toContain("Object ID");
    expect(html).toContain("Kind");
    expect(html).toContain("Title");
    expect(html).toContain("Ports (optional, one type:target per line)");
    expect(html).toContain("Where this data comes from");
    expect(html).toContain("object_list");
    expect(html).not.toContain("Viewing objects needs admin access");
  });
});

describe("Object list load tickets", () => {
  it("keeps only the newest load live so a slow earlier read cannot overwrite it", () => {
    const tickets = loadTickets();
    const first = tickets.start();
    expect(tickets.live(first)).toBe(true);
    const second = tickets.start();
    expect(tickets.live(first)).toBe(false);
    expect(tickets.live(second)).toBe(true);
  });
});
