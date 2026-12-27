import { useState } from "react";
import { exec } from "../../api";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Shared C1 controls for /habitats and /rls. Every call goes through the
 * shared action-result rule so typed refusals and empty answers look the same
 * on both pages. The panel only shows tools the door lists for this seat.
 */

export type HabitatAction =
  | "createWorkspace"
  | "setWorkspace"
  | "addRole"
  | "getUserRoles"
  | "setPolicy"
  | "mintToken"
  | "revokeToken"
  | "verifyToken"
  | "check";

export const HABITAT_ACTIONS: ReadonlyArray<{
  action: HabitatAction;
  tool: string;
  label: string;
}> = [
  { action: "createWorkspace", tool: "vant_habitat_createWorkspace", label: "Create workspace" },
  { action: "setWorkspace", tool: "vant_habitat_setWorkspace", label: "Switch workspace" },
  { action: "addRole", tool: "vant_habitat_addRole", label: "Add role" },
  { action: "getUserRoles", tool: "vant_habitat_getUserRoles", label: "Read user roles" },
  { action: "setPolicy", tool: "vant_habitat_setPolicy", label: "Set policy" },
  { action: "mintToken", tool: "vant_habitat_mintToken", label: "Mint token" },
  { action: "revokeToken", tool: "vant_habitat_revokeToken", label: "Revoke token" },
  { action: "verifyToken", tool: "vant_habitat_verifyToken", label: "Verify token" },
  { action: "check", tool: "vant_habitat_check", label: "Enforce check" },
];

export interface HabitatActionFields {
  workspaceId?: string;
  optionsText?: string;
  role?: string;
  userId?: string;
  resource?: string;
  policyText?: string;
  agentId?: string;
  ttlMs?: string;
  tokenOrHash?: string;
  token?: string;
  mode?: "read" | "write";
  userCtxText?: string;
}

export type HabitatActionBuild =
  | { ok: true; action: HabitatAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseObject(
  text: string | undefined,
  label: string,
  required: boolean,
): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  const raw = (text ?? "").trim();
  if (!raw) {
    return required ? { ok: false, error: `Enter ${label} as a JSON object.` } : { ok: true };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return { ok: false, error: `${label} must be a JSON object.` };
    return { ok: true, value };
  } catch {
    return { ok: false, error: `${label} is not valid JSON.` };
  }
}

/** Build the exact door args for one habitat action. */
export function buildHabitatAction(
  action: HabitatAction,
  fields: HabitatActionFields,
): HabitatActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  const workspaceId = clean(fields.workspaceId);
  const resource = clean(fields.resource);

  switch (action) {
    case "createWorkspace": {
      if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
      const options = parseObject(fields.optionsText, "Options", false);
      if (!options.ok) return options;
      return {
        ok: true,
        action,
        tool: "vant_habitat_createWorkspace",
        args: { workspaceId, ...(options.value ? { options: options.value } : {}) },
      };
    }
    case "setWorkspace":
      if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
      return { ok: true, action, tool: "vant_habitat_setWorkspace", args: { workspaceId } };
    case "addRole": {
      if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
      const role = clean(fields.role);
      const userId = clean(fields.userId);
      if (!role) return { ok: false, error: "Enter a role." };
      if (!userId) return { ok: false, error: "Enter a user or agent ID." };
      return {
        ok: true,
        action,
        tool: "vant_habitat_addRole",
        args: { workspaceId, role, userId },
      };
    }
    case "getUserRoles": {
      if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
      const userId = clean(fields.userId);
      if (!userId) return { ok: false, error: "Enter a user or agent ID." };
      return {
        ok: true,
        action,
        tool: "vant_habitat_getUserRoles",
        args: { workspaceId, userId },
      };
    }
    case "setPolicy": {
      if (!resource) return { ok: false, error: "Enter a resource." };
      const policy = parseObject(fields.policyText, "Policy", true);
      if (!policy.ok) return policy;
      return {
        ok: true,
        action,
        tool: "vant_habitat_setPolicy",
        args: { resource, policy: policy.value },
      };
    }
    case "mintToken": {
      const agentId = clean(fields.agentId);
      if (!agentId) return { ok: false, error: "Enter an agent ID." };
      const ttlText = clean(fields.ttlMs);
      let ttlMs: number | undefined;
      if (ttlText) {
        const value = Number(ttlText);
        if (!Number.isInteger(value) || value <= 0) {
          return { ok: false, error: "Token lifetime must be a positive whole number of milliseconds." };
        }
        ttlMs = value;
      }
      return {
        ok: true,
        action,
        tool: "vant_habitat_mintToken",
        args: { agentId, ...(ttlMs !== undefined ? { ttlMs } : {}) },
      };
    }
    case "revokeToken": {
      const tokenOrHash = clean(fields.tokenOrHash);
      if (!tokenOrHash) return { ok: false, error: "Enter a token or token hash." };
      return {
        ok: true,
        action,
        tool: "vant_habitat_revokeToken",
        args: { tokenOrHash },
      };
    }
    case "verifyToken": {
      const token = clean(fields.token);
      if (!token) return { ok: false, error: "Enter a token to verify." };
      return { ok: true, action, tool: "vant_habitat_verifyToken", args: { token } };
    }
    case "check": {
      if (!resource) return { ok: false, error: "Enter a resource." };
      const mode = fields.mode ?? "read";
      if (mode !== "read" && mode !== "write") {
        return { ok: false, error: "Mode must be read or write." };
      }
      const userCtx = parseObject(fields.userCtxText, "User context", false);
      if (!userCtx.ok) return userCtx;
      return {
        ok: true,
        action,
        tool: "vant_habitat_check",
        args: {
          resource,
          mode,
          ...(userCtx.value ? { userCtx: userCtx.value } : {}),
        },
      };
    }
  }
}

const EMPTY_TEXT: Record<HabitatAction, string> = {
  createWorkspace: "Workspace created. The pod returned no details.",
  setWorkspace: "Workspace switched. The pod returned no details.",
  addRole: "Role added. The pod returned no details.",
  getUserRoles: "The pod returned no roles.",
  setPolicy: "Policy saved. The pod returned no details.",
  mintToken: "Token minted. The pod returned no token details.",
  revokeToken: "Token revoked. The pod returned no details.",
  verifyToken: "The pod returned no verification details.",
  check: "The pod returned no check details.",
};

const MUTATING: ReadonlySet<HabitatAction> = new Set([
  "createWorkspace",
  "setWorkspace",
  "addRole",
  "setPolicy",
  "mintToken",
  "revokeToken",
]);

/** The habitat actions the pod lists as allowed for this seat. */
export function availableHabitatActions(
  caps: ReadonlyArray<{ name: string; allowed?: boolean }>,
): Array<(typeof HABITAT_ACTIONS)[number]> {
  return HABITAT_ACTIONS.filter((item) =>
    caps.some((cap) => cap.name === item.tool && cap.allowed !== false),
  );
}

/** True when this seat can run a habitat action that changes state. */
export function canMutateHabitat(caps: ReadonlyArray<{ name: string; allowed?: boolean }>): boolean {
  return availableHabitatActions(caps).some((item) => MUTATING.has(item.action));
}

/** Build, call, and classify one habitat action. */
export async function runHabitatAction(
  action: HabitatAction,
  fields: HabitatActionFields,
): Promise<ActionResult> {
  const built = buildHabitatAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    const view = actionResult(raw, { emptyText: EMPTY_TEXT[action] });
    if (action === "setWorkspace" && isRecord(raw) && raw.switched === false) {
      return { text: `refused — the pod did not switch workspace.\n\n${view.text}`, bad: true };
    }
    if (action === "revokeToken" && isRecord(raw) && raw.revoked === false) {
      return { text: `refused — the pod did not revoke the token.\n\n${view.text}`, bad: true };
    }
    return view;
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const fieldLabel = "mt-3 block text-xs font-medium text-ink-soft";
const fieldInput =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function HabitatActionPanel({
  caps,
  defaultAction,
  onChanged,
}: {
  caps: Array<{ name: string; allowed?: boolean }>;
  defaultAction?: HabitatAction;
  onChanged?: () => void;
}) {
  const available = availableHabitatActions(caps);
  const hasMutating = available.some((item) => MUTATING.has(item.action));
  const restricted = available.length < HABITAT_ACTIONS.length;
  const [action, setAction] = useState<HabitatAction>(
    defaultAction && available.some((item) => item.action === defaultAction)
      ? defaultAction
      : available[0]?.action ?? "createWorkspace",
  );
  const [fields, setFields] = useState<HabitatActionFields>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0) return null;

  const active = available.find((item) => item.action === action) ?? available[0];
  const activeAction = active.action;
  const setField = (key: keyof HabitatActionFields, value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }));
    setConfirm(false);
  };

  const run = async () => {
    const built = buildHabitatAction(activeAction, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (MUTATING.has(activeAction) && !confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const result = await runHabitatAction(activeAction, fields);
      setOut({ text: result.text, bad: result.bad });
      if (!result.bad && MUTATING.has(activeAction)) onChanged?.();
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="habitat-actions"
    >
      <h2 className="text-base font-semibold">
        <Help text={hasMutating
          ? "Run one habitat action against the pod: workspaces, roles, policies, or tokens. The pod checks the call and returns its answer here. Actions that change state ask for a second confirmation."
          : "Run one habitat read action against the pod: user roles, token verification, or an access check. The pod checks the call and returns its answer here."}>
          Habitat actions
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        {hasMutating
          ? "Change workspaces, roles, policies, and tokens. The pod checks every call and returns its answer here. CLI commands remain available on the pod host."
          : "Read user roles, verify a habitat token, or test an access rule. The pod checks every call and returns its answer here. Workspace, role, policy, and token changes use the pod host CLI."}
      </p>
      {restricted ? (
        <p
          className="mt-2 rounded border border-line bg-paper p-2 text-xs text-ink-soft"
          data-testid="habitat-actions-restricted"
        >
          Some habitat actions are not allowed for this seat and are hidden. Use the pod
          host CLI for workspace, role, policy, or token changes.
        </p>
      ) : null}
      <FieldLabel
        className={fieldLabel}
        label={<>Action</>}
        help="Choose which habitat action to run. The fields below change to match the action. Only actions the pod lists for this seat appear here."
      >
        <select
          value={activeAction}
          onChange={(event) => {
            setAction(event.target.value as HabitatAction);
            setConfirm(false);
            setOut(null);
          }}
          className={fieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>
              {item.label}
            </option>
          ))}
        </select>
      </FieldLabel>

      {activeAction === "createWorkspace" || activeAction === "setWorkspace" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Workspace ID</>}
          help="The workspace to create or switch to. Use a short lowercase ID; the pod refuses an invalid or duplicate ID."
        >
          <input
            value={fields.workspaceId ?? ""}
            onChange={(event) => setField("workspaceId", event.target.value)}
            placeholder="default"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "createWorkspace" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Options (optional JSON object)</>}
          help="Optional JSON object with extra workspace settings, such as a display name. Leave it blank to use the pod defaults."
        >
          <textarea
            value={fields.optionsText ?? ""}
            onChange={(event) => setField("optionsText", event.target.value)}
            rows={3}
            placeholder='{"name":"Team workspace"}'
            className={`${fieldInput} font-mono text-xs`}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "addRole" || activeAction === "getUserRoles" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Workspace ID</>}
          help="The workspace whose roles you want to change or read. The ID must match an existing workspace on this pod."
        >
          <input
            value={fields.workspaceId ?? ""}
            onChange={(event) => setField("workspaceId", event.target.value)}
            placeholder="default"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "addRole" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Role</>}
          help="The role to give this user or agent, for example editor or viewer. The pod decides whether the role name is valid."
        >
          <input
            value={fields.role ?? ""}
            onChange={(event) => setField("role", event.target.value)}
            placeholder="editor"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "addRole" || activeAction === "getUserRoles" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>User or agent ID</>}
          help="The user or agent identity to add a role to or read roles for."
        >
          <input
            value={fields.userId ?? ""}
            onChange={(event) => setField("userId", event.target.value)}
            placeholder="agent-1"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "setPolicy" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Resource</>}
          help="The resource whose access rule you want to set, for example _brain:identity."
        >
          <input
            value={fields.resource ?? ""}
            onChange={(event) => setField("resource", event.target.value)}
            placeholder="_brain:identity"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "setPolicy" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Policy (JSON object)</>}
          help="A JSON object with the read and write rules, such as readableBy and writableBy. The pod replaces the rule for this resource with the JSON you send."
        >
          <textarea
            value={fields.policyText ?? ""}
            onChange={(event) => setField("policyText", event.target.value)}
            rows={4}
            placeholder='{"readableBy":["role:viewer"],"writableBy":["role:admin"]}'
            className={`${fieldInput} font-mono text-xs`}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "mintToken" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Agent ID</>}
            help="The agent identity that will hold this habitat token."
          >
            <input
              value={fields.agentId ?? ""}
              onChange={(event) => setField("agentId", event.target.value)}
              placeholder="agent-1"
              className={fieldInput}
            />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Lifetime in ms (optional)</>}
            help="Optional token lifetime in milliseconds. Leave it blank to let the pod choose its default."
          >
            <input
              value={fields.ttlMs ?? ""}
              onChange={(event) => setField("ttlMs", event.target.value)}
              inputMode="numeric"
              placeholder="3600000"
              className={fieldInput}
            />
          </FieldLabel>
          <p className="mt-2 rounded border border-line bg-paper p-2 text-xs text-ink-soft">
            The pod shows the raw token once. Copy it now; the page does not save
            it. Never paste a token into logs or shared notes.
          </p>
        </>
      ) : null}

      {activeAction === "revokeToken" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Token or token hash</>}
          help="Paste the raw habitat token or its hash prefix. The pod revokes the matching token; this field is masked and is not saved."
        >
          <input
            type="password"
            autoComplete="off"
            value={fields.tokenOrHash ?? ""}
            onChange={(event) => setField("tokenOrHash", event.target.value)}
            placeholder="token or hash prefix"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "verifyToken" ? (
        <FieldLabel
          className={fieldLabel}
          label={<>Token</>}
          help="Paste a habitat token to ask the pod whether it is valid and what identity it resolves to. The field is masked and the token is not saved."
        >
          <input
            type="password"
            autoComplete="off"
            value={fields.token ?? ""}
            onChange={(event) => setField("token", event.target.value)}
            placeholder="token to verify"
            className={fieldInput}
          />
        </FieldLabel>
      ) : null}

      {activeAction === "check" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Resource</>}
            help="The resource to test against the access rules, for example _brain:identity."
          >
            <input
              value={fields.resource ?? ""}
              onChange={(event) => setField("resource", event.target.value)}
              placeholder="_brain:identity"
              className={fieldInput}
            />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Mode</>}
            help="Choose read or write. The pod checks the matching access rule for this resource."
          >
            <select
              value={fields.mode ?? "read"}
              onChange={(event) => setField("mode", event.target.value)}
              className={fieldInput}
            >
              <option value="read">Read</option>
              <option value="write">Write</option>
            </select>
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>User context (optional JSON object)</>}
            help="Optional JSON object with the user identity, roles, and workspace to test, such as userId, roles, and workspace. Leave it blank to test with no user context."
          >
            <textarea
              value={fields.userCtxText ?? ""}
              onChange={(event) => setField("userCtxText", event.target.value)}
              rows={3}
              placeholder='{"userId":"agent-1","roles":["viewer"],"workspace":"default"}'
              className={`${fieldInput} font-mono text-xs`}
            />
          </FieldLabel>
        </>
      ) : null}

      {MUTATING.has(activeAction) ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          This changes habitat state. Review it, then confirm. A second click sends the action; the pod still checks it.
        </p>
      ) : null}
      <Help text="Read actions run at once. Actions that change state ask you to review first, then confirm the same button before the pod is called.">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy
            ? "Running…"
            : MUTATING.has(activeAction) && !confirm
              ? "Review action"
              : MUTATING.has(activeAction)
                ? "Confirm action"
                : "Run habitat action"}
        </button>
      </Help>

      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
            out.bad ? "border-err/40 text-err" : "border-line"
          }`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}
