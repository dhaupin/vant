import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTE_ACTIONS,
  NoteFilesPanel,
  buildNoteAction,
  isNoteWrite,
  runNoteAction,
} from "../src/modules/brains/note-actions";
import Brains, { parseResults, searchGate } from "../src/modules/brains";
import { BRAIN_ADMIN_ACTIONS } from "../src/modules/brains/brain-admin-actions";
import { BRAIN_STACK_ACTIONS } from "../src/modules/brains/brain-stack-actions";
import { MEMORY_ACTIONS } from "../src/modules/brains/memory-actions";
import { SEARCH_ACTIONS } from "../src/modules/brains/search-actions";

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [] as Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }>,
}));

vi.mock("../src/frame/conn", () => ({
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (
    data: { tools?: Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }> } | undefined,
    prefix: string,
  ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
}));

vi.mock("../src/frame/ToolCall", () => ({
  ToolCall: () => null,
  toolLabel: (name: string) => name,
}));

vi.mock("../src/frame/Tooltip", () => ({
  Help: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const NOTE_GUEST_WRITE = new Set(["brain_corpus", "brain_save", "brain_remove"]);
const ALL_NOTE_TOOLS = NOTE_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: NOTE_GUEST_WRITE.has(row.tool) ? "write" : "read",
}));

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [];
  vi.mocked(api.exec).mockReset();
});

describe("note action definitions and builders", () => {
  it("covers all six note tools and marks only save/remove as writes", () => {
    expect(NOTE_ACTIONS.map((row) => row.tool)).toEqual([
      "brain_read",
      "brain_list",
      "brain_corpus",
      "brain_load",
      "brain_save",
      "brain_remove",
    ]);
    expect(NOTE_ACTIONS.map((row) => row.label)).toEqual([
      "Read a note",
      "List brains",
      "Read the brain corpus",
      "Load note content",
      "Save a markdown note",
      "Remove a brain from the stack",
    ]);
    expect(isNoteWrite("read")).toBe(false);
    expect(isNoteWrite("list")).toBe(false);
    expect(isNoteWrite("corpus")).toBe(false);
    expect(isNoteWrite("load")).toBe(false);
    expect(isNoteWrite("save")).toBe(true);
    expect(isNoteWrite("remove")).toBe(true);
  });

  it("builds exact read, list, corpus, save, load, and remove args", () => {
    expect(buildNoteAction("read", { name: " note.md " })).toEqual({
      ok: true,
      action: "read",
      tool: "brain_read",
      args: { name: "note" },
    });
    expect(buildNoteAction("read", { name: "config.json" })).toEqual({
      ok: true,
      action: "read",
      tool: "brain_read",
      args: { name: "config" },
    });
    expect(buildNoteAction("list", {})).toEqual({
      ok: true,
      action: "list",
      tool: "brain_list",
      args: {},
    });
    expect(buildNoteAction("corpus", {})).toEqual({
      ok: true,
      action: "corpus",
      tool: "brain_corpus",
      args: {},
    });
    expect(buildNoteAction("save", { name: " brain/note.md ", content: "  # Hi\n" })).toEqual({
      ok: true,
      action: "save",
      tool: "brain_save",
      args: { name: "note", content: "  # Hi\n" },
    });
    expect(buildNoteAction("load", { brains: " notes/intro.md " })).toEqual({
      ok: true,
      action: "load",
      tool: "brain_load",
      args: { brains: "notes/intro" },
    });
    expect(buildNoteAction("load", { brains: "notes/a\n notes/b,notes/a" })).toEqual({
      ok: true,
      action: "load",
      tool: "brain_load",
      args: { brains: ["notes/a", "notes/b"] },
    });
    expect(buildNoteAction("remove", { name: " alpha " })).toEqual({
      ok: true,
      action: "remove",
      tool: "brain_remove",
      args: { name: "alpha" },
    });
  });

  it("refuses unsafe paths and bad note inputs before the wire", () => {
    const unsafeRead = "Note names must be one safe segment";
    expect(buildNoteAction("read", {})).toEqual({ ok: false, error: "Enter a note name." });
    expect(buildNoteAction("read", { name: "../evil" })).toMatchObject({ ok: false });
    expect((buildNoteAction("read", { name: "../evil" }) as { error: string }).error).toContain(unsafeRead);
    expect(buildNoteAction("read", { name: "a/b" })).toMatchObject({ ok: false });
    expect(buildNoteAction("read", { name: "a".repeat(101) })).toEqual({
      ok: false,
      error: "Note name must be 100 characters or fewer.",
    });

    expect(buildNoteAction("save", { name: "note", content: "" })).toEqual({
      ok: false,
      error: "Enter note content.",
    });
    expect(buildNoteAction("save", { name: "note", content: "   \n" })).toEqual({
      ok: false,
      error: "Enter note content.",
    });
    expect(buildNoteAction("save", { name: "note.json", content: "{}" })).toEqual({
      ok: false,
      error: "Save writes markdown only. JSON files can be read here, but not saved.",
    });
    expect(buildNoteAction("save", { name: "brain/../evil", content: "x" })).toEqual({
      ok: false,
      error:
        "Note names must be one safe markdown segment: start with a letter or number, then letters, numbers, dots, dashes, or underscores. No slashes or '..'.",
    });
    expect(buildNoteAction("save", { name: "a/b.md", content: "x" })).toMatchObject({ ok: false });

    expect(buildNoteAction("load", {})).toEqual({
      ok: false,
      error: "Enter at least one note name.",
    });
    expect(buildNoteAction("load", { brains: "alpha,../escape" })).toMatchObject({ ok: false });
    expect(buildNoteAction("load", { brains: "/abs/path" })).toMatchObject({ ok: false });
    expect(buildNoteAction("load", { brains: "a\\b" })).toMatchObject({ ok: false });
    expect(buildNoteAction("load", { brains: "notes/" })).toMatchObject({ ok: false });
    expect(buildNoteAction("load", { brains: "notes/a,\n" })).toEqual({
      ok: true,
      action: "load",
      tool: "brain_load",
      args: { brains: "notes/a" },
    });
    expect(buildNoteAction("load", { brains: "alpha..beta" })).toMatchObject({ ok: false });
    expect(buildNoteAction("load", { brains: "a".repeat(101) })).toMatchObject({ ok: false });

    expect(buildNoteAction("remove", {})).toEqual({
      ok: false,
      error: "Enter a brain name.",
    });
    expect(buildNoteAction("remove", { name: "../alpha" })).toMatchObject({ ok: false });
  });
});

describe("note run helper", () => {
  it("calls exec and keeps typed refusals and false saved flags", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ saved: true, name: "note" });
    const saved = await runNoteAction("save", { name: "note.md", content: "  body\n" });
    expect(api.exec).toHaveBeenCalledWith("brain_save", { name: "note", content: "  body\n" });
    expect(saved.bad).toBe(false);
    expect(saved.text).toContain('"saved": true');

    vi.mocked(api.exec).mockResolvedValueOnce({ saved: false, reason: "disk full" });
    const falseFlag = await runNoteAction("save", { name: "note", content: "body" });
    expect(falseFlag.bad).toBe(true);
    expect(falseFlag.text).toContain("refused — disk full");

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "BRAIN_NOT_FOUND",
      error: "Brain not found: missing",
    });
    const refused = await runNoteAction("read", { name: "missing" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — BRAIN_NOT_FOUND: Brain not found: missing");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("denied", "refused", 403, { code: "E_GUEST_CAP" }),
    );
    const thrown = await runNoteAction("remove", { name: "alpha" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_GUEST_CAP: denied");
  });
});

describe("note files panel SSR", () => {
  it("hides the panel when no note tools are allowed", () => {
    expect(renderToString(<NoteFilesPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<NoteFilesPanel caps={[{ name: "brain_save", allowed: false }]} />),
    ).toBe("");
  });

  it("renders the operator panel with all allowed actions", () => {
    const html = renderToString(<NoteFilesPanel caps={ALL_NOTE_TOOLS} />);
    expect(html).toContain('data-testid="note-files-panel"');
    expect(html).toContain("Note files");
    expect(html).toContain("Read a note");
    expect(html).toContain("List brains");
    expect(html).toContain("Read the brain corpus");
    expect(html).toContain("Load note content");
    expect(html).toContain("Save a markdown note");
    expect(html).toContain("Remove a brain from the stack");
    expect(html).toContain("Read note");
    expect(html).not.toContain("Note changes and the full corpus need an operator seat");
    expect(html).toContain("Saved notes are markdown files");
    expect(html).toContain("JSON files are read here by name without an extension");
  });

  it("shows review copy and warnings for save and remove", () => {
    const save = renderToString(<NoteFilesPanel caps={[{ name: "brain_save" }]} />);
    expect(save).toContain("Review note");
    expect(save).not.toContain("Confirm note");
    expect(save).toContain(
      "This saves a markdown note in the active brain. If a note with this name exists, it is replaced. Review it, then confirm.",
    );
    expect(save).toContain("Save writes a markdown file in the active brain");

    const remove = renderToString(<NoteFilesPanel caps={[{ name: "brain_remove" }]} />);
    expect(remove).toContain("Review remove");
    expect(remove).toContain(
      "This removes the brain from the active stack. Brain files stay on disk. Review it, then confirm.",
    );
    expect(remove).not.toMatch(/delete note/i);
  });

  it("hides writes and the full corpus from a non-operator while keeping reads", () => {
    mock.operatorSeat = false;
    const html = renderToString(<NoteFilesPanel caps={ALL_NOTE_TOOLS} />);
    expect(html).toContain("Note changes and the full corpus need an operator seat");
    expect(html).toContain("Read a note");
    expect(html).toContain("List brains");
    expect(html).toContain("Load note content");
    expect(html).not.toContain("Read the brain corpus");
    expect(html).not.toContain("Save a markdown note");
    expect(html).not.toContain("Remove a brain from the stack");
    expect(html).not.toContain("Review note");
    expect(html).not.toContain("Review remove");

    const savedOnly = renderToString(
      <NoteFilesPanel caps={[{ name: "brain_save", guestClass: "write" }]} />,
    );
    expect(savedOnly).toContain("Note changes and the full corpus need an operator seat");
    expect(savedOnly).toContain("Sign in with an admin account");
    expect(savedOnly).not.toContain("Save a markdown note");

    const corpusOnly = renderToString(
      <NoteFilesPanel caps={[{ name: "brain_corpus", guestClass: "write" }]} />,
    );
    expect(corpusOnly).toContain("Note changes and the full corpus need an operator seat");
    expect(corpusOnly).not.toContain("Read the brain corpus");

    const readsOnly = renderToString(
      <NoteFilesPanel caps={[{ name: "brain_read", guestClass: "read" }]} />,
    );
    expect(readsOnly).toContain("Read a note");
    expect(readsOnly).not.toContain("Note changes and the full corpus need an operator seat");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <NoteFilesPanel
        caps={[
          { name: "brain_read", allowed: false },
          { name: "brain_list", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("List brains");
    expect(html).not.toContain("Read a note");
  });
});

describe("brains search gate", () => {
  it("refuses a repeat of the same query while it is in flight", () => {
    const gate = searchGate();
    const first = gate.begin("alpha");
    expect(first).not.toBeNull();
    expect(gate.begin("alpha")).toBeNull();
    expect(gate.begin("  alpha  ")).toBeNull();
    expect(gate.busy("alpha")).toBe(true);
    expect(gate.begin("   ")).toBeNull();
  });

  it("lets a changed query supersede a slow answer, so an older answer landing last is dropped", () => {
    const gate = searchGate();
    const alpha = gate.begin("alpha");
    const beta = gate.begin("beta");
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    const applied: string[] = [];
    // beta answers first
    if (gate.current(beta as number)) applied.push("beta");
    gate.settle(beta as number);
    // alpha answers last and must not paint over beta
    if (gate.current(alpha as number)) applied.push("alpha");
    gate.settle(alpha as number);
    expect(applied).toEqual(["beta"]);
    expect(gate.current(alpha as number)).toBe(false);
    expect(gate.current(beta as number)).toBe(true);
    expect(gate.begin("beta")).not.toBeNull();
  });

  it("settling an older ticket does not clear the newer search's in-flight lock", () => {
    const gate = searchGate();
    const alpha = gate.begin("alpha") as number;
    const beta = gate.begin("beta") as number;
    gate.settle(alpha);
    expect(gate.busy("beta")).toBe(true);
    expect(gate.begin("beta")).toBeNull();
    expect(gate.current(beta)).toBe(true);
  });

  it("cancel makes a pending answer stale and frees the box", () => {
    const gate = searchGate();
    const ticket = gate.begin("alpha") as number;
    gate.cancel();
    expect(gate.current(ticket)).toBe(false);
    expect(gate.busy("alpha")).toBe(false);
    expect(gate.begin("alpha")).not.toBeNull();
  });
});

describe("brains parseResults empty states", () => {
  it("treats an empty recognized list as an empty answer, not unreadable data", () => {
    expect(parseResults({ corpus: [] })).toEqual({ rows: [], opaque: false });
    expect(parseResults({ brains: [] })).toEqual({ rows: [], opaque: false });
    expect(parseResults([])).toEqual({ rows: [], opaque: false });
    expect(parseResults({ nope: [] })).toEqual({ rows: [], opaque: true });
    expect(parseResults({ results: [null] })).toEqual({ rows: [], opaque: true });
    expect(parseResults({ results: [null, 5] })).toEqual({
      rows: [{ key: "", text: "5" }],
      opaque: false,
    });
  });
});

describe("Brains integration", () => {
  it("adds the Note files tab and renders the guided panel with existing content intact", () => {
    mock.tools = [
      ...ALL_NOTE_TOOLS,
      { name: "brain_current" },
      { name: "vant_search_semantic" },
    ];
    const html = renderToString(<Brains initialTab="files" />);
    expect(html).toContain("Brains");
    expect(html).toContain("Note files");
    expect(html).toContain("Notes");
    expect(html).toContain("Search and map");
    expect(html).toContain("Addresses");
    expect(html).toContain('data-testid="note-files-panel"');
    expect(html).toContain("Save a markdown note");
    expect(html).toContain("reading the full corpus, or changing the brain stack needs an operator seat");
    expect(html).not.toContain("this page only reads");
  });

  it("wires Brain admin, Stack and evolution, Memory, and Search depth panels", () => {
    mock.tools = [
      ...ALL_NOTE_TOOLS,
      ...BRAIN_ADMIN_ACTIONS.map((row) => ({ name: row.tool })),
      ...BRAIN_STACK_ACTIONS.map((row) => ({ name: row.tool })),
      ...MEMORY_ACTIONS.map((row) => ({ name: row.tool })),
      ...SEARCH_ACTIONS.map((row) => ({ name: row.tool })),
    ];
    for (const [tab, testid] of [
      ["admin", "brain-admin-panel"],
      ["stack", "brain-stack-panel"],
      ["memory", "memory-panel"],
    ] as const) {
      const html = renderToString(<Brains initialTab={tab} />);
      expect(html).toContain(`data-testid="${testid}"`);
    }
    const search = renderToString(<Brains initialTab="search" />);
    expect(search).toContain('data-testid="search-depth-panel"');
  });

  it("tells a guest that brain names are not the note files", () => {
    mock.operatorSeat = false;
    mock.tools = [{ name: "brain_list", guestClass: "read" }];
    try {
      const html = renderToString(<Brains />);
      expect(html).toContain("This seat can see the names of brains on this pod");
      expect(html).not.toContain("Notes are markdown or text files");
      expect(html.replace(/<!-- -->/g, "")).toContain(
        "Addresses<span class=\"text-ink-soft\"> (not available)</span>",
      );
    } finally {
      mock.operatorSeat = true;
    }
  });
});
