import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [
    { name: "vant_storage_list", guestClass: "read", allowed: true },
    { name: "vant_storage_read", guestClass: "read", allowed: true },
    { name: "vant_tmp_list", guestClass: "read", allowed: true },
    { name: "vant_tmp_get", guestClass: "read", allowed: true },
  ] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

const {
  default: Files,
  FileContentView,
  StorageEntries,
  TmpEntries,
} = await import("../src/modules/files");
const {
  FILE_PREVIEW_LIMIT,
  makePreview,
  normalizeStorageDir,
  normalizeStorageFile,
  parseStorageContent,
  PRIVATE_MODELS_HIDDEN_REASON,
  storageRows,
  TMP_SPACES,
  tmpFileFrom,
  tmpListFrom,
  visibleStorageEntries,
} = await import("../src/modules/files/model");
const { ToolReadCard } = await import("../src/frame/ToolRead");

const plain = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [
    { name: "vant_storage_list", guestClass: "read", allowed: true },
    { name: "vant_storage_read", guestClass: "read", allowed: true },
    { name: "vant_tmp_list", guestClass: "read", allowed: true },
    { name: "vant_tmp_get", guestClass: "read", allowed: true },
  ];
});

describe("files pure helpers", () => {
  it("keeps storage paths inside models and builds the real list/read arguments", () => {
    expect(normalizeStorageDir("public")).toEqual({
      ok: true,
      dir: "public",
      listArg: "models/public/*",
    });
    expect(normalizeStorageDir("models/private/vant/")).toEqual({
      ok: true,
      dir: "private/vant",
      listArg: "models/private/vant/*",
    });
    expect(normalizeStorageDir("")).toEqual({ ok: true, dir: "", listArg: "models/*" });
    expect(normalizeStorageDir(".")).toEqual({ ok: true, dir: "", listArg: "models/*" });
    expect(normalizeStorageDir("../etc")).toMatchObject({ ok: false });
    expect(normalizeStorageDir("/etc/passwd")).toMatchObject({ ok: false });
    expect(normalizeStorageDir("models/public//vant")).toMatchObject({ ok: false });
    expect(normalizeStorageDir("models/public\\vant")).toMatchObject({ ok: false });

    expect(normalizeStorageFile("/models/public/vant/identity.md")).toEqual({
      ok: true,
      path: "public/vant/identity.md",
      arg: "models/public/vant/identity.md",
    });
    expect(normalizeStorageFile("private/vant/notes.md")).toEqual({
      ok: true,
      path: "private/vant/notes.md",
      arg: "models/private/vant/notes.md",
    });
    expect(normalizeStorageFile("")).toMatchObject({ ok: false });
    expect(normalizeStorageFile(".")).toMatchObject({ ok: false });
    expect(normalizeStorageFile("public/")).toMatchObject({ ok: false });
    expect(normalizeStorageFile("../secret")).toMatchObject({ ok: false });
    expect(normalizeStorageFile("/etc/passwd")).toMatchObject({ ok: false });
  });

  it("hides private models when the dashboard setting is off", () => {
    expect(normalizeStorageDir("public", false)).toEqual({
      ok: true,
      dir: "public",
      listArg: "models/public/*",
    });
    expect(normalizeStorageDir("private", false)).toEqual({
      ok: false,
      reason: PRIVATE_MODELS_HIDDEN_REASON,
    });
    expect(normalizeStorageDir("models/private/vant", false)).toMatchObject({ ok: false });
    expect(normalizeStorageFile("private/vant/notes.md", false)).toMatchObject({ ok: false });
    expect(normalizeStorageFile("public/vant/identity.md", false)).toMatchObject({ ok: true });
    expect(normalizeStorageDir("private", true)).toMatchObject({ ok: true });
    expect(normalizeStorageFile("private/vant/notes.md", true)).toMatchObject({ ok: true });
    expect(visibleStorageEntries(["private", "public"], "", false)).toEqual(["public"]);
    expect(visibleStorageEntries(["private", "public"], "", true)).toEqual(["private", "public"]);
    expect(visibleStorageEntries(["vant"], "public", false)).toEqual(["vant"]);
  });

  it("parses real storage list/read answers and previews only what the pod sent", () => {
    expect(storageRows(["/abs/models/private/a.md", "/abs/models/private/b"])).toEqual([
      "a.md",
      "b",
    ]);
    expect(storageRows({ result: ["/abs/models/public/x"] })).toEqual(["x"]);
    expect(storageRows({ entries: [] })).toBeNull();
    expect(storageRows(["ok", ""])).toBeNull();

    expect(parseStorageContent("hello")).toEqual({
      text: "hello",
      totalLength: 5,
      truncated: false,
    });
    expect(parseStorageContent(null)).toMatchObject({ missing: true, text: "" });
    expect(parseStorageContent(42)).toBeNull();
    expect(makePreview("abcdef", 3)).toEqual({ text: "abc", totalLength: 6, truncated: true });

    const big = parseStorageContent("x".repeat(FILE_PREVIEW_LIMIT + 25));
    expect(big).toMatchObject({ truncated: true, totalLength: FILE_PREVIEW_LIMIT + 25 });
    expect(big?.text).toHaveLength(FILE_PREVIEW_LIMIT);
  });

  it("offers only workspace and shared tmp spaces", () => {
    expect(TMP_SPACES).toEqual(["workspace", "shared"]);
  });

  it("parses tmp list/get answers without inventing files or content", () => {
    expect(tmpListFrom({ files: [{ name: "a.txt" }, "b.txt"], space: "shared" })).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(tmpListFrom({ files: [{}] })).toBeNull();
    expect(tmpListFrom(["a.txt"])).toBeNull();

    expect(tmpFileFrom({ name: "a.txt", space: "shared", content: "hello" })).toEqual({
      name: "a.txt",
      space: "shared",
      content: { text: "hello", totalLength: 5, truncated: false },
    });
    expect(tmpFileFrom({ name: "a.txt", space: "shared" })).toBeNull();
    expect(tmpFileFrom({ name: "", space: "shared", content: "x" })).toBeNull();
  });
});

describe("files rendering", () => {
  it("renders entries and file previews with an honest truncation note", () => {
    const storage = plain(
      renderToString(<StorageEntries entries={["identity.md"]} onRead={() => undefined} />),
    );
    expect(storage).toContain("identity.md");
    expect(storage).toContain("Read identity.md");
    const storageEmpty = plain(renderToString(<StorageEntries entries={[]} />));
    expect(storageEmpty).toContain("No entries reported in this directory.");

    const tmp = plain(renderToString(<TmpEntries files={["note.txt"]} onRead={() => undefined} />));
    expect(tmp).toContain("note.txt");
    expect(tmp).toContain("Read note.txt");
    const tmpEmpty = plain(renderToString(<TmpEntries files={[]} />));
    expect(tmpEmpty).toContain("No files reported in this tmp space.");

    const preview = plain(
      renderToString(<FileContentView preview={makePreview("abcdef", 3)} label="file" />),
    );
    expect(preview).toContain("abc");
    expect(preview).toContain("Showing first 3 of 6 characters.");
    const missing = plain(
      renderToString(
        <FileContentView preview={{ ...makePreview(""), missing: true }} label="tmp file" />,
      ),
    );
    expect(missing).toContain("The pod returned no content for this tmp file.");
  });

  it("shows the operator loading cards and the read-only contract", () => {
    const html = plain(renderToString(<Files />));
    expect(html).toContain("Files");
    expect(html).toContain("Operator seat only; list and get only.");
    expect(html).toContain('data-testid="files-storage-list-loading"');
    expect(html).toContain('data-testid="files-tmp-list-loading"');
    expect(html).toContain("vant_storage_list");
    expect(html).toContain("vant_tmp_list");
    expect(html).toContain("handoff area");
    expect(html).toContain("workspace");
    expect(html).not.toContain("myStuff");
    expect(html).not.toContain("yourStuff");
    expect(html).not.toContain("dropbox");
    expect(html).toContain("redacts secret-looking JSON fields");
    expect(html).toContain('data-testid="files-private-hidden"');
    expect(html).not.toContain('data-testid="show-private-models-toggle"');
    expect(html).not.toContain('data-testid="files-guest-gate"');
    expect(html).not.toContain('data-testid="files-content"');
  });

  it("gates non-operator guests before any storage or tmp read runs", () => {
    mock.operatorSeat = false;
    const guest = plain(renderToString(<Files />));
    expect(guest).toContain('data-testid="files-guest-gate"');
    expect(guest).toContain("Files needs an operator seat");
    expect(guest).toContain('data-testid="permission-explainer"');
    expect(guest).toContain("Guest seat (pasted token or no account)");
    expect(guest).not.toContain('data-testid="files-storage-list-loading"');
    expect(guest).not.toContain('data-testid="files-tmp-list-loading"');
    expect(guest).not.toContain('data-testid="files-storage-panel"');
  });

  it("shows the not-connected state", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Files />));
    expect(html).toContain("Not connected");
    expect(html).toContain("read files");
  });

  it("renders shared locked and network read states", () => {
    const locked = plain(
      renderToString(
        <ToolReadCard tool="vant_storage_list" title="Storage" state={{ s: "locked" }} onRetry={() => undefined} testId="probe">
          {() => null}
        </ToolReadCard>,
      ),
    );
    expect(locked).toContain("vant_storage_list needs an operator seat.");
    expect(locked).toContain("It is not a read-class guest action.");
    expect(locked).toContain('data-testid="permission-explainer"');

    const down = plain(
      renderToString(
        <ToolReadCard
          tool="vant_tmp_list"
          title="Tmp"
          state={{ s: "down", err: new ApiError("offline", "network") }}
          onRetry={() => undefined}
          testId="probe"
        >
          {() => null}
        </ToolReadCard>,
      ),
    );
    expect(down).toContain("Not connected");
    expect(down).toContain("vant_tmp_list cannot be read");
  });
});
