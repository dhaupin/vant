import { useEffect, useState } from "react";
import { useOperatorSeat } from "../../frame/conn";
import { useApp } from "../../state";
import { loadDashboardSettings } from "../../lib/dashboard-settings";
import { AppLink } from "../../frame/AppLink";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { ToolPage } from "../../frame/ToolPage";
import { ToolReadCard, useToolRead } from "../../frame/ToolRead";
import {
  toolAccess,
  type AccessTool,
  type ToolAccess,
} from "../../lib/tool-read";
import {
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

/**
 * Module: files (/files, prd-web.md §14).
 * Operator-only read-only view of storage and tmp. Four tools only:
 * vant_storage_list, vant_storage_read, vant_tmp_list, vant_tmp_get.
 * Writes, deletes, clears, and cache tools stay on /tools.
 */

export function FilesGuestGate() {
  return (
    <div
      className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid="files-guest-gate"
    >
      <p className="font-medium">Files needs an operator seat</p>
      <p className="mt-1 text-xs text-ink-soft">
        Storage and tmp reads use an operator-only page. A non-operator guest cannot list or
        read files here. Writes, deletes, and clears stay on the Tools explorer with review and
        confirm.
      </p>
      <PermissionExplainer needed="An admin account with an operator seat for storage and tmp reads" />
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
        No entries reported in this directory.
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
}: {
  files: string[];
  onRead?: (name: string) => void;
}) {
  if (files.length === 0) {
    return (
      <p className="text-xs text-ink-soft" data-testid="files-tmp-empty">
        No files reported in this tmp space.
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

  const refreshAll = () => {
    setStorageListAttempt((value) => value + 1);
    setStorageReadAttempt((value) => value + 1);
    setTmpListAttempt((value) => value + 1);
    setTmpGetAttempt((value) => value + 1);
    setSettingsAttempt((value) => value + 1);
  };

  return (
    <div>
      <p className="mt-2 text-xs text-ink-soft">
        <button
          type="button"
          onClick={refreshAll}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
        >
          Refresh
        </button>
      </p>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="files-storage-panel"
        >
          <h2 className="text-sm font-semibold">Storage</h2>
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
            <label className="flex-1 text-xs text-ink-soft">
              Directory under models
              <input
                value={dirInput}
                onChange={(event) => setDirInput(event.target.value)}
                placeholder="public"
                aria-label="Storage directory under models"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
              />
            </label>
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
            <label className="flex-1 text-xs text-ink-soft">
              File path under models
              <input
                value={fileInput}
                onChange={(event) => setFileInput(event.target.value)}
                placeholder="public/vant/identity.md"
                aria-label="Storage file path under models"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
              />
            </label>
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
              Private models are hidden by the dashboard setting. An admin or operator can change
              this in Settings.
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
          <h2 className="text-sm font-semibold">Tmp</h2>
          <p className="mt-1 text-xs text-ink-soft">
            Read the pod&apos;s tmp spaces: workspace for CLI scratch and shared for the handoff
            area between local tools, agents, and the web. This page uses the unified list and get
            tools only; put, delete, and clear stay on the Tools explorer.
          </p>
          <label className="mt-3 block text-xs text-ink-soft">
            Tmp space
            <select
              value={space}
              onChange={(event) => {
                setSpace(event.target.value as TmpSpace);
                setSelectedTmp(null);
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
          </label>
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
        Writes, deletes, and clears stay on <AppLink to="/tools#vant_storage_write">Tools</AppLink>{" "}
        with review and confirm. The page is read-only and needs an operator seat. Tmp spaces are
        pod-wide; per-guest tmp isolation is a separate decision. The shared space is the handoff
        area for files passed between local tools, agents, and the web.
      </p>
    </div>
  );
}

export default function Files() {
  const operatorSeat = useOperatorSeat();
  return (
    <ToolPage
      title="Files"
      blurb="Read files under models and in tmp scratch spaces. Operator seat only; list and get only."
      noun="read files"
      testId="files"
    >
      {(tools) => (operatorSeat ? <FilesOperatorBody tools={tools} /> : <FilesGuestGate />)}
    </ToolPage>
  );
}
