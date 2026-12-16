import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRAIN_ADMIN_ACTIONS,
  BrainAdminPanel,
  buildBrainAdminAction,
  isBrainAdminWrite,
  runBrainAdminAction,
} from "../src/modules/brains/brain-admin-actions";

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
const ADMIN_GUEST_READ = new Set(["vant_brain_my_get", "vant_brain_my_list"]);
const ALL_BRAIN_ADMIN_TOOLS = BRAIN_ADMIN_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: ADMIN_GUEST_READ.has(row.tool) ? "read" : "write",
}));

beforeEach(() => {
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("brain admin actions and builders", () => {
  it("covers all 18 vant_brain tools and marks the 10 writes", () => {
    expect(BRAIN_ADMIN_ACTIONS.map((row) => row.tool)).toEqual([
      "vant_brain_backups",
      "vant_brain_my_stuff",
      "vant_brain_your_stuff",
      "vant_brain_handlers",
      "vant_brain_my_get",
      "vant_brain_my_list",
      "vant_brain_get_file",
      "vant_brain_list_files",
      "vant_brain_backup",
      "vant_brain_restore",
      "vant_brain_stash",
      "vant_brain_clear",
      "vant_brain_clear_handlers",
      "vant_brain_my_drop",
      "vant_brain_drop_file",
      "vant_brain_delete_file",
      "vant_brain_clear_dropbox",
      "vant_brain_update_my_stuff",
    ]);
    const writes = BRAIN_ADMIN_ACTIONS.filter((row) => isBrainAdminWrite(row.action)).map(
      (row) => row.tool,
    );
    expect(writes).toEqual([
      "vant_brain_backup",
      "vant_brain_restore",
      "vant_brain_stash",
      "vant_brain_clear",
      "vant_brain_clear_handlers",
      "vant_brain_my_drop",
      "vant_brain_drop_file",
      "vant_brain_delete_file",
      "vant_brain_clear_dropbox",
      "vant_brain_update_my_stuff",
    ]);
  });

  it("builds exact read args", () => {
    for (const action of ["backups", "myStuff", "yourStuff", "handlers", "myList", "listFiles"] as const) {
      expect(buildBrainAdminAction(action, {})).toEqual({
        ok: true,
        action,
        tool: BRAIN_ADMIN_ACTIONS.find((row) => row.action === action)?.tool,
        args: {},
      });
    }
    expect(buildBrainAdminAction("myGet", { name: " note.md " })).toEqual({
      ok: true,
      action: "myGet",
      tool: "vant_brain_my_get",
      args: { name: "note.md" },
    });
    expect(buildBrainAdminAction("getFile", { name: " shared.txt " })).toEqual({
      ok: true,
      action: "getFile",
      tool: "vant_brain_get_file",
      args: { name: "shared.txt" },
    });
    expect(buildBrainAdminAction("deleteFile", { name: "shared.txt" })).toEqual({
      ok: true,
      action: "deleteFile",
      tool: "vant_brain_delete_file",
      args: { name: "shared.txt" },
    });
  });

  it("builds exact write args including optional password and raw content", () => {
    expect(buildBrainAdminAction("backup", { path: " backups/brain.img " })).toEqual({
      ok: true,
      action: "backup",
      tool: "vant_brain_backup",
      args: { path: "backups/brain.img" },
    });
    expect(
      buildBrainAdminAction("backup", { path: "backups/brain.img", password: " secret pass " }),
    ).toEqual({
      ok: true,
      action: "backup",
      tool: "vant_brain_backup",
      args: { path: "backups/brain.img", password: " secret pass " },
    });
    expect(buildBrainAdminAction("restore", { path: "backups/brain.img", password: "pw" })).toEqual({
      ok: true,
      action: "restore",
      tool: "vant_brain_restore",
      args: { path: "backups/brain.img", password: "pw" },
    });
    expect(buildBrainAdminAction("stash", { data: ' { "task": "notes" } ' })).toEqual({
      ok: true,
      action: "stash",
      tool: "vant_brain_stash",
      args: { data: { task: "notes" } },
    });
    expect(
      buildBrainAdminAction("myDrop", { name: " draft.md ", content: "  raw body\n" }),
    ).toEqual({
      ok: true,
      action: "myDrop",
      tool: "vant_brain_my_drop",
      args: { name: "draft.md", content: "  raw body\n" },
    });
    expect(buildBrainAdminAction("dropFile", { name: "shared.txt", content: "hello" })).toEqual({
      ok: true,
      action: "dropFile",
      tool: "vant_brain_drop_file",
      args: { name: "shared.txt", content: "hello" },
    });
    expect(
      buildBrainAdminAction("updateMyStuff", { key: " identity ", content: "  # me\n" }),
    ).toEqual({
      ok: true,
      action: "updateMyStuff",
      tool: "vant_brain_update_my_stuff",
      args: { key: "identity", content: "  # me\n" },
    });
    for (const action of ["clear", "clearHandlers", "clearDropbox"] as const) {
      expect(buildBrainAdminAction(action, {})).toEqual({
        ok: true,
        action,
        tool: BRAIN_ADMIN_ACTIONS.find((row) => row.action === action)?.tool,
        args: {},
      });
    }
  });

  it("refuses unsafe paths, bad stash JSON, unsafe names, and blank content", () => {
    expect(buildBrainAdminAction("backup", {})).toEqual({
      ok: false,
      error: "Enter a backup image path.",
    });
    for (const bad of ["/abs/brain.img", "C:/brain.img", "backups\\brain.img", "../escape.img", "a/../b.img", "backups/a b.img", "backups//x.img"]) {
      expect(buildBrainAdminAction("backup", { path: bad })).toMatchObject({ ok: false });
      expect(buildBrainAdminAction("restore", { path: bad })).toMatchObject({ ok: false });
    }
    expect(buildBrainAdminAction("stash", {})).toEqual({
      ok: false,
      error: "Enter stash data as a JSON object.",
    });
    expect(buildBrainAdminAction("stash", { data: "{bad" })).toEqual({
      ok: false,
      error: "Stash data is not valid JSON.",
    });
    expect(buildBrainAdminAction("stash", { data: "[]" })).toEqual({
      ok: false,
      error: "Stash data must be a JSON object.",
    });
    expect(buildBrainAdminAction("stash", { data: '"text"' })).toEqual({
      ok: false,
      error: "Stash data must be a JSON object.",
    });

    expect(buildBrainAdminAction("myGet", {})).toEqual({ ok: false, error: "Enter a file name." });
    expect(buildBrainAdminAction("myGet", { name: "../evil" })).toMatchObject({ ok: false });
    expect(buildBrainAdminAction("myGet", { name: "a/b" })).toMatchObject({ ok: false });
    expect(buildBrainAdminAction("myGet", { name: ".hidden" })).toMatchObject({ ok: false });
    expect(buildBrainAdminAction("myGet", { name: "a".repeat(101) })).toEqual({
      ok: false,
      error: "Name must be 100 characters or fewer.",
    });
    expect(buildBrainAdminAction("myDrop", { name: "x", content: "  \n" })).toEqual({
      ok: false,
      error: "Enter file content.",
    });
    expect(buildBrainAdminAction("dropFile", { name: "x", content: "" })).toEqual({
      ok: false,
      error: "Enter file content.",
    });
    expect(buildBrainAdminAction("updateMyStuff", {})).toEqual({
      ok: false,
      error: "Enter a file key.",
    });
    expect(buildBrainAdminAction("updateMyStuff", { key: "../evil", content: "x" })).toMatchObject({
      ok: false,
    });
    expect(buildBrainAdminAction("updateMyStuff", { key: "identity", content: " " })).toEqual({
      ok: false,
      error: "Enter file content.",
    });
  });
});

describe("brain admin run helper", () => {
  it("calls exec and keeps typed refusals and thrown door refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ backups: ["brain.img"] });
    const listed = await runBrainAdminAction("backups", {});
    expect(api.exec).toHaveBeenCalledWith("vant_brain_backups", {});
    expect(listed.bad).toBe(false);
    expect(listed.text).toContain('"brain.img"');

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "VAF_PATH_BLOCKED",
      error: "Invalid brain file name",
    });
    const blocked = await runBrainAdminAction("updateMyStuff", { key: "identity", content: "x" });
    expect(blocked.bad).toBe(true);
    expect(blocked.text).toContain("refused — VAF_PATH_BLOCKED: Invalid brain file name");

    vi.mocked(api.exec).mockResolvedValueOnce({
      error: "not found",
      code: "NOT_FOUND",
    });
    const missing = await runBrainAdminAction("getFile", { name: "missing.txt" });
    expect(missing.bad).toBe(true);
    expect(missing.text).toContain("refused — NOT_FOUND: not found");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("backup failed", "refused", 403, { code: "E_OPERATOR_TOOL_DENIED" }),
    );
    const thrown = await runBrainAdminAction("backup", { path: "backups/brain.img" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_OPERATOR_TOOL_DENIED: backup failed");

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "VAF_PATH_BLOCKED",
      error: "Invalid file name",
    });
    const inlineRefusal = await runBrainAdminAction("dropFile", { name: "x", content: "y" });
    expect(inlineRefusal.bad).toBe(true);
  });
});

describe("brain admin panel SSR", () => {
  it("hides the panel when no brain admin tools are allowed", () => {
    expect(renderToString(<BrainAdminPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<BrainAdminPanel caps={[{ name: "vant_brain_backup", allowed: false }]} />),
    ).toBe("");
  });

  it("renders the operator panel with reads and writes", () => {
    const html = renderToString(<BrainAdminPanel caps={ALL_BRAIN_ADMIN_TOOLS} />);
    expect(html).toContain('data-testid="brain-admin-panel"');
    expect(html).toContain("Brain files and backups");
    expect(html).toContain("List brain backups");
    expect(html).toContain("Read my stuff");
    expect(html).toContain("Read temp stash");
    expect(html).toContain("Read registered handlers");
    expect(html).toContain("Read a private file");
    expect(html).toContain("List private files");
    expect(html).toContain("Read a dropbox file");
    expect(html).toContain("List dropbox files");
    expect(html).toContain("Back up the brain");
    expect(html).toContain("Restore from a backup");
    expect(html).toContain("Clear the dropbox");
    expect(html).toContain("List backups");
    expect(html).not.toContain("Brain files and backups need an operator seat");
  });

  it("shows precise review warnings for destructive writes", () => {
    const backup = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_backup" }]} />,
    );
    expect(backup).toContain("Review backup");
    expect(backup).not.toContain("Confirm backup");
    expect(backup).toContain("This writes an encrypted brain backup image to disk.");
    expect(backup).toContain('type="password"');

    const restore = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_restore" }]} />,
    );
    expect(restore).toContain("Review restore");
    expect(restore).toContain("It can overwrite current brain files.");

    const clear = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_clear" }]} />,
    );
    expect(clear).toContain("This clears the temp stash.");
    expect(clear).toContain("Review clear stash");

    const clearDropbox = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_clear_dropbox" }]} />,
    );
    expect(clearDropbox).toContain("This deletes all files in the shared dropbox.");

    const clearHandlers = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_clear_handlers" }]} />,
    );
    expect(clearHandlers).toContain("This clears all registered brain handlers.");

    const del = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_delete_file" }]} />,
    );
    expect(del).toContain("This deletes the dropbox file with this name.");
    expect(del).toContain("Dropbox file name");
  });

  it("shows non-operators only door read-class tools and gates write-class reads and writes", () => {
    mock.operatorSeat = false;
    const html = renderToString(<BrainAdminPanel caps={ALL_BRAIN_ADMIN_TOOLS} />);
    expect(html).toContain('data-testid="brain-admin-operator-gate"');
    expect(html).toContain("Brain files and backups need an operator seat");
    expect(html).toContain("Sign in with an admin account");
    expect(html).toContain("Read a private file");
    expect(html).toContain("List private files");
    expect(html).not.toContain("List brain backups");
    expect(html).not.toContain("Read my stuff");
    expect(html).not.toContain("Read temp stash");
    expect(html).not.toContain("Read registered handlers");
    expect(html).not.toContain("Read a dropbox file");
    expect(html).not.toContain("List dropbox files");
    expect(html).not.toContain("Back up the brain");
    expect(html).not.toContain("Restore from a backup");
    expect(html).not.toContain("Clear the dropbox");
    expect(html).not.toContain("Review backup");
    expect(html).not.toContain("Review delete");

    const writeOnly = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_backup" }]} />,
    );
    expect(writeOnly).toContain("Brain files and backups need an operator seat");
    expect(writeOnly).not.toContain("Back up the brain");
    expect(writeOnly).not.toContain("Review backup");

    const writeClassReadOnly = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_backups", guestClass: "write" }]} />,
    );
    expect(writeClassReadOnly).toContain('data-testid="brain-admin-operator-gate"');
    expect(writeClassReadOnly).not.toContain("List brain backups");
    expect(writeClassReadOnly).not.toContain("<select");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <BrainAdminPanel
        caps={[
          { name: "vant_brain_backups", allowed: false },
          { name: "vant_brain_my_stuff", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("Read my stuff");
    expect(html).not.toContain("List brain backups");
  });
});
