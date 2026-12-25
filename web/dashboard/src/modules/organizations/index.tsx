import { useCallback, useEffect, useRef, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal, isPermissionError } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: organizations (orgs -> departments -> teams -> roles -> assignments).
 * Every record comes from the pod door's real teams_* tools. No sample
 * hierarchy is ever drawn; refusals and typed tool errors are shown as
 * received, and writes only report success after the door confirms them.
 */

export interface OrgRecord {
  id: string;
  name: string;
  plan?: string;
  desc?: string;
  created?: number;
}

export interface DeptRecord {
  id: string;
  name: string;
  org?: string;
  desc?: string;
  created?: number;
}

export interface TeamRecord {
  id: string;
  name: string;
  dept?: string;
  desc?: string;
  created?: number;
}

export interface RoleRecord {
  id: string;
  name: string;
  team?: string;
  org?: string;
  chain?: string[];
  permissions?: string[];
  created?: number;
}

export interface AssignmentRecord {
  agentId: string;
  org?: string;
  dept?: string;
  team?: string;
  role?: string;
  brain?: string;
  reportsTo?: string;
  assigned?: number;
}

export interface DeptGroup {
  dept: DeptRecord;
  teams: TeamRecord[];
}

export interface OrgGroup {
  org: OrgRecord;
  depts: DeptGroup[];
}

export interface Hierarchy {
  groups: OrgGroup[];
  orphanDepts: DeptGroup[];
  orphanTeams: TeamRecord[];
}

export interface HierarchyFilter {
  query?: string;
  orgId?: string;
  deptId?: string;
}

/* ------------------------------------------------------------- pure helpers */

/** Split a comma-separated permission list into trimmed, non-empty, unique strings. */
export function splitPermissions(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function organizationCreateArgs(input: {
  name: string;
  plan?: string;
  desc?: string;
}): Record<string, unknown> {
  const args: Record<string, unknown> = { name: input.name.trim() };
  const plan = (input.plan ?? "").trim();
  const desc = (input.desc ?? "").trim();
  if (plan) args.plan = plan;
  if (desc) args.desc = desc;
  return args;
}

export function deptCreateArgs(input: {
  name: string;
  org?: string;
  desc?: string;
}): Record<string, unknown> {
  const args: Record<string, unknown> = { name: input.name.trim() };
  const org = (input.org ?? "").trim();
  const desc = (input.desc ?? "").trim();
  if (org) args.org = org;
  if (desc) args.desc = desc;
  return args;
}

export function teamCreateArgs(input: {
  name: string;
  dept?: string;
  desc?: string;
}): Record<string, unknown> {
  const args: Record<string, unknown> = { name: input.name.trim() };
  const dept = (input.dept ?? "").trim();
  const desc = (input.desc ?? "").trim();
  if (dept) args.dept = dept;
  if (desc) args.desc = desc;
  return args;
}

export function roleCreateArgs(input: {
  name: string;
  org?: string;
  team?: string;
  permissions?: string | string[];
}): Record<string, unknown> {
  const args: Record<string, unknown> = { name: input.name.trim() };
  const org = (input.org ?? "").trim();
  const team = (input.team ?? "").trim();
  const perms = Array.isArray(input.permissions)
    ? splitPermissions(input.permissions.join(","))
    : splitPermissions(input.permissions ?? "");
  if (org) args.org = org;
  if (team) args.team = team;
  if (perms.length > 0) args.permissions = perms;
  return args;
}

export function assignArgs(input: {
  agentId: string;
  org?: string;
  dept?: string;
  team?: string;
  role?: string;
  reportsTo?: string;
}): Record<string, unknown> {
  const args: Record<string, unknown> = { agentId: input.agentId.trim() };
  for (const key of ["org", "dept", "team", "role", "reportsTo"] as const) {
    const value = (input[key] ?? "").trim();
    if (value) args[key] = value;
  }
  return args;
}

/**
 * Arguments for changing an existing assignment. Every optional field is sent,
 * including empty strings, so clearing a field removes it from the assignment.
 */
export function editAssignArgs(input: {
  agentId: string;
  org?: string;
  dept?: string;
  team?: string;
  role?: string;
  reportsTo?: string;
}): Record<string, unknown> {
  const args: Record<string, unknown> = { agentId: input.agentId.trim() };
  for (const key of ["org", "dept", "team", "role", "reportsTo"] as const) {
    args[key] = (input[key] ?? "").trim();
  }
  return args;
}

/** Show a record's name when it is known, or its raw id when it is not. */
export function recordName(
  id: string | null | undefined,
  records: Array<{ id: string; name: string }>,
): string | null {
  const clean = (id ?? "").trim();
  if (!clean) return null;
  return records.find((r) => r.id === clean)?.name ?? clean;
}

/** Build the exact teams_getOrg args; the id is required. */
export function getOrgArgs(idInput: string):
  | { ok: true; args: { id: string } }
  | { ok: false; error: string } {
  const id = idInput.trim();
  if (!id) return { ok: false, error: "Choose an organization to load." };
  return { ok: true, args: { id } };
}

/** Load one organization through the door and show the shared result. */
export function OrgDetailPanel({
  orgs,
  enabled,
}: {
  orgs: OrgRecord[];
  enabled: boolean;
}) {
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  const selectedId = selected || orgs[0]?.id || "";

  const load = async () => {
    const built = getOrgArgs(selectedId);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const raw = await exec("teams_getOrg", built.args);
      if (raw === undefined || raw === null) {
        setOut({ text: "not found — The pod has no organization with that ID.", bad: true });
        return;
      }
      setOut(actionResult(raw, { emptyText: "The pod returned no organization details." }));
    } catch (err) {
      setOut({ text: actionErrorText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="org-detail"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Reads one organization record with teams_getOrg. This is a read-only lookup; nothing changes on the pod.">Organization detail</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Load one organization by ID from the pod. This is a read-only lookup.
      </p>
      {!enabled ? (
        <p className="mt-2 text-sm text-ink-soft">
          This account cannot load organization details on this pod.
        </p>
      ) : (
        <>
          <FieldLabel
            className={labelClass}
            label={<>Organization</>}
            help="Choose which organization record to load. The list comes from teams_listOrgs."
          >
            <select
              value={selectedId}
              onChange={(event) => {
                setSelected(event.target.value);
                setOut(null);
              }}
              disabled={orgs.length === 0}
              className={inputClass}
            >
              {orgs.length === 0 ? <option value="">No organizations yet</option> : null}
              {orgs.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name} ({org.id})
                </option>
              ))}
            </select>
          </FieldLabel>
          {orgs.length === 0 ? (
            <p className="mt-2 text-xs text-ink-soft">
              Create an organization first, then load its detail here.
            </p>
          ) : null}
          <Help text="Calls teams_getOrg for the chosen organization and shows the pod's answer below.">
            <button
              type="button"
              onClick={() => void load()}
              disabled={busy || !selectedId}
              className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? "Loading…" : "Load organization"}
            </button>
          </Help>
          {out ? (
            <pre
              role={out.bad ? "alert" : "status"}
              aria-live="polite"
              className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${out.bad ? "border-err/40 text-err" : "border-line"}`}
            >
              {out.text}
            </pre>
          ) : null}
        </>
      )}
    </section>
  );
}

function unwrapEnvelope(result: unknown): unknown {
  if (result && typeof result === "object" && "result" in result) {
    return (result as { result?: unknown }).result;
  }
  return result;
}

/** The id of a newly created record, when the door returns one. */
export function createdIdOf(result: unknown): string | null {
  const obj = unwrapEnvelope(result);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const id = (obj as { id?: unknown }).id;
  return typeof id === "string" && id ? id : null;
}

/** A tool can answer with { error, code } instead of rejecting; surface it. */
export function toolRefusalText(result: unknown): string | null {
  const obj = unwrapEnvelope(result);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const row = obj as { error?: unknown; code?: unknown };
  if (typeof row.error === "string" && row.error) {
    return row.code ? `${String(row.code)}: ${row.error}` : row.error;
  }
  return null;
}

export function permissionResultText(result: unknown): { allowed: boolean | null; text: string } {
  const refusal = toolRefusalText(result);
  if (refusal) return { allowed: null, text: `Not checked: ${refusal}` };
  const obj = unwrapEnvelope(result);
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    const r = obj as {
      hasPermission?: unknown;
      allowed?: unknown;
      agentId?: unknown;
      permission?: unknown;
      reason?: unknown;
    };
    const verdict =
      typeof r.hasPermission === "boolean"
        ? r.hasPermission
        : typeof r.allowed === "boolean"
          ? r.allowed
          : null;
    const agent = typeof r.agentId === "string" && r.agentId ? r.agentId : "this agent";
    const permission =
      typeof r.permission === "string" && r.permission ? r.permission : "that permission";
    if (verdict === true) {
      return { allowed: true, text: `Allowed: ${agent} has ${permission}.` };
    }
    if (verdict === false) {
      const reason = typeof r.reason === "string" && r.reason ? ` (${r.reason})` : "";
      return { allowed: false, text: `Not allowed: ${agent} lacks ${permission}${reason}.` };
    }
  }
  return { allowed: null, text: "The pod did not return a permission result." };
}

/** Build the org -> dept -> team tree, keeping records with missing parents visible. */
export function buildHierarchy(
  orgs: OrgRecord[],
  depts: DeptRecord[],
  teams: TeamRecord[],
): Hierarchy {
  const deptIds = new Set(depts.map((d) => d.id));
  const teamsByDept = new Map<string, TeamRecord[]>();
  const orphanTeams: TeamRecord[] = [];
  for (const team of teams) {
    if (team.dept && deptIds.has(team.dept)) {
      const list = teamsByDept.get(team.dept) ?? [];
      list.push(team);
      teamsByDept.set(team.dept, list);
    } else {
      orphanTeams.push(team);
    }
  }

  const orgIds = new Set(orgs.map((o) => o.id));
  const deptsByOrg = new Map<string, DeptGroup[]>();
  const orphanDepts: DeptGroup[] = [];
  for (const dept of depts) {
    const group: DeptGroup = { dept, teams: teamsByDept.get(dept.id) ?? [] };
    if (dept.org && orgIds.has(dept.org)) {
      const list = deptsByOrg.get(dept.org) ?? [];
      list.push(group);
      deptsByOrg.set(dept.org, list);
    } else {
      orphanDepts.push(group);
    }
  }

  return {
    groups: orgs.map((org) => ({ org, depts: deptsByOrg.get(org.id) ?? [] })),
    orphanDepts,
    orphanTeams,
  };
}

export function filterHierarchy(hierarchy: Hierarchy, filter: HierarchyFilter = {}): Hierarchy {
  const query = (filter.query ?? "").trim().toLowerCase();
  const orgId = filter.orgId ?? "";
  const deptId = filter.deptId ?? "";
  const matches = (...values: Array<string | undefined>): boolean =>
    !query || values.some((v) => (v ?? "").toLowerCase().includes(query));

  const selectDept = (group: DeptGroup, parentMatched: boolean): DeptGroup | null => {
    if (deptId && group.dept.id !== deptId) return null;
    const deptMatches = parentMatched || matches(group.dept.name, group.dept.id, group.dept.desc);
    const teams = deptMatches
      ? group.teams
      : group.teams.filter((t) => matches(t.name, t.id, t.desc));
    if (query && !deptMatches && teams.length === 0) return null;
    return { dept: group.dept, teams };
  };

  const groups: OrgGroup[] = [];
  for (const group of hierarchy.groups) {
    if (orgId && group.org.id !== orgId) continue;
    const orgMatches = !!query && matches(group.org.name, group.org.id, group.org.desc);
    const depts = group.depts
      .map((d) => selectDept(d, orgMatches))
      .filter((d): d is DeptGroup => d !== null);
    if ((query || deptId) && !orgMatches && depts.length === 0) continue;
    groups.push({ org: group.org, depts });
  }

  const orphanDepts = orgId
    ? []
    : hierarchy.orphanDepts
        .map((d) => selectDept(d, false))
        .filter((d): d is DeptGroup => d !== null);

  const orphanTeams =
    orgId || deptId
      ? []
      : hierarchy.orphanTeams.filter((t) => matches(t.name, t.id, t.desc));

  return { groups, orphanDepts, orphanTeams };
}

/* ------------------------------------------------------------- presentational */

export function HierarchyCards({ hierarchy }: { hierarchy: Hierarchy }) {
  const empty =
    hierarchy.groups.length === 0 &&
    hierarchy.orphanDepts.length === 0 &&
    hierarchy.orphanTeams.length === 0;

  if (empty) {
    return (
      <EmptyState
        title="No matching organization structure"
        detail={
          <p className="mt-1 text-ink-soft">
            Nothing matches this search or filter. Clear it, or create an
            organization below.
          </p>
        }
      />
    );
  }

  return (
    <div className="space-y-3">
      {hierarchy.groups.map((group) => (
        <section
          key={group.org.id}
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="org-card"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">
              <Help text="An organization record from teams_listOrgs. The plan badge is the value the pod stored for this organization.">{group.org.name}</Help>
            </h3>
            {group.org.plan ? (
              <span className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wide text-ink-soft">
                {group.org.plan}
              </span>
            ) : null}
            <span className="ml-auto font-mono text-[10px] text-ink-soft">· {group.org.id}</span>
          </div>
          {group.org.desc ? <p className="mt-1 text-xs text-ink-soft">{group.org.desc}</p> : null}
          {group.depts.length === 0 ? (
            <p className="mt-3 text-xs text-ink-soft">No departments yet.</p>
          ) : (
            <div className="mt-3 space-y-3">
              {group.depts.map((deptGroup) => (
                <div
                  key={deptGroup.dept.id}
                  className="rounded-md border border-line bg-paper p-3"
                  data-testid="dept-card"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-medium">
                      <Help text="A department that belongs to this organization. Its teams appear below it.">{deptGroup.dept.name}</Help>
                    </h4>
                    <span className="font-mono text-[10px] text-ink-soft">· {deptGroup.dept.id}</span>
                  </div>
                  {deptGroup.dept.desc ? (
                    <p className="mt-1 text-xs text-ink-soft">{deptGroup.dept.desc}</p>
                  ) : null}
                  {deptGroup.teams.length === 0 ? (
                    <p className="mt-2 text-xs text-ink-soft">No teams yet.</p>
                  ) : (
                    <ul className="mt-2 space-y-1.5">
                      {deptGroup.teams.map((team) => (
                        <li
                          key={team.id}
                          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded border border-line bg-surface px-2 py-1.5 text-xs"
                        >
                          <span className="font-medium">{team.name}</span>
                          <span className="font-mono text-[10px] text-ink-soft">· {team.id}</span>
                          {team.desc ? (
                            <span className="text-ink-soft">{team.desc}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}

      {hierarchy.orphanDepts.length > 0 || hierarchy.orphanTeams.length > 0 ? (
        <section className="rounded-lg border border-line bg-surface p-4" data-testid="unlinked-records">
          <h3 className="text-sm font-semibold">
            <Help text="Departments or teams whose parent id did not appear in the list. They stay visible here so no record is hidden.">Items without a visible parent</Help>
          </h3>
          <p className="mt-1 text-xs text-ink-soft">
            These items belong to a parent that did not come back with the list.
            They stay here so nothing is hidden.
          </p>
          {hierarchy.orphanDepts.length > 0 ? (
            <div className="mt-3 space-y-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                Departments with no matching organization
              </p>
              {hierarchy.orphanDepts.map((group) => (
                <div key={group.dept.id} className="rounded-md border border-line bg-paper p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{group.dept.name}</span>
                    <span className="font-mono text-[10px] text-ink-soft">· {group.dept.id}</span>
                    {group.dept.org ? (
                      <span className="font-mono text-[10px] text-accent">
                        org {group.dept.org}
                      </span>
                    ) : null}
                  </div>
                  {group.teams.length > 0 ? (
                    <ul className="mt-2 space-y-1">
                      {group.teams.map((team) => (
                        <li key={team.id} className="text-xs">
                          <span className="font-medium">{team.name}</span>{" · "}
                          <span className="font-mono text-[10px] text-ink-soft">{team.id}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {hierarchy.orphanTeams.length > 0 ? (
            <div className="mt-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                Teams with no matching department
              </p>
              <ul className="mt-1.5 space-y-1">
                {hierarchy.orphanTeams.map((team) => (
                  <li key={team.id} className="rounded border border-line bg-paper px-2 py-1.5 text-xs">
                    <span className="font-medium">{team.name}</span>{" · "}
                    <span className="font-mono text-[10px] text-ink-soft">{team.id}</span>
                    {team.dept ? (
                      <span className="ml-2 font-mono text-[10px] text-accent">dept {team.dept}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------- lists */

export function RolesSection({
  roles,
  teams,
  failure,
  canList,
  loading = false,
}: {
  roles: RoleRecord[];
  teams: TeamRecord[];
  failure: string | null;
  canList: boolean;
  loading?: boolean;
}) {
  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="org-roles">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Roles recorded on this pod from teams_listRoles, with their team and permissions. A role with no permissions grants none.">Roles</Help>
        </h2>
        {!loading && canList && !failure ? (
          <span className="text-[10px] text-ink-soft">
            {roles.length} {roles.length === 1 ? "role" : "roles"}
          </span>
        ) : null}
      </div>
      {!canList ? (
        <p className="mt-2 text-xs text-ink-soft">
          This account cannot list roles here. Ask an admin for access to{" "}
          <span className="font-mono">teams_listRoles</span>.
        </p>
      ) : loading ? (
        <p className="mt-2 text-xs text-ink-soft">Loading roles…</p>
      ) : failure ? (
        <p role="alert" className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          Could not load roles: {failure}
        </p>
      ) : roles.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">No roles yet.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {roles.map((role) => {
            const teamName = recordName(role.team, teams);
            const perms = Array.isArray(role.permissions) ? role.permissions : [];
            return (
              <li
                key={role.id}
                className="rounded-md border border-line bg-paper px-3 py-2"
                data-testid="role-row"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{role.name}</span>
                  <span className="font-mono text-[10px] text-ink-soft">· {role.id}</span>
                  {teamName ? (
                    <span className="text-[11px] text-ink-soft">
                      Team: {teamName}
                      {role.team && role.team !== teamName ? (
                        <>
                          {" · "}
                          <span className="font-mono text-[10px]">{role.team}</span>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {perms.length > 0 ? (
                    perms.map((p) => (
                      <span
                        key={p}
                        className="rounded-full border border-line px-2 py-0.5 font-mono text-[10px] text-ink-soft"
                      >
                        {p}
                      </span>
                    ))
                  ) : (
                    <span className="text-[11px] text-ink-soft">No permissions.</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AssignmentsSection({
  assignments,
  orgs,
  depts,
  teams,
  roles,
  failure,
  canList,
  canEdit,
  onEdit,
  loading = false,
}: {
  assignments: AssignmentRecord[];
  orgs: OrgRecord[];
  depts: DeptRecord[];
  teams: TeamRecord[];
  roles: RoleRecord[];
  failure: string | null;
  canList: boolean;
  canEdit: boolean;
  onEdit?: (assignment: AssignmentRecord) => void;
  loading?: boolean;
}) {
  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="org-assignments"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Saved assignments from teams_listAssignments. Each row maps one agent to its organization, department, team, role, and manager.">Assignments</Help>
        </h2>
        {!loading && canList && !failure ? (
          <span className="text-[10px] text-ink-soft">
            {assignments.length} {assignments.length === 1 ? "assignment" : "assignments"}
          </span>
        ) : null}
      </div>
      {!canList ? (
        <p className="mt-2 text-xs text-ink-soft">
          This account cannot list assignments here. Ask an admin for access to{" "}
          <span className="font-mono">teams_listAssignments</span>.
        </p>
      ) : loading ? (
        <p className="mt-2 text-xs text-ink-soft">Loading assignments…</p>
      ) : failure ? (
        <p role="alert" className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          Could not load assignments: {failure}
        </p>
      ) : assignments.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">
          No saved assignments yet. Use the Assignment tab below to add one.
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {assignments.map((a) => {
            const parts: Array<{ label: string; name: string; id?: string }> = [];
            const orgName = recordName(a.org, orgs);
            if (orgName) parts.push({ label: "Organization", name: orgName, id: a.org });
            const deptName = recordName(a.dept, depts);
            if (deptName) parts.push({ label: "Department", name: deptName, id: a.dept });
            const teamName = recordName(a.team, teams);
            if (teamName) parts.push({ label: "Team", name: teamName, id: a.team });
            const roleName = recordName(a.role, roles);
            if (roleName) parts.push({ label: "Role", name: roleName, id: a.role });
            if (a.reportsTo) parts.push({ label: "Reports to", name: a.reportsTo, id: a.reportsTo });
            return (
              <li
                key={a.agentId}
                className="rounded-md border border-line bg-paper px-3 py-2"
                data-testid="assignment-row"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-medium">{a.agentId}</span>
                  {a.brain ? (
                    <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                      brain: {a.brain}
                    </span>
                  ) : null}
                  {canEdit && onEdit ? (
                    <Help text="Loads this agent's assignment into the Assignment form below so you can change or clear its fields.">
                      <button
                        type="button"
                        onClick={() => onEdit(a)}
                        aria-label={`Edit assignment for ${a.agentId}`}
                        className="ml-auto rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                      >
                        Edit
                      </button>
                    </Help>
                  ) : null}
                </div>
                {parts.length === 0 ? (
                  <p className="mt-1.5 text-xs text-ink-soft">No scope set.</p>
                ) : (
                  <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
                    {parts.map((part) => (
                      <div key={part.label}>
                        <dt className="text-[10px] uppercase tracking-wide text-ink-soft">
                          {part.label}
                        </dt>
                        <dd>
                          {part.name}
                          {part.id && part.id !== part.name ? (
                            <>
                              {" · "}
                              <span className="font-mono text-[10px] text-ink-soft">
                                {part.id}
                              </span>
                            </>
                          ) : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ------------------------------------------------------------- door data */

type Failure = ApiError | { message: string; status?: number };

function asFailure(err: unknown): Failure {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return { message: err.message };
  return { message: "The pod did not answer." };
}

function isNetworkFailure(failure: Failure): boolean {
  return failure instanceof ApiError && failure.kind === "network";
}

function extractList<T>(raw: unknown, key: string): T[] {
  const obj = unwrapEnvelope(raw);
  if (Array.isArray(obj)) return obj as T[];
  if (obj && typeof obj === "object") {
    const value = (obj as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

const summaryCard =
  "rounded-lg border border-line bg-surface p-2.5 sm:p-3";

function SummaryCard({
  label,
  value,
  className = "",
}: {
  label: React.ReactNode;
  value: string;
  className?: string;
}) {
  return (
    <div className={`${summaryCard} ${className}`.trim()}>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums sm:text-xl">{value}</p>
    </div>
  );
}

const inputClass =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent";
const labelClass = "block text-[10px] font-semibold uppercase tracking-wider text-ink-soft";

/* ------------------------------------------------------------- module */

export default function Organizations() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Your pod's organizations, teams, roles and assignments.
        </p>
        <NotConnected why="You are not signed in yet. Sign in to see organizations, roles, and assignments." />
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
          <p className="mt-1 mb-4 text-sm text-ink-soft">
            Your pod's organizations, teams, roles and assignments.
          </p>
          <NotConnected why="The pod is unreachable, so organizations cannot be read." />
        </div>
      );
    }
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Your pod's organizations, teams, roles and assignments.
        </p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const allTools = toolsQ.data?.tools ?? [];
  const offered = allTools.filter(
    (t) =>
      typeof t.name === "string" &&
      t.name.startsWith("teams_") &&
      t.allowed !== false,
  );
  const caps = offered
    .filter((t) => operatorSeat || t.guestClass === "read")
    .map((t) => t.name);
  const locked = offered.filter((t) => !(operatorSeat || t.guestClass === "read"));
  if (caps.length === 0 && locked.length > 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Your pod's organizations, teams, roles and assignments.
        </p>
        <section
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="org-operator-gate"
        >
          <p className="font-medium">Organizations need an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Reading the organization structure and changing teams, roles, or
            assignments are admin actions. Sign in with an admin account and
            bind an operator seat in Settings to use them.
          </p>
        </section>
      </div>
    );
  }
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Your pod's organizations, teams, roles and assignments.
        </p>
        <NotConnected why="This account cannot use the teams actions on this pod, so there is nothing to show yet." />
      </div>
    );
  }

  return <OrganizationsBody caps={caps} />;
}

/** Newest-wins tickets for the hierarchy loads: a slow earlier read must
 *  not overwrite a newer tree, its failures, or clear its loading flag. */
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

function OrganizationsBody({ caps }: { caps: string[] }) {
  const tickets = useRef<ReturnType<typeof loadTickets> | null>(null);
  const [orgs, setOrgs] = useState<OrgRecord[]>([]);
  const [depts, setDepts] = useState<DeptRecord[]>([]);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [roles, setRoles] = useState<RoleRecord[]>([]);
  const [assignments, setAssignments] = useState<AssignmentRecord[]>([]);
  const canListOrgs = caps.includes("teams_listOrgs");
  const canListDepts = caps.includes("teams_listDepts");
  const canListTeams = caps.includes("teams_listTeams");
  const canListRoles = caps.includes("teams_listRoles");
  const canListAssignments = caps.includes("teams_listAssignments");
  const canEditAssignments = caps.includes("teams_assign");
  const missingListTools = [
    !canListOrgs ? "teams_listOrgs" : "",
    !canListDepts ? "teams_listDepts" : "",
    !canListTeams ? "teams_listTeams" : "",
  ].filter(Boolean);
  const missingListMessage = `This account cannot list the organization structure. The pod does not allow ${missingListTools.join(", ")} for this seat.`;

  const [rolesFailure, setRolesFailure] = useState<string | null>(null);
  const [assignmentsFailure, setAssignmentsFailure] = useState<string | null>(null);
  const [editing, setEditing] = useState<AssignmentRecord | null>(null);
  const [loading, setLoading] = useState(missingListTools.length === 0);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(
    missingListTools.length > 0 ? { message: missingListMessage } : null,
  );

  const [query, setQuery] = useState("");
  const [orgFilter, setOrgFilter] = useState("");
  const [deptFilter, setDeptFilter] = useState("");

  const loadHierarchy = useCallback(async () => {
    const gate = (tickets.current ??= loadTickets());
    const mine = gate.start();
    setLoading(true);
    setFailure(null);
    setRolesFailure(null);
    setAssignmentsFailure(null);
    try {
      const [orgsRaw, deptsRaw, teamsRaw, rolesRaw, assignmentsRaw] = await Promise.all([
        canListOrgs ? exec("teams_listOrgs", {}) : Promise.resolve({ orgs: [] }),
        canListDepts ? exec("teams_listDepts", {}) : Promise.resolve({ depts: [] }),
        canListTeams ? exec("teams_listTeams", {}) : Promise.resolve({ teams: [] }),
        canListRoles ? exec("teams_listRoles", {}) : Promise.resolve({ roles: [] }),
        canListAssignments
          ? exec("teams_listAssignments", {})
          : Promise.resolve({ assignments: [] }),
      ]);
      if (!gate.live(mine)) return;
      const missing = [
        !canListOrgs ? "teams_listOrgs" : "",
        !canListDepts ? "teams_listDepts" : "",
        !canListTeams ? "teams_listTeams" : "",
      ].filter(Boolean);
      const rolesRefusal = toolRefusalText(rolesRaw);
      if (rolesRefusal) {
        setRoles([]);
        setRolesFailure(rolesRefusal);
      } else {
        setRoles(extractList<RoleRecord>(rolesRaw, "roles"));
      }
      const assignmentsRefusal = toolRefusalText(assignmentsRaw);
      if (assignmentsRefusal) {
        setAssignments([]);
        setAssignmentsFailure(assignmentsRefusal);
      } else {
        setAssignments(extractList<AssignmentRecord>(assignmentsRaw, "assignments"));
      }
      if (missing.length > 0) {
        setOrgs([]);
        setDepts([]);
        setTeams([]);
        setLoaded(false);
        setFailure({
          message: `This account cannot list the organization structure. The pod does not allow ${missing.join(", ")} for this seat.`,
        });
        return;
      }
      const refusal =
        toolRefusalText(orgsRaw) ?? toolRefusalText(deptsRaw) ?? toolRefusalText(teamsRaw);
      if (refusal) {
        setOrgs([]);
        setDepts([]);
        setTeams([]);
        setLoaded(false);
        setFailure({ message: `The pod refused the list request: ${refusal}` });
        return;
      }
      setOrgs(extractList<OrgRecord>(orgsRaw, "orgs"));
      setDepts(extractList<DeptRecord>(deptsRaw, "depts"));
      setTeams(extractList<TeamRecord>(teamsRaw, "teams"));
      setLoaded(true);
    } catch (err) {
      if (!gate.live(mine)) return;
      setOrgs([]);
      setDepts([]);
      setTeams([]);
      setRoles([]);
      setAssignments([]);
      setLoaded(false);
      setFailure(asFailure(err));
    } finally {
      if (gate.live(mine)) setLoading(false);
    }
  }, [canListOrgs, canListDepts, canListTeams, canListRoles, canListAssignments]);

  useEffect(() => {
    void loadHierarchy();
  }, [loadHierarchy]);

  if (!loading && failure && isPermissionError(failure)) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Organizations, teams, roles, and assignments on your pod. Changes go
          straight to the pod, and any error shows its message here.
        </p>
        <div className="mt-4">
          <Refusal error={failure} />
        </div>
      </div>
    );
  }

  const fullHierarchy = buildHierarchy(orgs, depts, teams);
  const visible = filterHierarchy(fullHierarchy, {
    query,
    orgId: orgFilter,
    deptId: deptFilter,
  });
  const deptOptions =
    orgFilter !== ""
      ? depts.filter((d) => d.org === orgFilter)
      : depts;

  const countText = (n: number) => (loaded ? String(n) : "—");

  const beginEdit = (assignment: AssignmentRecord) => {
    setEditing(assignment);
    if (typeof document !== "undefined") {
      document
        .getElementById("org-actions")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">
          <Help text="Your pod's organizations, departments, teams, roles, and assignments. Reading and writes use the pod's teams_* tools and need an operator seat.">Organizations</Help>
        </h1>
          <p className="mt-1 text-sm text-ink-soft">
            Organizations, teams, roles, and assignments on your pod. Changes go
            straight to the pod, and any error shows its message here.
          </p>
        </div>
        <Help text="Reads organizations, departments, teams, roles, and assignments again from the pod.">
          <button
            type="button"
            onClick={() => void loadHierarchy()}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5 sm:gap-3">
        <SummaryCard label={<Help text="Organizations the pod returned.">Organizations</Help>} value={countText(orgs.length)} />
        <SummaryCard label={<Help text="Departments across all organizations.">Departments</Help>} value={countText(depts.length)} />
        <SummaryCard label={<Help text="Teams across all departments.">Teams</Help>} value={countText(teams.length)} />
        <SummaryCard
          label={<Help text="Roles the pod returned. A dash means this seat cannot list roles.">Roles</Help>}
          value={canListRoles && !rolesFailure ? countText(roles.length) : "—"}
        />
        <SummaryCard
          label={<Help text="Saved agent assignments. A dash means this seat cannot list assignments.">Assignments</Help>}
          value={canListAssignments && !assignmentsFailure ? countText(assignments.length) : "—"}
          className="col-span-2 sm:col-span-1"
        />
      </div>

      <section className="mt-6">
        <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2">
          <h2 className="text-sm font-semibold">
            <Help text="Organizations, departments, and teams built from the pod's list answers. Records with a missing parent stay visible under Items without a visible parent.">Organization structure</Help>
          </h2>
          {loaded ? (
            <span className="text-[10px] text-ink-soft">
              Showing {visible.groups.length} of {orgs.length}{" "}
              {orgs.length === 1 ? "organization" : "organizations"}
            </span>
          ) : null}
        </div>

        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <FieldLabel
            className={labelClass}
            label={<>Search</>}
            help="Narrows the visible structure by organization, department, or team name, id, or description. It does not change pod data."
          >
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Name or ID"
              spellCheck={false}
              className={inputClass}
            />
          </FieldLabel>
          <FieldLabel
            className={labelClass}
            label={<>Organization</>}
            help="Show only one organization's branch. Choosing an organization resets the department filter."
          >
            <select
              value={orgFilter}
              onChange={(e) => {
                setOrgFilter(e.target.value);
                setDeptFilter("");
              }}
              className={inputClass}
            >
              <option value="">All organizations</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </FieldLabel>
          <FieldLabel
            className={labelClass}
            label={<>Department</>}
            help="Show only departments under the chosen organization, or all departments when no organization is chosen."
          >
            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className={inputClass}
            >
              <option value="">All departments</option>
              {deptOptions.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </FieldLabel>
        </div>
        {query || orgFilter || deptFilter ? (
          <Help text="Clears the search text and both filters so the full structure shows again.">
            <button
              type="button"
              data-testid="org-clear-filters"
              onClick={() => {
                setQuery("");
                setOrgFilter("");
                setDeptFilter("");
              }}
              className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Clear filters
            </button>
          </Help>
        ) : null}

        <div className="mt-3">
          {loading ? (
            <PanelSkeleton rows={4} />
          ) : failure ? (
            isNetworkFailure(failure) ? (
              <NotConnected why="The pod is unreachable, so the structure cannot be read." />
            ) : (
              <Refusal error={failure} onRetry={() => void loadHierarchy()} />
            )
          ) : loaded && orgs.length === 0 && depts.length === 0 && teams.length === 0 ? (
            <EmptyState
              title="No organization structure yet"
              detail={
                <p className="mt-1 text-ink-soft">
                  There are no organizations yet. Create one below to get started.
                </p>
              }
            />
          ) : (
            <HierarchyCards hierarchy={visible} />
          )}
        </div>
      </section>

      <OrgDetailPanel orgs={orgs} enabled={caps.includes("teams_getOrg")} />

      <RolesSection
        roles={roles}
        teams={teams}
        failure={rolesFailure}
        canList={canListRoles}
        loading={loading}
      />

      <AssignmentsSection
        assignments={assignments}
        orgs={orgs}
        depts={depts}
        teams={teams}
        roles={roles}
        failure={assignmentsFailure}
        canList={canListAssignments}
        canEdit={canEditAssignments}
        onEdit={beginEdit}
        loading={loading}
      />

      <ActionPanel
        caps={caps}
        orgs={orgs}
        depts={depts}
        teams={teams}
        roles={roles}
        editing={editing}
        onCancelEdit={() => setEditing(null)}
        onChanged={loadHierarchy}
      />
    </div>
  );
}

/* ------------------------------------------------------------- actions */

type Tab = "org" | "dept" | "team" | "role" | "assign" | "check";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "org", label: "Organization" },
  { id: "dept", label: "Department" },
  { id: "team", label: "Team" },
  { id: "role", label: "Role" },
  { id: "assign", label: "Assignment" },
  { id: "check", label: "Permission check" },
];

function ActionPanel({
  caps,
  orgs,
  depts,
  teams,
  roles,
  editing,
  onCancelEdit,
  onChanged,
}: {
  caps: string[];
  orgs: OrgRecord[];
  depts: DeptRecord[];
  teams: TeamRecord[];
  roles: RoleRecord[];
  editing: AssignmentRecord | null;
  onCancelEdit: () => void;
  onChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>("org");
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [orgName, setOrgName] = useState("");
  const [orgPlan, setOrgPlan] = useState("free");
  const [orgDesc, setOrgDesc] = useState("");

  const [deptName, setDeptName] = useState("");
  const [deptOrg, setDeptOrg] = useState("");
  const [deptDesc, setDeptDesc] = useState("");

  const [teamName, setTeamName] = useState("");
  const [teamDept, setTeamDept] = useState("");
  const [teamDesc, setTeamDesc] = useState("");

  const [roleName, setRoleName] = useState("");
  const [roleOrg, setRoleOrg] = useState("");
  const [roleTeam, setRoleTeam] = useState("");
  const [rolePermissions, setRolePermissions] = useState("");

  const [assignAgent, setAssignAgent] = useState("");
  const [assignOrg, setAssignOrg] = useState("");
  const [assignDept, setAssignDept] = useState("");
  const [assignTeam, setAssignTeam] = useState("");
  const [assignRole, setAssignRole] = useState("");
  const [assignReportsTo, setAssignReportsTo] = useState("");

  const clearAssignForm = () => {
    setAssignAgent("");
    setAssignOrg("");
    setAssignDept("");
    setAssignTeam("");
    setAssignRole("");
    setAssignReportsTo("");
  };

  useEffect(() => {
    if (!editing) return;
    setTab("assign");
    setBanner(null);
    setAssignAgent(editing.agentId);
    setAssignOrg(editing.org ?? "");
    setAssignDept(editing.dept ?? "");
    setAssignTeam(editing.team ?? "");
    setAssignRole(editing.role ?? "");
    setAssignReportsTo(editing.reportsTo ?? "");
  }, [editing]);

  const [permAgent, setPermAgent] = useState("");
  const [permName, setPermName] = useState("");
  const [permBusy, setPermBusy] = useState(false);
  const [permResult, setPermResult] = useState<{ allowed: boolean | null; text: string } | null>(
    null,
  );

  const can = (tool: string) => caps.includes(tool);

  const run = async (
    op: string,
    tool: string,
    args: Record<string, unknown>,
    success: string | ((raw: unknown) => string),
    onOk?: (raw: unknown) => void,
  ) => {
    if (busy) return;
    setBusy(op);
    setBanner(null);
    try {
      const raw = await exec(tool, args);
      const result = actionResult(raw, {
        emptyText: "The pod accepted the change and returned no details.",
      });
      if (result.bad) {
        setBanner({ kind: "err", text: `The pod refused this change: ${result.text}` });
        return;
      }
      setBanner({ kind: "ok", text: typeof success === "function" ? success(raw) : success });
      onOk?.(raw);
      await onChanged();
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "The pod did not answer.";
      setBanner({ kind: "err", text: `Could not complete the change: ${msg}` });
    } finally {
      setBusy(null);
    }
  };

  const submitOrg = () => {
    void run(
      "org",
      "teams_createOrg",
      organizationCreateArgs({ name: orgName, plan: orgPlan, desc: orgDesc }),
      (raw) => {
        const id = createdIdOf(raw);
        return `Organization "${orgName.trim()}" created${id ? ` (${id})` : ""}.`;
      },
      () => {
        setOrgName("");
        setOrgDesc("");
      },
    );
  };

  const selectedDeptOrg = deptOrg || orgs[0]?.id || "";
  const submitDept = () => {
    void run(
      "dept",
      "teams_createDept",
      deptCreateArgs({ name: deptName, org: selectedDeptOrg, desc: deptDesc }),
      (raw) => {
        const id = createdIdOf(raw);
        return `Department "${deptName.trim()}" created${id ? ` (${id})` : ""}.`;
      },
      () => {
        setDeptName("");
        setDeptDesc("");
      },
    );
  };

  const selectedTeamDept = teamDept || depts[0]?.id || "";
  const submitTeam = () => {
    void run(
      "team",
      "teams_createTeam",
      teamCreateArgs({ name: teamName, dept: selectedTeamDept, desc: teamDesc }),
      (raw) => {
        const id = createdIdOf(raw);
        return `Team "${teamName.trim()}" created${id ? ` (${id})` : ""}.`;
      },
      () => {
        setTeamName("");
        setTeamDesc("");
      },
    );
  };

  const submitRole = () => {
    void run(
      "role",
      "teams_createRole",
      roleCreateArgs({
        name: roleName,
        org: roleOrg,
        team: roleTeam,
        permissions: rolePermissions,
      }),
      (raw) => {
        const id = createdIdOf(raw);
        return `Role "${roleName.trim()}" created${id ? ` (${id})` : ""}.`;
      },
      () => {
        setRoleName("");
        setRolePermissions("");
      },
    );
  };

  const submitAssign = () => {
    const input = {
      agentId: assignAgent,
      org: assignOrg,
      dept: assignDept,
      team: assignTeam,
      role: assignRole,
      reportsTo: assignReportsTo,
    };
    const wasEditing = editing !== null;
    void run(
      "assign",
      "teams_assign",
      wasEditing ? editAssignArgs(input) : assignArgs(input),
      wasEditing
        ? `Assignment updated for "${assignAgent.trim()}".`
        : `Assignment saved for "${assignAgent.trim()}".`,
      () => {
        clearAssignForm();
        if (wasEditing) onCancelEdit();
      },
    );
  };

  const submitCheck = async () => {
    const agentId = permAgent.trim();
    const permission = permName.trim();
    if (!agentId || !permission || permBusy) return;
    if (!can("teams_hasPermission")) {
      setPermResult({
        allowed: null,
        text: "This account cannot check permissions on this pod.",
      });
      return;
    }
    setPermBusy(true);
    setPermResult(null);
    try {
      const raw = await exec("teams_hasPermission", { agentId, permission });
      const refusal = toolRefusalText(raw);
      if (refusal) {
        setPermResult({ allowed: null, text: `Not checked: ${refusal}` });
        return;
      }
      const data = unwrapEnvelope(raw);
      const obj =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      setPermResult(
        permissionResultText({
          ...obj,
          agentId: obj.agentId ?? agentId,
          permission: obj.permission ?? permission,
        }),
      );
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "The pod did not answer.";
      setPermResult({ allowed: null, text: `Could not check this permission: ${msg}` });
    } finally {
      setPermBusy(false);
    }
  };

  const missingAction: Record<string, string> = {
    teams_createOrg: "create organizations",
    teams_createDept: "create departments",
    teams_createTeam: "create teams",
    teams_createRole: "create roles",
    teams_assign: "change assignments",
    teams_hasPermission: "check permissions",
  };
  const missingNote = (tool: string) =>
    can(tool) ? null : (
      <p className="mt-2 text-xs text-ink-soft">
        This account cannot {missingAction[tool] ?? "use this action"} on this
        pod. Ask an admin for access.
      </p>
    );

  return (
    <section
      id="org-actions"
      className="mt-8 rounded-lg border border-line bg-surface p-4"
      data-testid="org-actions"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Write actions for the organization chart. Pick a tab for organizations, departments, teams, roles, assignments, or a read-only permission check. Every write goes to the pod and shows its refusal if refused.">Create or change</Help>
        </h2>
        <span className="text-[10px] text-ink-soft">
          Changes go to the pod. If the pod says no, its message appears below.
        </span>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="Create or change">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => {
              setTab(t.id);
              setBanner(null);
            }}
            className={
              tab === t.id
                ? "rounded border border-accent bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent"
                : "rounded border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
            }
          >
            {t.label}
          </button>
        ))}
      </div>

      {banner ? (
        <p
          role="status"
          className={
            banner.kind === "ok"
              ? "mt-3 rounded-md border border-moss/40 bg-moss/10 px-3 py-2 text-xs text-moss"
              : "mt-3 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
          }
        >
          {banner.text}
        </p>
      ) : null}

      <div className="mt-4">
        {tab === "org" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitOrg();
            }}
          >
            <h3 className="text-sm font-medium">
              <Help text="Calls teams_createOrg. A new organization is the top level that departments can belong to.">Create organization</Help>
            </h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <FieldLabel
                className={labelClass}
                label={<>Name</>}
                help="Required. Display name for the new organization."
              >
                <input
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  placeholder="Acme"
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Plan (optional)</>}
                help="Optional plan label stored with the organization. Defaults to free."
              >
                <input
                  value={orgPlan}
                  onChange={(e) => setOrgPlan(e.target.value)}
                  placeholder="free"
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Description (optional)</>}
                help="Optional short description of what this organization covers."
              >
                <input
                  value={orgDesc}
                  onChange={(e) => setOrgDesc(e.target.value)}
                  placeholder="What this organization covers"
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            {missingNote("teams_createOrg")}
            <Help text="Sends teams_createOrg to the pod. On success the organization list refreshes and the new id is named in the banner above.">
              <button
                type="submit"
                disabled={busy !== null || !orgName.trim() || !can("teams_createOrg")}
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "org" ? "Creating…" : "Create organization"}
              </button>
            </Help>
          </form>
        ) : null}

        {tab === "dept" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitDept();
            }}
          >
            <h3 className="text-sm font-medium">
              <Help text="Calls teams_createDept. A department belongs to one organization and groups teams.">Create department</Help>
            </h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <FieldLabel
                className={labelClass}
                label={<>Name</>}
                help="Required. Display name for the new department."
              >
                <input
                  value={deptName}
                  onChange={(e) => setDeptName(e.target.value)}
                  placeholder="Engineering"
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Organization</>}
                help="Required. Parent organization that will own this department. The first organization is chosen by default."
              >
                <select
                  value={selectedDeptOrg}
                  onChange={(e) => setDeptOrg(e.target.value)}
                  disabled={orgs.length === 0}
                  className={inputClass}
                >
                  {orgs.length === 0 ? <option value="">No organizations yet</option> : null}
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Description (optional)</>}
                help="Optional short description of what this department owns."
              >
                <input
                  value={deptDesc}
                  onChange={(e) => setDeptDesc(e.target.value)}
                  placeholder="What this department owns"
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            {orgs.length === 0 ? (
              <p className="mt-2 text-xs text-ink-soft">
                Create an organization first; a department needs a parent.
              </p>
            ) : null}
            {missingNote("teams_createDept")}
            <Help text="Sends teams_createDept to the pod. The department must have a parent organization.">
              <button
                type="submit"
                disabled={
                  busy !== null ||
                  !deptName.trim() ||
                  !selectedDeptOrg ||
                  !can("teams_createDept")
                }
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "dept" ? "Creating…" : "Create department"}
              </button>
            </Help>
          </form>
        ) : null}

        {tab === "team" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitTeam();
            }}
          >
            <h3 className="text-sm font-medium">
              <Help text="Calls teams_createTeam. A team belongs to one department and can be referenced by roles and assignments.">Create team</Help>
            </h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <FieldLabel
                className={labelClass}
                label={<>Name</>}
                help="Required. Display name for the new team."
              >
                <input
                  value={teamName}
                  onChange={(e) => setTeamName(e.target.value)}
                  placeholder="Platform"
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Department</>}
                help="Required. Parent department that will own this team. The first department is chosen by default."
              >
                <select
                  value={selectedTeamDept}
                  onChange={(e) => setTeamDept(e.target.value)}
                  disabled={depts.length === 0}
                  className={inputClass}
                >
                  {depts.length === 0 ? <option value="">No departments yet</option> : null}
                  {depts.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Description (optional)</>}
                help="Optional short description of what this team delivers."
              >
                <input
                  value={teamDesc}
                  onChange={(e) => setTeamDesc(e.target.value)}
                  placeholder="What this team delivers"
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            {depts.length === 0 ? (
              <p className="mt-2 text-xs text-ink-soft">
                Create a department first; a team needs a parent.
              </p>
            ) : null}
            {missingNote("teams_createTeam")}
            <Help text="Sends teams_createTeam to the pod. The team needs a parent department.">
              <button
                type="submit"
                disabled={
                  busy !== null ||
                  !teamName.trim() ||
                  !selectedTeamDept ||
                  !can("teams_createTeam")
                }
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "team" ? "Creating…" : "Create team"}
              </button>
            </Help>
          </form>
        ) : null}

        {tab === "role" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitRole();
            }}
          >
            <h3 className="text-sm font-medium">
              <Help text="Calls teams_createRole. A role can belong to an organization or team and carries a permission list.">Create role</Help>
            </h3>
            <div className="mt-2 grid gap-2 sm:grid-cols-4">
              <FieldLabel
                className={labelClass}
                label={<>Name</>}
                help="Required. Display name for the new role."
              >
                <input
                  value={roleName}
                  onChange={(e) => setRoleName(e.target.value)}
                  placeholder="Tech lead"
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Organization (optional)</>}
                help="Optional organization scope for this role. Choose None to leave it without an organization."
              >
                <select
                  value={roleOrg}
                  onChange={(e) => setRoleOrg(e.target.value)}
                  className={inputClass}
                >
                  <option value="">None</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Team (optional)</>}
                help="Optional team scope for this role. Choose None to leave it without a team."
              >
                <select
                  value={roleTeam}
                  onChange={(e) => setRoleTeam(e.target.value)}
                  className={inputClass}
                >
                  <option value="">None</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Permissions (separate with commas)</>}
                help="Optional comma-separated permission names, for example canRead, canWrite. Spaces around each name are trimmed."
              >
                <input
                  value={rolePermissions}
                  onChange={(e) => setRolePermissions(e.target.value)}
                  placeholder="canRead, canWrite"
                  spellCheck={false}
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            <p className="mt-2 text-xs text-ink-soft">
              Separate permissions with commas. Spaces around them are trimmed.
            </p>
            {missingNote("teams_createRole")}
            <Help text="Sends teams_createRole to the pod with the permissions split into a list.">
              <button
                type="submit"
                disabled={busy !== null || !roleName.trim() || !can("teams_createRole")}
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "role" ? "Creating…" : "Create role"}
              </button>
            </Help>
          </form>
        ) : null}

        {tab === "assign" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitAssign();
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">
                <Help text="Calls teams_assign for one agent. In edit mode every optional field is sent, so clearing a field removes it from the assignment.">
                  {editing ? `Edit assignment for ${editing.agentId}` : "Assign an agent"}
                </Help>
              </h3>
              {editing ? (
                <Help text="Leaves edit mode without saving. The form clears and no teams_assign call is sent.">
                  <button
                    type="button"
                    onClick={() => {
                      setBanner(null);
                      clearAssignForm();
                      onCancelEdit();
                    }}
                    className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                  >
                    Cancel edit
                  </button>
                </Help>
              ) : null}
            </div>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <FieldLabel
                className={labelClass}
                label={<>Agent ID</>}
                help="Required. The agent this assignment applies to. In edit mode the ID is read-only so the row stays fixed."
              >
                <input
                  value={assignAgent}
                  onChange={(e) => setAssignAgent(e.target.value)}
                  placeholder="agent_..."
                  readOnly={editing !== null}
                  spellCheck={false}
                  className={
                    editing
                      ? `${inputClass} bg-surface text-ink-soft`
                      : inputClass
                  }
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Organization (optional)</>}
                help="Optional organization this agent belongs to."
              >
                <select
                  value={assignOrg}
                  onChange={(e) => setAssignOrg(e.target.value)}
                  className={inputClass}
                >
                  <option value="">None</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Department (optional)</>}
                help="Optional department this agent belongs to."
              >
                <select
                  value={assignDept}
                  onChange={(e) => setAssignDept(e.target.value)}
                  className={inputClass}
                >
                  <option value="">None</option>
                  {depts.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Team (optional)</>}
                help="Optional team this agent belongs to."
              >
                <select
                  value={assignTeam}
                  onChange={(e) => setAssignTeam(e.target.value)}
                  className={inputClass}
                >
                  <option value="">None</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.id})
                    </option>
                  ))}
                </select>
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label="Role ID (optional)"
                help="Optional role id from the known roles list. The role supplies this agent's permissions."
                after={
                  <datalist id="known-role-ids">
                    {roles.map((role) => (
                      <option key={role.id} value={role.id} label={role.name} />
                    ))}
                  </datalist>
                }
              >
                <input
                  value={assignRole}
                  onChange={(e) => setAssignRole(e.target.value)}
                  placeholder="role_..."
                  list="known-role-ids"
                  spellCheck={false}
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Reports to (optional)</>}
                help="Optional agent id of this agent's manager."
              >
                <input
                  value={assignReportsTo}
                  onChange={(e) => setAssignReportsTo(e.target.value)}
                  placeholder="agent_..."
                  spellCheck={false}
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            <p className="mt-2 text-xs text-ink-soft">
              {editing
                ? "Clear a field and save to remove it from this assignment."
                : "Leave an optional field blank to keep the current value."}
            </p>
            {missingNote("teams_assign")}
            <Help
              text={
                editing
                  ? "Sends teams_assign for this agent with all optional fields. Empty fields are cleared from the assignment."
                  : "Sends teams_assign for this agent. Empty optional fields are omitted from the request."
              }
            >
              <button
                type="submit"
                disabled={busy !== null || !assignAgent.trim() || !can("teams_assign")}
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "assign"
                  ? "Saving…"
                  : editing
                    ? "Save changes"
                    : "Save assignment"}
              </button>
            </Help>
          </form>
        ) : null}

        {tab === "check" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitCheck();
            }}
          >
            <h3 className="text-sm font-medium">
              <Help text="Calls teams_hasPermission to ask whether an agent has a named permission. This is a read-only check and changes nothing.">Check a permission</Help>
            </h3>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <FieldLabel
                className={labelClass}
                label={<>Agent ID</>}
                help="Required. Agent id whose permission you want to check."
              >
                <input
                  value={permAgent}
                  onChange={(e) => setPermAgent(e.target.value)}
                  placeholder="agent_..."
                  spellCheck={false}
                  className={inputClass}
                />
              </FieldLabel>
              <FieldLabel
                className={labelClass}
                label={<>Permission</>}
                help="Required. Permission name to check, for example canWrite."
              >
                <input
                  value={permName}
                  onChange={(e) => setPermName(e.target.value)}
                  placeholder="canWrite"
                  spellCheck={false}
                  className={inputClass}
                />
              </FieldLabel>
            </div>
            {missingNote("teams_hasPermission")}
            <Help text="Asks the pod whether this agent has the named permission. The answer is allowed, not allowed with a reason, or not checked when the pod refuses.">
              <button
                type="submit"
                disabled={
                  permBusy || !permAgent.trim() || !permName.trim() || !can("teams_hasPermission")
                }
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {permBusy ? "Checking…" : "Check permission"}
              </button>
            </Help>
            {permResult ? (
              <p
                role="status"
                className={
                  permResult.allowed === true
                    ? "mt-3 rounded-md border border-moss/40 bg-moss/10 px-3 py-2 text-xs text-moss"
                    : permResult.allowed === false
                      ? "mt-3 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
                      : "mt-3 rounded-md border border-line bg-paper px-3 py-2 text-xs text-ink-soft"
                }
              >
                {permResult.text}
              </p>
            ) : null}
          </form>
        ) : null}
      </div>
    </section>
  );
}
