import { useEffect, useState } from "react";
import { useOperatorSeat } from "../../frame/conn";
import { useApp } from "../../state";
import { loadDashboardSettings } from "../../lib/dashboard-settings";
import { AppLink } from "../../frame/AppLink";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { ToolPage } from "../../frame/ToolPage";
import { ToolReadCard, useToolRead } from "../../frame/ToolRead";
import { Help } from "../../frame/Tooltip";
import {
  toolAccess,
  type AccessTool,
  type ToolAccess,
} from "../../lib/tool-read";
import {
  buildTmpClear,
  buildTmpDelete,
  buildTmpPut,
  normalizeStorageDir,
  normalizeStorageFile,
  parseStorageContent,
  storageRows,
  tmpFileFrom,
  tmpListFrom,
  visibleStorageEntries,
  TMP_SPACES,
  type FilePreview,
  type StorageDirQuery,
  type TmpSpace,
} from "./model";
import { runTmpClear, runTmpDelete, runTmpPut } from "./actions";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: files (/files, prd-web.md §14).
 * Operator-only view of storage and tmp. Storage reads stay read-only here:
 * vant_storage_list and vant_storage_read. Tmp uses the unified handoff tools:
 * list, get, put, delete, and clear, with review and confirmation before each
 * write. Storage writes and cache tools stay on /tools.
 */

export function FilesGuestGate() {
  return (
    <div
      className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid="files-guest-gate"
    >
      <p className="font-medium">
        <Help text="Files reads models storage and manages tmp files through operator-only tools. A guest seat cannot use this page; bind an operator seat from an admin account in Settings.">
          Files needs an operator seat
        </Help>
      </p>
      <p className="mt-1 text-xs text-ink-soft">
        Files uses an operator-only page. A non-operator guest cannot list, read, put, delete, or
        clear storage and tmp files here. Sign in with an admin account and bind an operator seat
        in Settings to use Files.
      </p>
      <PermissionExplainer needed="An admin account with an operator seat for storage and tmp file actions" />
    </div>
  );
}

export function StorageEntries({
  entries,
  onRead,
}: {
  entries: string[];
  onRead?: (name: string) => void;
}) {
  if (entries.length === 0) {
    return (
      <p className="text-xs text-ink-soft" data-testid="files-storage-empty">
        <Help text="The pod returned no files in this directory. Check the directory path, or confirm the files exist under the pod's models root.">
          No entries reported in this directory.
        </Help>
      </p>
    );
  }
  return (
    <ul className="space-y-1" data-testid="files-storage-entries">
      {entries.map((name, index) => (
        <li
          key={`${name}-${index}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-paper px-2 py-1 text-xs"
        >
          <span className="break-all font-mono">{name}</span>
          {onRead ? (
            <button
              type="button"
              onClick={() => onRead(name)}
              className="rounded border border-line px-2 py-0.5 text-[10px] hover:bg-ink/5"
            >
              Read {name}
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function TmpEntries({
  files,
  onRead,
  onDelete,
  deleteDisabled = false,
}: {
  files: string[];
  onRead?: (name: string) => void;
  onDelete?: (name: string) => void;
  deleteDisabled?: boolean;
}) {
  if (files.length === 0) {
    return (
      <p className="text-xs text-ink-soft" data-testid="files-tmp-empty">
        <Help text="The pod returned no files in this tmp space. Choose the other space or write a file with the Put form.">
          No files reported in this tmp space.
        </Help>
      </p>
    );
  }
  return (
    <ul className="space-y-1" data-testid="files-tmp-entries">
      {files.map((name, index) => (
        <li
          key={`${name}-${index}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-paper px-2 py-1 text-xs"
        >
          <span className="break-all font-mono">{name}</span>
          <div className="flex flex-wrap items-center gap-1">
            {onRead ? (
              <button
                type="button"
                onClick={() => onRead(name)}
                className="rounded border border-line px-2 py-0.5 text-[10px] hover:bg-ink/5"
              >
                Read {name}
              </button>
            ) : null}
            {onDelete ? (
              <button
                type="button"
                onClick={() => onDelete(name)}
                disabled={deleteDisabled}
                className="rounded border border-err/40 px-2 py-0.5 text-[10px] text-err hover:bg-err/10 disabled:opacity-50"
              >
                Delete {name}
              </button>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function FileContentView({ preview, label }: { preview: FilePreview; label: string }) {
  if (preview.missing) {
    return (
      <p className="text-xs text-ink-soft" data-testid="files-missing">
        The pod returned no content for this {label}. It may be absent or unreadable.
      </p>
    );
  }
  return (
    <div>
      <pre
        className="max-h-80 overflow-auto rounded border border-line bg-paper p-2 font-mono text-[11px] whitespace-pre-wrap break-words"
        data-testid="files-content"
      >
        {preview.text}
      </pre>
      {preview.truncated ? (
        <p className="mt-1 text-[10px] text-ink-soft" data-testid="files-truncated">
          Showing first {preview.text.length} of {preview.totalLength} characters.
        </p>
      ) : null}
    </div>
  );
}

function StorageReadCard({
  file,
  access,
  attempt,
  onRetry,
}: {
  file: { path: string; arg: string };
  access: ToolAccess;
  attempt: number;
  onRetry: () => void;
}) {
  const state = useToolRead("vant_storage_read", access, parseStorageContent, attempt, {
    path: file.arg,
  });
  return (
    <ToolReadCard
      tool="vant_storage_read"
      title={`File: ${file.path}`}
      state={state}
      onRetry={onRetry}
      testId="files-storage-read"
    >
      {(preview) => <FileContentView preview={preview} label="file" />}
    </ToolReadCard>
  );
}

function TmpReadCard({
  space,
  name,
  access,
  attempt,
  onRetry,
}: {
  space: TmpSpace;
  name: string;
  access: ToolAccess;
  attempt: number;
  onRetry: () => void;
}) {
  const state = useToolRead("vant_tmp_get", access, tmpFileFrom, attempt, { space, name });
  return (
    <ToolReadCard
      tool="vant_tmp_get"
      title={`Tmp: ${space}/${name}`}
      state={state}
      onRetry={onRetry}
      testId="files-tmp-read"
    >
      {(file) => (
        <div data-testid="files-tmp-file">
          <p className="mb-1 break-all font-mono text-[10px] text-ink-soft">
            {file.space}/{file.name}
          </p>
          <FileContentView preview={file.content} label="tmp file" />
        </div>
      )}
    </ToolReadCard>
  );
}

export function FilesOperatorBody({ tools }: { tools: AccessTool[] }) {
  const operatorSeat = useOperatorSeat();
  const property = useApp((s) => s.property);
  const [showPrivateModels, setShowPrivateModels] = useState(false);
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const storageListAccess = toolAccess(tools, "vant_storage_list", operatorSeat, true);
  const storageReadAccess = toolAccess(tools, "vant_storage_read", operatorSeat, true);
  const tmpListAccess = toolAccess(tools, "vant_tmp_list", operatorSeat, true);
  const tmpGetAccess = toolAccess(tools, "vant_tmp_get", operatorSeat, true);
  const tmpPutAccess = toolAccess(tools, "vant_tmp_put", operatorSeat, true);
  const tmpDeleteAccess = toolAccess(tools, "vant_tmp_delete", operatorSeat, true);
  const tmpClearAccess = toolAccess(tools, "vant_tmp_clear", operatorSeat, true);

  const [dirInput, setDirInput] = useState("public");
  const [dirQuery, setDirQuery] = useState<StorageDirQuery>({
    dir: "public",
    listArg: "models/public/*",
  });
  const [dirError, setDirError] = useState<string | null>(null);
  const [storageListAttempt, setStorageListAttempt] = useState(0);
  const [fileInput, setFileInput] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<{ path: string; arg: string } | null>(null);
  const [storageReadAttempt, setStorageReadAttempt] = useState(0);
  const [space, setSpace] = useState<TmpSpace>("shared");
  const [tmpListAttempt, setTmpListAttempt] = useState(0);
  const [selectedTmp, setSelectedTmp] = useState<string | null>(null);
  const [tmpGetAttempt, setTmpGetAttempt] = useState(0);
  const [tmpNameInput, setTmpNameInput] = useState("");
  const [tmpContentInput, setTmpContentInput] = useState("");
  const [tmpPutError, setTmpPutError] = useState<string | null>(null);
  const [pendingTmp, setPendingTmp] = useState<{
    kind: "put" | "delete" | "clear";
    short: string;
    warning: string;
    name?: string;
    run: () => Promise<{ text: string; bad: boolean }>;
  } | null>(null);
  const [tmpWriteBusy, setTmpWriteBusy] = useState(false);
  const [tmpWriteOut, setTmpWriteOut] = useState<{ text: string; bad: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    loadDashboardSettings(property).then((settings) => {
      if (alive) setShowPrivateModels(settings.showPrivateModels);
    });
    return () => {
      alive = false;
    };
  }, [property, settingsAttempt]);

  const storageListState = useToolRead(
    "vant_storage_list",
    storageListAccess,
    storageRows,
    storageListAttempt,
    { dir: dirQuery.listArg },
  );
  const tmpListState = useToolRead(
    "vant_tmp_list",
    tmpListAccess,
    tmpListFrom,
    tmpListAttempt,
    { space },
  );

  const applyDir = () => {
    const result = normalizeStorageDir(dirInput, showPrivateModels);
    if (!result.ok) {
      setDirError(result.reason);
      return;
    }
    setDirError(null);
    setDirQuery({ dir: result.dir, listArg: result.listArg });
    setSelectedFile(null);
    setStorageListAttempt((value) => value + 1);
  };

  const openStorageName = (name: string) => {
    const result = normalizeStorageFile(
      dirQuery.dir ? `${dirQuery.dir}/${name}` : name,
      showPrivateModels,
    );
    if (!result.ok) {
      setDirError(result.reason);
      return;
    }
    setDirError(null);
    setSelectedFile({ path: result.path, arg: result.arg });
    setStorageReadAttempt((value) => value + 1);
  };

  const applyFile = () => {
    const result = normalizeStorageFile(fileInput, showPrivateModels);
    if (!result.ok) {
      setFileError(result.reason);
      return;
    }
    setFileError(null);
    setSelectedFile({ path: result.path, arg: result.arg });
    setStorageReadAttempt((value) => value + 1);
  };

  const tmpAccessNote = (access: ToolAccess, tool: string): string | null => {
    if (access === "usable") return null;
    if (access === "locked") return `${tool} needs an operator seat.`;
    if (access === "refused") return `The pod refuses ${tool} for this seat.`;
    return `This pod does not offer ${tool}.`;
  };
  const tmpWriteNotes = [
    tmpAccessNote(tmpPutAccess, "vant_tmp_put"),
    tmpAccessNote(tmpDeleteAccess, "vant_tmp_delete"),
    tmpAccessNote(tmpClearAccess, "vant_tmp_clear"),
  ].filter((note): note is string => !!note);

  const requestTmpPut = () => {
    const built = buildTmpPut(space, tmpNameInput, tmpContentInput);
    if (!built.ok) {
      setTmpPutError(built.error);
      return;
    }
    if (tmpPutAccess !== "usable") {
      setTmpPutError(tmpAccessNote(tmpPutAccess, "vant_tmp_put"));
      return;
    }
    const name = String(built.args.name);
    setTmpPutError(null);
    setTmpWriteOut(null);
    setPendingTmp({
      kind: "put",
      short: "put",
      name,
      warning: `This writes "${name}" to the ${space} space. Review it, then confirm.`,
      run: () => runTmpPut(space, name, tmpContentInput),
    });
  };

  const requestTmpDelete = (name: string) => {
    const built = buildTmpDelete(space, name);
    if (!built.ok) {
      setPendingTmp(null);
      setTmpWriteOut({ text: built.error, bad: true });
      return;
    }
    if (tmpDeleteAccess !== "usable") {
      setPendingTmp(null);
      setTmpWriteOut({ text: tmpAccessNote(tmpDeleteAccess, "vant_tmp_delete") ?? "Delete needs an operator seat.", bad: true });
      return;
    }
    const safeName = String(built.args.name);
    setTmpPutError(null);
    setTmpWriteOut(null);
    setPendingTmp({
      kind: "delete",
      short: `delete ${safeName}`,
      name: safeName,
      warning: `This deletes "${safeName}" from the ${space} space. This cannot be undone. Review it, then confirm.`,
      run: () => runTmpDelete(space, safeName),
    });
  };

  const requestTmpClear = () => {
    const built = buildTmpClear(space);
    if (!built.ok) {
      setPendingTmp(null);
      setTmpWriteOut({ text: built.error, bad: true });
      return;
    }
    if (tmpClearAccess !== "usable") {
      setPendingTmp(null);
      setTmpWriteOut({ text: tmpAccessNote(tmpClearAccess, "vant_tmp_clear") ?? "Clear needs an operator seat.", bad: true });
      return;
    }
    setTmpPutError(null);
    setTmpWriteOut(null);
    setPendingTmp({
      kind: "clear",
      short: `clear ${space}`,
      warning: `This deletes every file in the ${space} space. This cannot be undone. Review it, then confirm.`,
      run: () => runTmpClear(space),
    });
  };

  const runPendingTmp = async () => {
    if (!pendingTmp || tmpWriteBusy) return;
    setTmpWriteBusy(true);
    setTmpWriteOut(null);
    try {
      const out = await pendingTmp.run();
      setTmpWriteOut(out);
      if (!out.bad) {
        setTmpListAttempt((value) => value + 1);
        if (pendingTmp.kind === "put") {
          setTmpNameInput("");
          setTmpContentInput("");
          setSelectedTmp(pendingTmp.name ?? null);
          setTmpGetAttempt((value) => value + 1);
        } else if (pendingTmp.kind === "delete") {
          if (selectedTmp === pendingTmp.name) setSelectedTmp(null);
        } else {
          setSelectedTmp(null);
        }
      }
    } finally {
      setTmpWriteBusy(false);
      setPendingTmp(null);
    }
  };

  const refreshAll = () => {
    setStorageListAttempt((value) => value + 1);
    setStorageReadAttempt((value) => value + 1);
    setTmpListAttempt((value) => value + 1);
    setTmpGetAttempt((value) => value + 1);
    setSettingsAttempt((value) => value + 1);
  };

  return (
    <div>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
        <button
          type="button"
          onClick={refreshAll}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
        >
          Refresh
        </button>
        <Help text="Reads the storage list, tmp list, the open preview, and the dashboard display setting again. It does not change any file.">
          <span>Refresh reloads every list and preview on this page.</span>
        </Help>
      </p>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="files-storage-panel"
        >
          <h2 className="text-sm font-semibold">
            <Help text="Read-only view of files under the pod's models directory. Reads stay inside the models root and secret-looking JSON fields are redacted by the pod.">
              Storage
            </Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            Read files under <span className="font-mono">models/</span>. Paths are relative to{" "}
            <span className="font-mono">models/</span>; the pod confines reads to the models root
            and redacts secret-looking JSON fields.
          </p>
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              applyDir();
            }}
          >
            <FieldLabel
              className="flex-1 text-xs text-ink-soft"
              label={<>Directory under models</>}
              help="Folder under models to list, for example public or private/vant. Leave it empty to list the models root."
            >
              <input
                value={dirInput}
                onChange={(event) => setDirInput(event.target.value)}
                placeholder="public"
                aria-label="Storage directory under models"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
              />
            </FieldLabel>
            <button
              type="submit"
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              List directory
            </button>
          </form>
          {dirError ? (
            <p role="alert" className="mt-1 text-xs text-err" data-testid="files-storage-dir-error">
              {dirError}
            </p>
          ) : null}
          <div className="mt-3">
            <ToolReadCard
              tool="vant_storage_list"
              title={`Directory: ${dirQuery.dir || "models"}`}
              state={storageListState}
              onRetry={() => setStorageListAttempt((value) => value + 1)}
              testId="files-storage-list"
            >
              {(entries) => (
                <StorageEntries
                  entries={visibleStorageEntries(entries, dirQuery.dir, showPrivateModels)}
                  onRead={openStorageName}
                />
              )}
            </ToolReadCard>
          </div>
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              applyFile();
            }}
          >
            <FieldLabel
              className="flex-1 text-xs text-ink-soft"
              label={<>File path under models</>}
              help="Path to one file under models, for example public/vant/identity.md. The pod refuses paths outside the models root."
            >
              <input
                value={fileInput}
                onChange={(event) => setFileInput(event.target.value)}
                placeholder="public/vant/identity.md"
                aria-label="Storage file path under models"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
              />
            </FieldLabel>
            <button
              type="submit"
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Read file
            </button>
          </form>
          {fileError ? (
            <p role="alert" className="mt-1 text-xs text-err" data-testid="files-storage-file-error">
              {fileError}
            </p>
          ) : null}
          {!showPrivateModels ? (
            <p className="mt-2 text-[11px] text-ink-soft" data-testid="files-private-hidden">
              <Help text="The show private models display setting is off for this property. Only an admin account with an active operator seat can change it in Settings.">
                Private models are hidden by the dashboard setting. An admin or operator can change
                this in Settings.
              </Help>
            </p>
          ) : null}
          <div className="mt-3">
            {selectedFile ? (
              <StorageReadCard
                file={selectedFile}
                access={storageReadAccess}
                attempt={storageReadAttempt}
                onRetry={() => setStorageReadAttempt((value) => value + 1)}
              />
            ) : (
              <p className="text-xs text-ink-soft" data-testid="files-storage-read-prompt">
                Choose an entry or type a file path to read it.
              </p>
            )}
          </div>
        </section>

        <section className="rounded-lg border border-line bg-surface p-4" data-testid="files-tmp-panel">
          <h2 className="text-sm font-semibold">
            <Help text="Tmp is the pod's scratch space for handoffs. workspace is for CLI scratch; shared is the handoff area between local tools, agents, and the web. Writes need an operator seat and review.">
              Tmp
            </Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            Use the pod&apos;s tmp spaces: workspace for CLI scratch and shared for the handoff
            area between local tools, agents, and the web. Shared is the default. List and read
            work here; put, delete, and clear need an operator seat and a review step.
          </p>
          <FieldLabel
            className="mt-3 block text-xs text-ink-soft"
            label={<>Tmp space</>}
            help="Choose workspace for CLI scratch files or shared for the handoff area between tools, agents, and the web. Listing and reading work for both spaces."
          >
            <select
              value={space}
              onChange={(event) => {
                setSpace(event.target.value as TmpSpace);
                setSelectedTmp(null);
                setPendingTmp(null);
                setTmpWriteOut(null);
                setTmpPutError(null);
              }}
              aria-label="Tmp space"
              className="mt-1 block w-full rounded border border-line bg-paper px-2 py-1 text-xs text-ink"
            >
              {TMP_SPACES.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </FieldLabel>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={requestTmpClear}
              disabled={tmpClearAccess !== "usable" || tmpWriteBusy}
              className="rounded border border-err/40 px-2 py-1 text-xs text-err hover:bg-err/10 disabled:opacity-50"
              data-testid="files-tmp-clear-button"
            >
              Clear {space}
            </button>
            <span className="text-[11px] text-ink-soft">
              <Help text="Clear removes every file in the selected tmp space. The pod asks for review and confirmation before it runs; this cannot be undone.">
                Deletes every file in this space after confirmation.
              </Help>
            </span>
          </div>
          {tmpWriteNotes.length > 0 || !operatorSeat ? (
            <div
              className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
              data-testid="files-tmp-write-gate"
            >
              <p className="font-medium text-ink">
                <Help text="Tmp writes use operator-only tools. Each closed tool is listed below with the reason; a guest seat cannot put, delete, or clear tmp files.">
                  Some tmp file changes are closed for this seat
                </Help>
              </p>
              <p className="mt-1">
                Each control stays closed unless this seat can call its operator tool. Sign in
                with an admin account and bind an operator seat in Settings to use all three.
              </p>
              {tmpWriteNotes.map((note) => (
                <p key={note} className="mt-1 font-mono text-[11px]">
                  {note}
                </p>
              ))}
              {!operatorSeat ? (
                <PermissionExplainer needed="Operator seat for tmp put, delete, and clear" />
              ) : null}
            </div>
          ) : null}
          {tmpWriteOut ? (
            <pre
              role={tmpWriteOut.bad ? "alert" : "status"}
              aria-live="polite"
              data-testid="files-tmp-write-result"
              className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
                tmpWriteOut.bad ? "border-err/40 text-err" : "border-line"
              }`}
            >
              {tmpWriteOut.text}
            </pre>
          ) : null}
          {pendingTmp ? (
            <div
              className="mt-3 rounded border border-err/40 bg-err/10 p-3 text-xs text-err"
              data-testid="files-tmp-confirm"
            >
              <p>
                <Help text="Review the effect, then confirm to send the call. Cancel leaves the pod unchanged. The door still checks the call on confirmation.">
                  {pendingTmp.warning}
                </Help>
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void runPendingTmp()}
                  disabled={tmpWriteBusy}
                  className="rounded bg-accent px-2 py-1 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
                  data-testid="files-tmp-confirm-button"
                >
                  {tmpWriteBusy ? "Running…" : `Confirm ${pendingTmp.short}`}
                </button>
                <button
                  type="button"
                  onClick={() => setPendingTmp(null)}
                  disabled={tmpWriteBusy}
                  className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          <form
            className="mt-4 rounded border border-line bg-paper p-3"
            data-testid="files-tmp-put-form"
            onSubmit={(event) => {
              event.preventDefault();
              requestTmpPut();
            }}
          >
            <h3 className="text-xs font-semibold">
              <Help text="Write a small text file to the selected tmp space after review. Names stay flat (no folders). Content is capped at 1 MB. Existing files with the same name are overwritten.">
                Put text file in {space}
              </Help>
            </h3>
            <p className="mt-1 text-[11px] text-ink-soft">
              Names stay flat in the space. Content is limited to 1 MB and goes through{" "}
              <span className="font-mono">vant_tmp_put</span> after review.
            </p>
            <FieldLabel
              className="mt-2 block text-xs text-ink-soft"
              label={<>File name</>}
              help="A flat file name inside the selected tmp space, for example handoff.txt. Slashes and parent paths are refused."
            >
              <input
                value={tmpNameInput}
                onChange={(event) => {
                  setTmpNameInput(event.target.value);
                  setTmpPutError(null);
                  setPendingTmp(null);
                }}
                placeholder="handoff.txt"
                aria-label="Tmp file name"
                disabled={tmpPutAccess !== "usable" || tmpWriteBusy}
                className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs text-ink disabled:opacity-50"
              />
            </FieldLabel>
            <FieldLabel
              className="mt-2 block text-xs text-ink-soft"
              label={<>Text content</>}
              help="The text to write into the tmp file, up to 1 MB. Review put shows the pending write before anything changes."
            >
              <textarea
                value={tmpContentInput}
                onChange={(event) => {
                  setTmpContentInput(event.target.value);
                  setTmpPutError(null);
                  setPendingTmp(null);
                }}
                rows={3}
                placeholder="Text to hand off"
                aria-label="Tmp file content"
                disabled={tmpPutAccess !== "usable" || tmpWriteBusy}
                className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs text-ink disabled:opacity-50"
              />
            </FieldLabel>
            {tmpPutError ? (
              <p role="alert" className="mt-1 text-xs text-err" data-testid="files-tmp-put-error">
                {tmpPutError}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={tmpPutAccess !== "usable" || tmpWriteBusy}
              className="mt-2 rounded border border-line bg-surface px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              Review put
            </button>
          </form>
          <div className="mt-3">
            <ToolReadCard
              tool="vant_tmp_list"
              title={`Space: ${space}`}
              state={tmpListState}
              onRetry={() => setTmpListAttempt((value) => value + 1)}
              testId="files-tmp-list"
            >
              {(files) => (
                <TmpEntries
                  files={files}
                  onRead={(name) => {
                    setSelectedTmp(name);
                    setTmpGetAttempt((value) => value + 1);
                  }}
                  onDelete={requestTmpDelete}
                  deleteDisabled={tmpDeleteAccess !== "usable" || tmpWriteBusy}
                />
              )}
            </ToolReadCard>
          </div>
          <div className="mt-3">
            {selectedTmp ? (
              <TmpReadCard
                space={space}
                name={selectedTmp}
                access={tmpGetAccess}
                attempt={tmpGetAttempt}
                onRetry={() => setTmpGetAttempt((value) => value + 1)}
              />
            ) : (
              <p className="text-xs text-ink-soft" data-testid="files-tmp-read-prompt">
                Choose a tmp file to read it.
              </p>
            )}
          </div>
        </section>
      </div>
      <p className="mt-4 text-xs text-ink-soft">
        Storage writes stay on <AppLink to="/tools#vant_storage_write">Tools</AppLink> with review
        and confirm. Tmp put, delete, and clear on this page need an operator seat and review.
        Tmp spaces are pod-wide; per-guest tmp isolation is a separate decision. The shared space
        is the handoff area for files passed between local tools, agents, and the web.
      </p>
    </div>
  );
}

export default function Files() {
  const operatorSeat = useOperatorSeat();
  return (
    <ToolPage
      title="Files"
      blurb="Read files under models and manage the shared tmp handoff. Operator seat only; tmp writes need review."
      noun="manage files"
      testId="files"
    >
      {(tools) => (operatorSeat ? <FilesOperatorBody tools={tools} /> : <FilesGuestGate />)}
    </ToolPage>
  );
}
