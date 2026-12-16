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
const ALL_BRAIN_ADMIN_TOOLS = BRAIN_ADMIN_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: "write",
}));

beforeEach(() => {
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("brain admin actions and builders", () => {
  it("covers the five remaining vant_brain tools and marks the three writes", () => {
    expect(BRAIN_ADMIN_ACTIONS.map((row) => row.tool)).toEqual([
      "vant_brain_backups",
      "vant_brain_handlers",
      "vant_brain_backup",
      "vant_brain_restore",
      "vant_brain_clear_handlers",
    ]);
    const writes = BRAIN_ADMIN_ACTIONS.filter((row) => isBrainAdminWrite(row.action)).map(
      (row) => row.tool,
    );
    expect(writes).toEqual([
      "vant_brain_backup",
      "vant_brain_restore",
      "vant_brain_clear_handlers",
    ]);
  });

  it("builds exact read args", () => {
    for (const action of ["backups", "handlers", "clearHandlers"] as const) {
      expect(buildBrainAdminAction(action, {})).toEqual({
        ok: true,
        action,
        tool: BRAIN_ADMIN_ACTIONS.find((row) => row.action === action)?.tool,
        args: {},
      });
    }
  });

  it("builds exact write args including optional password", () => {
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
  });

  it("refuses unsafe backup paths", () => {
    expect(buildBrainAdminAction("backup", {})).toEqual({
      ok: false,
      error: "Enter a backup image path.",
    });
    for (const bad of ["/abs/brain.img", "C:/brain.img", "backups\\brain.img", "../escape.img", "a/../b.img", "backups/a b.img", "backups//x.img"]) {
      expect(buildBrainAdminAction("backup", { path: bad })).toMatchObject({ ok: false });
      expect(buildBrainAdminAction("restore", { path: bad })).toMatchObject({ ok: false });
    }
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
    const blocked = await runBrainAdminAction("restore", { path: "backups/brain.img" });
    expect(blocked.bad).toBe(true);
    expect(blocked.text).toContain("refused — VAF_PATH_BLOCKED: Invalid brain file name");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("backup failed", "refused", 403, { code: "E_OPERATOR_TOOL_DENIED" }),
    );
    const thrown = await runBrainAdminAction("backup", { path: "backups/brain.img" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_OPERATOR_TOOL_DENIED: backup failed");
  });
});

describe("brain admin panel SSR", () => {
  it("hides the panel when no brain admin tools are allowed", () => {
    expect(renderToString(<BrainAdminPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<BrainAdminPanel caps={[{ name: "vant_brain_backup", allowed: false }]} />),
    ).toBe("");
  });

  it("renders the operator panel with the remaining reads and writes", () => {
    const html = renderToString(<BrainAdminPanel caps={ALL_BRAIN_ADMIN_TOOLS} />);
    expect(html).toContain('data-testid="brain-admin-panel"');
    expect(html).toContain("Brain files and backups");
    expect(html).toContain("List brain backups");
    expect(html).toContain("Read registered handlers");
    expect(html).toContain("Back up the brain");
    expect(html).toContain("Restore from a backup");
    expect(html).toContain("Clear handlers");
    expect(html).toContain("List backups");
    expect(html).not.toContain("Brain files and backups need an operator seat");
    expect(html).not.toContain("dropbox");
    expect(html).not.toContain("my stuff");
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

    const clearHandlers = renderToString(
      <BrainAdminPanel caps={[{ name: "vant_brain_clear_handlers" }]} />,
    );
    expect(clearHandlers).toContain("This clears all registered brain handlers.");
    expect(clearHandlers).toContain("Review clear handlers");
  });

  it("gates all five tools for non-operators", () => {
    mock.operatorSeat = false;
    const html = renderToString(<BrainAdminPanel caps={ALL_BRAIN_ADMIN_TOOLS} />);
    expect(html).toContain('data-testid="brain-admin-operator-gate"');
    expect(html).toContain("Brain files and backups need an operator seat");
    expect(html).toContain("Sign in with an admin account");
    expect(html).not.toContain("List brain backups");
    expect(html).not.toContain("Read registered handlers");
    expect(html).not.toContain("Back up the brain");
    expect(html).not.toContain("Restore from a backup");
    expect(html).not.toContain("Clear handlers");
    expect(html).not.toContain("Review backup");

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
          { name: "vant_brain_handlers", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("Read registered handlers");
    expect(html).not.toContain("List brain backups");
  });
});
