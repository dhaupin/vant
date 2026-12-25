import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import {
  NotConnected,
  useDoorOpen,
  useOperatorSeat,
  useToolsQuery,
  toolsByPrefix,
} from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: objects (catalog #34, route /objects; prd-web.md 4.4 B).
 *
 * The pod owns the object definitions. An object is a named container with a
 * kind, a title, an optional display hint, and typed ports (`type:target`)
 * that point at agents, tools, files, services, connectors, relays, nodes,
 * other objects, links, or notes. This page renders the pod's list as a tree
 * of chassis rows with their ports. Changes need an operator seat and still
 * go through the pod's own door verbs and refusals.
 */

const TOOLS = {
  list: "object_list",
  get: "object_get",
  define: "object_define",
  attach: "object_attach",
  detach: "object_detach",
  remove: "object_delete",
} as const;

export const ATTACH_TYPES = [
  "agent",
  "tool",
  "file",
  "service",
  "connector",
  "relay",
  "node",
  "object",
  "link",
  "note",
] as const;

const OBJECT_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;

const INTRO =
  "Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to an agent, tool, file, service, connector, relay, node, other object, link, or note.";

export interface ObjectRef {
  type: string;
  target: string;
  raw: string;
}

export interface PodObject {
  id: string;
  kind: string;
  title: string;
  schema?: unknown;
  attaches: ObjectRef[];
  createdAt?: number;
  updatedAt?: number;
  definedBy?: string;
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function timeOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/** Read one `type:target` port reference. Malformed values return null. */
export function splitRef(ref: unknown): ObjectRef | null {
  if (typeof ref !== "string") return null;
  const raw = ref.trim();
  if (!raw) return null;
  const at = raw.indexOf(":");
  if (at <= 0 || at === raw.length - 1) return null;
  const type = raw.slice(0, at).trim().toLowerCase();
  const target = raw.slice(at + 1).trim();
  if (!/^[a-z][a-z0-9_-]*$/.test(type) || !target) return null;
  return { type, target, raw };
}

/** Parse a stored attaches array, dropping malformed entries and duplicates. */
export function parseRefs(value: unknown): ObjectRef[] {
  if (!Array.isArray(value)) return [];
  const out: ObjectRef[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const ref = splitRef(item);
    if (!ref || seen.has(ref.raw)) continue;
    seen.add(ref.raw);
    out.push(ref);
  }
  return out;
}

/**
 * Normalize the pod's object list. Accepts a bare array or `{ objects }`
 * (wrapped or unwrapped). Malformed rows are dropped instead of invented.
 */
export function normalizeObjects(raw: unknown): PodObject[] {
  const value = unwrap(raw);
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.objects)
      ? value.objects
      : [];
  const out: PodObject[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const kind = text(row.kind) ?? "object";
    const title = text(row.title) ?? id;
    const created = timeOrUndefined(row.createdAt);
    const updated = timeOrUndefined(row.updatedAt);
    const definedBy = text(row.definedBy);
    out.push({
      id,
      kind,
      title,
      ...(row.schema !== undefined && row.schema !== null ? { schema: row.schema } : {}),
      attaches: parseRefs(row.attaches),
      ...(created !== undefined ? { createdAt: created } : {}),
      ...(updated !== undefined ? { updatedAt: updated } : {}),
      ...(definedBy ? { definedBy } : {}),
      raw: row,
    });
  }
  return out;
}

export interface DefineForm {
  id: string;
  kind: string;
  title: string;
  attaches: string;
}

export type DefineCheck =
  | { ok: true; args: { id: string; kind: string; title: string; attaches: string[] } }
  | { ok: false; error: string };

/** Validate the define form before any door call; the pod still owns the verdict. */
export function validateDefineForm(form: DefineForm): DefineCheck {
  const id = form.id.trim();
  const kind = form.kind.trim();
  const title = form.title.trim();
  if (!OBJECT_ID_RE.test(id)) {
    return {
      ok: false,
      error:
        "Object ID must start with a lowercase letter and use 2 to 48 lowercase letters, numbers, or dashes.",
    };
  }
  if (!kind) return { ok: false, error: "Enter a kind for this object." };
  if (kind.length > 64) return { ok: false, error: "Keep the kind to 64 characters or fewer." };
  if (!title) return { ok: false, error: "Enter a title for this object." };
  if (title.length > 120) return { ok: false, error: "Keep the title to 120 characters or fewer." };

  const refs: string[] = [];
  const seen = new Set<string>();
  const lines = form.attaches.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const ref = splitRef(line);
    if (!ref) {
      return {
        ok: false,
        error: `Port line ${i + 1} must look like type:target, for example agent:agent-1.`,
      };
    }
    if (!seen.has(ref.raw)) {
      seen.add(ref.raw);
      refs.push(ref.raw);
    }
  }
  return { ok: true, args: { id, kind, title, attaches: refs } };
}

export function formatTime(value: number | string | null | undefined): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "not reported";
  }
  try {
    return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return String(value);
  }
}

function schemaText(schema: unknown): string | null {
  if (schema === undefined || schema === null) return null;
  if (typeof schema === "string") return schema.trim() ? schema.trim() : null;
  try {
    const body = JSON.stringify(schema, null, 2);
    return body === undefined ? null : body;
  } catch {
    return null;
  }
}

function problemOf(error: unknown): { message: string; status?: number } {
  if (error instanceof ApiError) {
    return error.status !== undefined
      ? { message: error.message, status: error.status }
      : { message: error.message };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: "The pod did not answer." };
}

async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const raw = await exec(name, args);
  return unwrap(raw) as T;
}

function hasListShape(raw: unknown): boolean {
  const value = unwrap(raw);
  return Array.isArray(value) || (isRecord(value) && Array.isArray(value.objects));
}

function Section({
  title,
  hint,
  help,
  children,
}: {
  title: string;
  hint?: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-6 min-w-0">
      <h2 className="text-base font-semibold">{help ? <Help text={help}>{title}</Help> : title}</h2>
      {hint ? <p className="mt-0.5 text-xs text-ink-soft">{hint}</p> : null}
      <div className="mt-3 min-w-0">{children}</div>
    </section>
  );
}

function KindBadge({ kind }: { kind: string }) {
  return (
    <span className="shrink-0 rounded-full border border-line bg-paper px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-ink-soft">
      {kind}
    </span>
  );
}

function PortRow({
  port,
  canDetach,
  busy,
  onDetach,
}: {
  port: ObjectRef;
  canDetach: boolean;
  busy: boolean;
  onDetach: (ref: string) => void;
}) {
  return (
    <li className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 border-t border-line px-3 py-2 text-xs first:border-t-0">
      <span className="shrink-0 rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-accent">
        {port.type}
      </span>
      <span className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink">
        {port.target}
      </span>
      {port.type === "object" ? (
        <Help text="This port points at another object. Detaching it removes only this reference; the other object stays on the pod.">
          <span className="shrink-0 text-[10px] text-ink-soft">Nested object</span>
        </Help>
      ) : null}
      {canDetach ? (
        <Help text="Remove this port reference from the object. The object and the target it points to are not deleted.">
          <button
            type="button"
            onClick={() => onDetach(port.raw)}
            disabled={busy}
            className="shrink-0 rounded border border-line px-2 py-0.5 text-[11px] hover:bg-ink/5 disabled:opacity-50"
          >
            {busy ? "Removing…" : "Detach"}
          </button>
        </Help>
      ) : null}
    </li>
  );
}

export function ObjectChassis({
  object,
  canAttach,
  canDetach,
  canDelete,
  onChanged,
}: {
  object: PodObject;
  canAttach: boolean;
  canDetach: boolean;
  canDelete: boolean;
  onChanged: (notice: string) => void;
}) {
  const [portType, setPortType] = useState<string>(ATTACH_TYPES[0]);
  const [portTarget, setPortTarget] = useState("");
  const [actionError, setActionError] = useState<{ message: string; status?: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const schema = schemaText(object.schema);

  const attach = async () => {
    const ref = splitRef(`${portType}:${portTarget}`);
    if (!ref) {
      setActionError({ message: "Enter a target for this port, such as agent-1." });
      return;
    }
    setActionError(null);
    setActionBusy("attach");
    try {
      await callTool(TOOLS.attach, { id: object.id, ref: ref.raw });
      setPortTarget("");
      onChanged(`Attached ${ref.raw} to ${object.id}.`);
    } catch (err) {
      setActionError(problemOf(err));
    } finally {
      setActionBusy(null);
    }
  };

  const detach = async (ref: string) => {
    setActionError(null);
    setActionBusy(`detach:${ref}`);
    try {
      await callTool(TOOLS.detach, { id: object.id, ref });
      onChanged(`Detached ${ref} from ${object.id}.`);
    } catch (err) {
      setActionError(problemOf(err));
    } finally {
      setActionBusy(null);
    }
  };

  const remove = async () => {
    setActionError(null);
    setActionBusy("delete");
    try {
      await callTool(TOOLS.remove, { id: object.id });
      setConfirmDelete(false);
      onChanged(`Deleted object ${object.id}.`);
    } catch (err) {
      setActionError(problemOf(err));
    } finally {
      setActionBusy(null);
    }
  };

  return (
    <li
      className="min-w-0 rounded-lg border border-line bg-surface p-3 text-sm"
      data-testid="object-chassis"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="break-words font-medium">{object.title}</span>
            <KindBadge kind={object.kind} />
          </div>
          <p className="mt-0.5 break-all font-mono text-[10px] text-ink-soft">{object.id}</p>
          <p className="mt-1 break-words text-[10px] text-ink-soft">
            {object.definedBy ? `Defined by ${object.definedBy} · ` : ""}
            Created {formatTime(object.createdAt)}
            {object.updatedAt ? ` · Updated ${formatTime(object.updatedAt)}` : ""}
          </p>
        </div>
        {canDelete ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {confirmDelete ? (
              <>
                <Help text="Confirming deletes this object definition from the pod. Ports are removed with it; other objects stay. This cannot be undone.">
                  <button
                    type="button"
                    onClick={() => void remove()}
                    disabled={actionBusy !== null}
                    className="rounded border border-err/40 px-2 py-0.5 text-xs text-err hover:bg-err/5 disabled:opacity-50"
                  >
                    {actionBusy === "delete" ? "Deleting…" : "Confirm delete"}
                  </button>
                </Help>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  disabled={actionBusy !== null}
                  className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-50"
                >
                  Cancel
                </button>
              </>
            ) : (
              <Help text="Ask the pod to delete this object definition. The first click asks for confirmation; the second sends the delete.">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={actionBusy !== null}
                  className="rounded border border-line px-2 py-0.5 text-xs text-err hover:bg-err/5 disabled:opacity-50"
                >
                  Delete object
                </button>
              </Help>
            )}
          </div>
        ) : null}
      </div>

      {schema ? (
        <details className="mt-2 text-[10px] text-ink-soft">
          <summary className="cursor-pointer">
            <Help text="Optional display hint stored for this object. It can help a UI render the object and does not grant access.">
              Display hint
            </Help>
          </summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
            {schema}
          </pre>
        </details>
      ) : null}

      <div className="mt-3 min-w-0">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
          {`Ports (${object.attaches.length})`}
        </p>
        {object.attaches.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">No ports attached.</p>
        ) : (
          <ul className="mt-1.5 min-w-0 overflow-hidden rounded-md border border-line bg-paper">
            {object.attaches.map((port) => (
              <PortRow
                key={port.raw}
                port={port}
                canDetach={canDetach}
                busy={actionBusy === `detach:${port.raw}`}
                onDetach={(ref) => void detach(ref)}
              />
            ))}
          </ul>
        )}
      </div>

      {canAttach ? (
        <div className="mt-3 flex min-w-0 flex-wrap items-end gap-2">
          <FieldLabel
            className="text-xs text-ink-soft"
            label={<>Port type</>}
            help="Choose the kind of target this port points to, such as agent, tool, or file. The target field takes the matching ID or address."
          >
            <select
              value={portType}
              onChange={(e) => setPortType(e.target.value)}
              className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 text-xs sm:w-auto"
            >
              {ATTACH_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </FieldLabel>
          <FieldLabel
            className="min-w-0 flex-1 text-xs text-ink-soft"
            label={<>Target</>}
            help="The target this port points to, such as an agent ID, a notes path, or a URL. The pod checks the target when you attach it."
          >
            <input
              value={portTarget}
              onChange={(e) => setPortTarget(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && actionBusy === null) void attach();
              }}
              placeholder="e.g. agent-1, notes/welcome.md, https://example.org"
              spellCheck={false}
              className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
            />
          </FieldLabel>
          <Help text="Add this type:target reference as a port on the object. The pod stores it or returns its refusal.">
            <button
              type="button"
              onClick={() => void attach()}
              disabled={actionBusy !== null || !portTarget.trim()}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {actionBusy === "attach" ? "Attaching…" : "Attach port"}
            </button>
          </Help>
        </div>
      ) : null}

      {actionError ? (
        <div className="mt-2">
          <Refusal error={actionError} />
        </div>
      ) : null}
    </li>
  );
}

export function ObjectsList({
  objects,
  caps,
  onChanged,
}: {
  objects: PodObject[];
  caps: string[];
  onChanged: (notice: string) => void;
}) {
  const has = (name: string) => caps.includes(name);
  if (objects.length === 0) {
    return (
      <EmptyState
        title="No objects yet"
        detail={
          <p className="mt-1 text-ink-soft">
            {has(TOOLS.define)
              ? "Define one below to group the parts of this pod."
              : "Define one on the pod with the object_define action to see it here."}
          </p>
        }
      />
    );
  }
  return (
    <ul className="min-w-0 space-y-2">
      {objects.map((object) => (
        <ObjectChassis
          key={object.id}
          object={object}
          canAttach={has(TOOLS.attach)}
          canDetach={has(TOOLS.detach)}
          canDelete={has(TOOLS.remove)}
          onChanged={onChanged}
        />
      ))}
    </ul>
  );
}

function DefineFormPanel({ onDefined }: { onDefined: (notice: string) => void }) {
  const [id, setId] = useState("");
  const [kind, setKind] = useState("");
  const [title, setTitle] = useState("");
  const [attaches, setAttaches] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);

  const submit = async () => {
    const check = validateDefineForm({ id, kind, title, attaches });
    if (!check.ok) {
      setError({ message: check.error });
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await callTool(TOOLS.define, check.args);
      const definedId = check.args.id;
      setId("");
      setKind("");
      setTitle("");
      setAttaches("");
      onDefined(`Saved object ${definedId}.`);
    } catch (err) {
      setError(problemOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-base font-semibold">
        <Help text="Create a named object on the pod with a kind, title, and optional ports. The ID is permanent; ports can be added or removed later.">
          Define object
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Create a named container on the pod. The ID is permanent; ports can be
        added or removed later.
      </p>
      <div className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
        <FieldLabel
          className="min-w-0 text-xs text-ink-soft"
          htmlFor="object-id"
          label={<>Object ID</>}
          help="Permanent object ID. Use 2 to 48 lowercase letters, numbers, or dashes, starting with a letter."
        >
          <input
            id="object-id"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="dispatch-backbone"
            spellCheck={false}
            className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="min-w-0 text-xs text-ink-soft"
          htmlFor="object-kind"
          label={<>Kind</>}
          help="A short category for this object, such as service or team. Kind is shown as a badge and is stored by the pod."
        >
          <input
            id="object-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            placeholder="service"
            spellCheck={false}
            className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 text-xs text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="min-w-0 text-xs text-ink-soft"
          htmlFor="object-title"
          label={<>Title</>}
          help="The display name for this object. Use a short human-readable title."
        >
          <input
            id="object-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Dispatch backbone"
            className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 text-xs text-ink"
          />
        </FieldLabel>
      </div>
      <FieldLabel
        className="mt-2 block min-w-0 text-xs text-ink-soft"
        htmlFor="object-attaches"
        label={<>Ports (optional, one type:target per line)</>}
        help="Optional list of ports, one type:target reference per line, for example agent:agent-1. Each line must include a type and a target; duplicates are ignored."
      >
        <textarea
          id="object-attaches"
          value={attaches}
          onChange={(e) => setAttaches(e.target.value)}
          rows={3}
          placeholder={"agent:agent-1\ntool:work_assign"}
          spellCheck={false}
          className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1 font-mono text-xs text-ink"
        />
      </FieldLabel>
      <Help text="Send the new object definition to the pod. The pod checks the ID and ports and returns its answer or a typed refusal.">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy}
          className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {busy ? "Saving…" : "Define object"}
        </button>
      </Help>
      {error ? (
        <div className="mt-2">
          <Refusal error={error} />
        </div>
      ) : null}
    </section>
  );
}

/** Newest-wins tickets for the object-list loads: a slow earlier read must
 *  not overwrite a newer list, its problem, or clear its loading flag. */
export function loadTickets() {
  let latest = 0;
  return {
    start(): number {
      latest += 1;
      return latest;
    },
    live(ticket: number): boolean {
      return ticket === latest;
    },
  };
}

function ObjectsBody({ caps }: { caps: string[] }) {
  const has = useCallback((name: string) => caps.includes(name), [caps]);
  const [objects, setObjects] = useState<PodObject[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<{ message: string; status?: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);
  const tickets = useRef<ReturnType<typeof loadTickets> | null>(null);

  const load = useCallback(async () => {
    if (!has(TOOLS.list)) return;
    const gate = (tickets.current ??= loadTickets());
    const mine = gate.start();
    setLoading(true);
    setProblem(null);
    try {
      const raw = await exec(TOOLS.list, {});
      if (!gate.live(mine)) return;
      if (!hasListShape(raw)) {
        setProblem({ message: "The pod sent an object list this page could not read." });
        setObjects(null);
        return;
      }
      setObjects(normalizeObjects(raw));
    } catch (err) {
      if (!gate.live(mine)) return;
      setProblem(problemOf(err));
      setObjects(null);
    } finally {
      if (gate.live(mine)) setLoading(false);
    }
  }, [has]);

  useEffect(() => {
    void load();
  }, [load, attempt]);

  const changed = useCallback(
    (message: string) => {
      setNotice(message);
      setAttempt((n) => n + 1);
    },
    [],
  );

  return (
    <div>
      <div className="mt-4 flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-ink-soft">
            {objects
              ? `${objects.length} ${objects.length === 1 ? "object" : "objects"} on this pod.`
              : "The list comes from this pod."}
          </p>
        </div>
        {has(TOOLS.list) ? (
          <Help text="Read the object list again from the pod. It changes nothing.">
            <button
              type="button"
              data-testid="objects-refresh"
              onClick={() => setAttempt((n) => n + 1)}
              disabled={loading}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {loading ? "Refreshing…" : "Refresh list"}
            </button>
          </Help>
        ) : null}
      </div>

      {notice ? (
        <p
          role="status"
          aria-live="polite"
          className="mt-2 break-words rounded-md border border-moss/40 bg-moss/10 px-3 py-1.5 text-xs text-moss"
        >
          {notice}
        </p>
      ) : null}

      <Section
        title="Objects"
        hint="Each object is a chassis row. Its ports are the typed references attached to it."
        help="Each card is one object definition on the pod. Ports are typed references to an agent, tool, file, service, connector, relay, node, other object, link, or note."
      >
        {!has(TOOLS.list) ? (
          <p className="text-sm text-ink-soft">
            This pod does not offer an object list.
          </p>
        ) : loading && objects === null ? (
          <PanelSkeleton rows={3} />
        ) : problem ? (
          <Refusal error={problem} onRetry={() => setAttempt((n) => n + 1)} />
        ) : objects ? (
          <ObjectsList
            objects={objects}
            caps={caps}
            onChanged={changed}
          />
        ) : null}
      </Section>

      {has(TOOLS.define) ? <DefineFormPanel onDefined={changed} /> : null}

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <details className="text-[10px] text-ink-soft">
          <summary className="cursor-pointer">Where this data comes from</summary>
          <p className="mt-1 break-words font-mono">
            {TOOLS.list}, {TOOLS.get}, {TOOLS.define}, {TOOLS.attach}, {TOOLS.detach}, {TOOLS.remove}
          </p>
          <p className="mt-1">
            The pod stores the definitions and ports. This page only sends the
            actions an operator chooses, and shows the pod&apos;s answer.
          </p>
        </details>
      </section>
    </div>
  );
}

export default function ObjectsModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see objects." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing objects needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view or change objects. Sign in with an
            admin account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          {error.kind === "network" ? (
            <NotConnected why="The pod is not reachable, so objects cannot be shown." />
          ) : (
            <Refusal error={error} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      </div>
    );
  }

  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const caps = toolsByPrefix(toolsQ.data, "object_")
    .filter((cap) => cap.allowed !== false)
    .map((cap) => cap.name);
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This account cannot use object actions on this pod. The pod may not offer them yet." />
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text="Objects group the parts of a pod. Each object has a kind, a title, and typed ports that point to other pod parts. The pod stores the definitions; this page reads and manages them with an operator seat.">Objects</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <ObjectsBody caps={caps} />
    </div>
  );
}
