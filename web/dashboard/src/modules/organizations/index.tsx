import { useCallback, useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";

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
  if (refusal) return { allowed: null, text: `refused: ${refusal}` };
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
  return { allowed: null, text: "The door did not return a permission verdict." };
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
            The door answered, and nothing matched this view. Clear the search or
            filters, or create an organization below.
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
            <h3 className="text-sm font-semibold">{group.org.name}</h3>
            {group.org.plan ? (
              <span className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wide text-ink-soft">
                {group.org.plan}
              </span>
            ) : null}
            <span className="ml-auto font-mono text-[10px] text-ink-soft">{group.org.id}</span>
          </div>
          {group.org.desc ? <p className="mt-1 text-xs text-ink-soft">{group.org.desc}</p> : null}
          {group.depts.length === 0 ? (
            <p className="mt-3 text-xs text-ink-soft">No departments in this organization yet.</p>
          ) : (
            <div className="mt-3 space-y-3">
              {group.depts.map((deptGroup) => (
                <div
                  key={deptGroup.dept.id}
                  className="rounded-md border border-line bg-paper p-3"
                  data-testid="dept-card"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-medium">{deptGroup.dept.name}</h4>
                    <span className="font-mono text-[10px] text-ink-soft">
                      {deptGroup.dept.id}
                    </span>
                  </div>
                  {deptGroup.dept.desc ? (
                    <p className="mt-1 text-xs text-ink-soft">{deptGroup.dept.desc}</p>
                  ) : null}
                  {deptGroup.teams.length === 0 ? (
                    <p className="mt-2 text-xs text-ink-soft">No teams in this department yet.</p>
                  ) : (
                    <ul className="mt-2 space-y-1.5">
                      {deptGroup.teams.map((team) => (
                        <li
                          key={team.id}
                          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded border border-line bg-surface px-2 py-1.5 text-xs"
                        >
                          <span className="font-medium">{team.name}</span>
                          <span className="font-mono text-[10px] text-ink-soft">{team.id}</span>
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
          <h3 className="text-sm font-semibold">Unlinked records</h3>
          <p className="mt-1 text-xs text-ink-soft">
            These records came back from the door with a parent that is not in the
            fetched lists. They stay visible instead of being silently dropped.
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
                    <span className="font-mono text-[10px] text-ink-soft">{group.dept.id}</span>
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
                          <span className="font-medium">{team.name}</span>{" "}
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
                    <span className="font-medium">{team.name}</span>{" "}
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

/* ------------------------------------------------------------- door data */

type Failure = ApiError | { message: string; status?: number };

function asFailure(err: unknown): Failure {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return { message: err.message };
  return { message: "the door did not answer" };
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
  "rounded-lg border border-line bg-surface p-3";

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className={summaryCard}>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

const inputClass =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent";
const labelClass = "block text-[10px] font-semibold uppercase tracking-wider text-ink-soft";

/* ------------------------------------------------------------- module */

export default function Organizations() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Organizations</h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Organization structure over the pod's real teams_ tools.
        </p>
        <NotConnected why="No identity is active yet. Nothing is filled in until the door answers." />
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold">Organizations</h1>
          <p className="mt-1 mb-4 text-sm text-ink-soft">
            Organization structure over the pod's real teams_ tools.
          </p>
          <NotConnected why="The bridge is unreachable, so the organization surface cannot be read." />
        </div>
      );
    }
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Organizations</h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Organization structure over the pod's real teams_ tools.
        </p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const allTools = toolsQ.data?.tools ?? [];
  const caps = allTools
    .filter((t) => typeof t.name === "string" && t.name.startsWith("teams_"))
    .map((t) => t.name);
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Organizations</h1>
        <p className="mt-1 mb-4 text-sm text-ink-soft">
          Organization structure over the pod's real teams_ tools.
        </p>
        <NotConnected why="The door answered, and it exposes no teams_ tools to this identity. This page will not pretend otherwise." />
      </div>
    );
  }

  return <OrganizationsBody caps={caps} />;
}

function OrganizationsBody({ caps }: { caps: string[] }) {
  const [orgs, setOrgs] = useState<OrgRecord[]>([]);
  const [depts, setDepts] = useState<DeptRecord[]>([]);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const [query, setQuery] = useState("");
  const [orgFilter, setOrgFilter] = useState("");
  const [deptFilter, setDeptFilter] = useState("");

  const loadHierarchy = useCallback(async () => {
    setLoading(true);
    setFailure(null);
    try {
      const [orgsRaw, deptsRaw, teamsRaw] = await Promise.all([
        exec("teams_listOrgs", {}),
        exec("teams_listDepts", {}),
        exec("teams_listTeams", {}),
      ]);
      const refusal =
        toolRefusalText(orgsRaw) ?? toolRefusalText(deptsRaw) ?? toolRefusalText(teamsRaw);
      if (refusal) {
        setOrgs([]);
        setDepts([]);
        setTeams([]);
        setLoaded(false);
        setFailure({ message: `teams_list refused: ${refusal}` });
        return;
      }
      setOrgs(extractList<OrgRecord>(orgsRaw, "orgs"));
      setDepts(extractList<DeptRecord>(deptsRaw, "depts"));
      setTeams(extractList<TeamRecord>(teamsRaw, "teams"));
      setLoaded(true);
    } catch (err) {
      setOrgs([]);
      setDepts([]);
      setTeams([]);
      setLoaded(false);
      setFailure(asFailure(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHierarchy();
  }, [loadHierarchy]);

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

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Organizations</h1>
          <p className="mt-1 text-sm text-ink-soft">
            Organizations, departments, teams, roles and assignments through the
            pod's real teams_ tools. Every list and write verdict comes from the door.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadHierarchy()}
          disabled={loading}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <SummaryCard label="Organizations" value={countText(orgs.length)} />
        <SummaryCard label="Departments" value={countText(depts.length)} />
        <SummaryCard label="Teams" value={countText(teams.length)} />
      </div>

      <section className="mt-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Organization structure</h2>
          {loaded ? (
            <span className="text-[10px] text-ink-soft">
              Showing {visible.groups.length} of {orgs.length}{" "}
              {orgs.length === 1 ? "organization" : "organizations"}
            </span>
          ) : null}
        </div>

        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <label className={labelClass}>
            Search
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="org, dept, team, id"
              spellCheck={false}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Organization filter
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
          </label>
          <label className={labelClass}>
            Department filter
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
          </label>
        </div>

        <div className="mt-3">
          {loading ? (
            <PanelSkeleton rows={4} />
          ) : failure ? (
            isNetworkFailure(failure) ? (
              <NotConnected why="The pod bridge is unreachable, so the organization hierarchy cannot be read." />
            ) : (
              <Refusal error={failure} onRetry={() => void loadHierarchy()} />
            )
          ) : loaded && orgs.length === 0 && depts.length === 0 && teams.length === 0 ? (
            <EmptyState
              title="No organization structure yet"
              detail={
                <p className="mt-1 text-ink-soft">
                  The door answered with empty lists. Create an organization below;
                  nothing is invented to fill the space.
                </p>
              }
            />
          ) : (
            <HierarchyCards hierarchy={visible} />
          )}
        </div>
      </section>

      <ActionPanel
        caps={caps}
        orgs={orgs}
        depts={depts}
        teams={teams}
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
  onChanged,
}: {
  caps: string[];
  orgs: OrgRecord[];
  depts: DeptRecord[];
  teams: TeamRecord[];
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
  const [knownRoles, setKnownRoles] = useState<string[]>([]);

  const [assignAgent, setAssignAgent] = useState("");
  const [assignOrg, setAssignOrg] = useState("");
  const [assignDept, setAssignDept] = useState("");
  const [assignTeam, setAssignTeam] = useState("");
  const [assignRole, setAssignRole] = useState("");
  const [assignReportsTo, setAssignReportsTo] = useState("");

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
      const refusal = toolRefusalText(raw);
      if (refusal) {
        setBanner({ kind: "err", text: `${tool} refused: ${refusal}` });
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
            : "the door did not answer";
      setBanner({ kind: "err", text: `${tool} failed: ${msg}` });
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
      (raw) => {
        const id = createdIdOf(raw);
        if (id) setKnownRoles((prev) => (prev.includes(id) ? prev : [...prev, id]));
        setRoleName("");
        setRolePermissions("");
      },
    );
  };

  const submitAssign = () => {
    void run(
      "assign",
      "teams_assign",
      assignArgs({
        agentId: assignAgent,
        org: assignOrg,
        dept: assignDept,
        team: assignTeam,
        role: assignRole,
        reportsTo: assignReportsTo,
      }),
      `Assignment saved for "${assignAgent.trim()}".`,
      () => {
        setAssignAgent("");
        setAssignOrg("");
        setAssignDept("");
        setAssignTeam("");
        setAssignRole("");
        setAssignReportsTo("");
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
        text: "This door does not expose teams_hasPermission to this identity.",
      });
      return;
    }
    setPermBusy(true);
    setPermResult(null);
    try {
      const raw = await exec("teams_hasPermission", { agentId, permission });
      const refusal = toolRefusalText(raw);
      if (refusal) {
        setPermResult({ allowed: null, text: `refused: ${refusal}` });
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
            : "the door did not answer";
      setPermResult({ allowed: null, text: `teams_hasPermission failed: ${msg}` });
    } finally {
      setPermBusy(false);
    }
  };

  const missingNote = (tool: string) =>
    can(tool) ? null : (
      <p className="mt-2 text-xs text-ink-soft">
        This door does not expose <span className="font-mono">{tool}</span> to this
        identity.
      </p>
    );

  return (
    <section className="mt-8 rounded-lg border border-line bg-surface p-4" data-testid="org-actions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Structure actions</h2>
        <span className="text-[10px] text-ink-soft">
          Writes go through the pod door; refusals are shown verbatim.
        </span>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="Structure actions">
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
            <h3 className="text-sm font-medium">Create organization</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <label className={labelClass}>
                Name
                <input
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  placeholder="Acme"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Plan (optional)
                <input
                  value={orgPlan}
                  onChange={(e) => setOrgPlan(e.target.value)}
                  placeholder="free"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Description (optional)
                <input
                  value={orgDesc}
                  onChange={(e) => setOrgDesc(e.target.value)}
                  placeholder="What this organization covers"
                  className={inputClass}
                />
              </label>
            </div>
            {missingNote("teams_createOrg")}
            <button
              type="submit"
              disabled={busy !== null || !orgName.trim() || !can("teams_createOrg")}
              className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy === "org" ? "Creating…" : "Create organization"}
            </button>
          </form>
        ) : null}

        {tab === "dept" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitDept();
            }}
          >
            <h3 className="text-sm font-medium">Create department</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <label className={labelClass}>
                Name
                <input
                  value={deptName}
                  onChange={(e) => setDeptName(e.target.value)}
                  placeholder="Engineering"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Organization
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
              </label>
              <label className={labelClass}>
                Description (optional)
                <input
                  value={deptDesc}
                  onChange={(e) => setDeptDesc(e.target.value)}
                  placeholder="What this department owns"
                  className={inputClass}
                />
              </label>
            </div>
            {orgs.length === 0 ? (
              <p className="mt-2 text-xs text-ink-soft">
                Create an organization first; a department needs a parent.
              </p>
            ) : null}
            {missingNote("teams_createDept")}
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
          </form>
        ) : null}

        {tab === "team" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitTeam();
            }}
          >
            <h3 className="text-sm font-medium">Create team</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <label className={labelClass}>
                Name
                <input
                  value={teamName}
                  onChange={(e) => setTeamName(e.target.value)}
                  placeholder="Platform"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Department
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
              </label>
              <label className={labelClass}>
                Description (optional)
                <input
                  value={teamDesc}
                  onChange={(e) => setTeamDesc(e.target.value)}
                  placeholder="What this team delivers"
                  className={inputClass}
                />
              </label>
            </div>
            {depts.length === 0 ? (
              <p className="mt-2 text-xs text-ink-soft">
                Create a department first; a team needs a parent.
              </p>
            ) : null}
            {missingNote("teams_createTeam")}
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
          </form>
        ) : null}

        {tab === "role" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitRole();
            }}
          >
            <h3 className="text-sm font-medium">Create role</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-4">
              <label className={labelClass}>
                Name
                <input
                  value={roleName}
                  onChange={(e) => setRoleName(e.target.value)}
                  placeholder="Tech lead"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Organization (optional)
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
              </label>
              <label className={labelClass}>
                Team (optional)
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
              </label>
              <label className={labelClass}>
                Permissions (comma-separated)
                <input
                  value={rolePermissions}
                  onChange={(e) => setRolePermissions(e.target.value)}
                  placeholder="canRead, canWrite"
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
            </div>
            <p className="mt-2 text-xs text-ink-soft">
              Permissions are sent as exact trimmed strings; empty entries are dropped.
            </p>
            {missingNote("teams_createRole")}
            <button
              type="submit"
              disabled={busy !== null || !roleName.trim() || !can("teams_createRole")}
              className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy === "role" ? "Creating…" : "Create role"}
            </button>
          </form>
        ) : null}

        {tab === "assign" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitAssign();
            }}
          >
            <h3 className="text-sm font-medium">Assign agent</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <label className={labelClass}>
                Agent ID
                <input
                  value={assignAgent}
                  onChange={(e) => setAssignAgent(e.target.value)}
                  placeholder="agent_..."
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Organization (optional)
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
              </label>
              <label className={labelClass}>
                Department (optional)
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
              </label>
              <label className={labelClass}>
                Team (optional)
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
              </label>
              <label className={labelClass}>
                Role ID (optional)
                <input
                  value={assignRole}
                  onChange={(e) => setAssignRole(e.target.value)}
                  placeholder="role_..."
                  list="known-role-ids"
                  spellCheck={false}
                  className={inputClass}
                />
                <datalist id="known-role-ids">
                  {knownRoles.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </label>
              <label className={labelClass}>
                Reports to (optional)
                <input
                  value={assignReportsTo}
                  onChange={(e) => setAssignReportsTo(e.target.value)}
                  placeholder="agent_..."
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
            </div>
            <p className="mt-2 text-xs text-ink-soft">
              Empty optional fields are omitted, so a partial assignment does not
              overwrite unrelated scope.
            </p>
            {missingNote("teams_assign")}
            <button
              type="submit"
              disabled={busy !== null || !assignAgent.trim() || !can("teams_assign")}
              className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy === "assign" ? "Saving…" : "Save assignment"}
            </button>
          </form>
        ) : null}

        {tab === "check" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitCheck();
            }}
          >
            <h3 className="text-sm font-medium">Check a role permission</h3>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Agent ID
                <input
                  value={permAgent}
                  onChange={(e) => setPermAgent(e.target.value)}
                  placeholder="agent_..."
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                Permission
                <input
                  value={permName}
                  onChange={(e) => setPermName(e.target.value)}
                  placeholder="canWrite"
                  spellCheck={false}
                  className={inputClass}
                />
              </label>
            </div>
            {missingNote("teams_hasPermission")}
            <button
              type="submit"
              disabled={
                permBusy || !permAgent.trim() || !permName.trim() || !can("teams_hasPermission")
              }
              className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {permBusy ? "Checking…" : "Check permission"}
            </button>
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
