import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Organizations module pins: arg builders send the door's exact shapes (no
 * empty optional fields, permissions split/deduped), the hierarchy builder
 * keeps records with missing parents visible, filters narrow the tree, and
 * the default module renders the real header/forms/honest states.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean; guestClass?: string }>,
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: Organizations,
  HierarchyCards,
  splitPermissions,
  organizationCreateArgs,
  deptCreateArgs,
  teamCreateArgs,
  roleCreateArgs,
  assignArgs,
  editAssignArgs,
  recordName,
  getOrgArgs,
  OrgDetailPanel,
  RolesSection,
  AssignmentsSection,
  buildHierarchy,
  filterHierarchy,
  permissionResultText,
  toolRefusalText,
  createdIdOf,
  loadTickets,
} = await import("../src/modules/organizations");

const TEAM_TOOLS = [
  "teams_listOrgs",
  "teams_getOrg",
  "teams_listDepts",
  "teams_listTeams",
  "teams_listRoles",
  "teams_listAssignments",
  "teams_createOrg",
  "teams_createDept",
  "teams_createTeam",
  "teams_createRole",
  "teams_assign",
  "teams_hasPermission",
];

beforeEach(() => {
  mock.tools = [...TEAM_TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("organization tool argument builders", () => {
  it("reads a created record id from the door answer or envelope", () => {
    expect(createdIdOf({ id: "role_123", name: "Reviewer" })).toBe("role_123");
    expect(createdIdOf({ result: { id: "team_42" } })).toBe("team_42");
    expect(createdIdOf({ name: "no id" })).toBeNull();
    expect(createdIdOf(null)).toBeNull();
  });
  it("trims names and omits empty optional fields", () => {
    expect(organizationCreateArgs({ name: "  Acme  " })).toEqual({ name: "Acme" });
    expect(organizationCreateArgs({ name: " Acme ", plan: " team ", desc: "  " })).toEqual({
      name: "Acme",
      plan: "team",
    });
    expect(deptCreateArgs({ name: " Eng ", org: " org_1 ", desc: "" })).toEqual({
      name: "Eng",
      org: "org_1",
    });
    expect(teamCreateArgs({ name: " Platform ", dept: "", desc: " Runs deploys " })).toEqual({
      name: "Platform",
      desc: "Runs deploys",
    });
  });

  it("splits permissions into trimmed non-empty unique strings and omits an empty array", () => {
    expect(splitPermissions("canRead, canWrite, , canRead , ")).toEqual([
      "canRead",
      "canWrite",
    ]);
    expect(
      roleCreateArgs({
        name: " Lead ",
        org: " ",
        team: " team_1 ",
        permissions: "canRead, canWrite, , canRead",
      }),
    ).toEqual({
      name: "Lead",
      team: "team_1",
      permissions: ["canRead", "canWrite"],
    });
    expect(roleCreateArgs({ name: "Viewer", permissions: " , " })).toEqual({ name: "Viewer" });
  });

  it("assignArgs keeps agentId and only the non-empty scope fields", () => {
    expect(
      assignArgs({
        agentId: " agent_1 ",
        org: "org_1",
        dept: "",
        team: " team_1 ",
        role: " ",
        reportsTo: " agent_0 ",
      }),
    ).toEqual({
      agentId: "agent_1",
      org: "org_1",
      team: "team_1",
      reportsTo: "agent_0",
    });
    expect(assignArgs({ agentId: "agent_2" })).toEqual({ agentId: "agent_2" });
  });

  it("editAssignArgs sends empty strings so cleared fields are removed", () => {
    expect(
      editAssignArgs({
        agentId: " agent_1 ",
        org: " org_1 ",
        dept: "",
        team: "team_1",
        role: "  ",
        reportsTo: "agent_0",
      }),
    ).toEqual({
      agentId: "agent_1",
      org: "org_1",
      dept: "",
      team: "team_1",
      role: "",
      reportsTo: "agent_0",
    });
  });

  it("recordName resolves a known id to its name and falls back to the raw id", () => {
    const records = [{ id: "team_1", name: "Mesh Crew" }];
    expect(recordName("team_1", records)).toBe("Mesh Crew");
    expect(recordName("team_missing", records)).toBe("team_missing");
    expect(recordName("", records)).toBeNull();
    expect(recordName(undefined, records)).toBeNull();
  });

  it("builds exact teams_getOrg args and rejects a blank id", () => {
    expect(getOrgArgs(" org_1 ")).toEqual({ ok: true, args: { id: "org_1" } });
    expect(getOrgArgs("   ")).toEqual({ ok: false, error: "Choose an organization to load." });
  });
});

describe("hierarchy construction and filtering", () => {
  const orgs = [
    { id: "o1", name: "Acme" },
    { id: "o2", name: "Beta" },
  ];
  const depts = [
    { id: "d1", name: "Eng", org: "o1" },
    { id: "d2", name: "Ops", org: "o1" },
    { id: "dx", name: "Ghost", org: "missing_org" },
  ];
  const teams = [
    { id: "t1", name: "Platform", dept: "d1" },
    { id: "t2", name: "SRE", dept: "d1" },
    { id: "t3", name: "Billing", dept: "d2" },
    { id: "tx", name: "Lost", dept: "missing_dept" },
  ];

  it("groups orgs -> depts -> teams and keeps unlinked records visible", () => {
    const hierarchy = buildHierarchy(orgs, depts, teams);
    expect(hierarchy.groups).toHaveLength(2);
    expect(hierarchy.groups[0].org.name).toBe("Acme");
    expect(hierarchy.groups[0].depts.map((d) => d.dept.name)).toEqual(["Eng", "Ops"]);
    expect(hierarchy.groups[0].depts[0].teams.map((t) => t.name)).toEqual(["Platform", "SRE"]);
    expect(hierarchy.groups[1].depts).toEqual([]);
    expect(hierarchy.orphanDepts.map((d) => d.dept.name)).toEqual(["Ghost"]);
    expect(hierarchy.orphanTeams.map((t) => t.name)).toEqual(["Lost"]);
  });

  it("narrows by query, org, and dept while preserving parent context", () => {
    const hierarchy = buildHierarchy(orgs, depts, teams);

    const sre = filterHierarchy(hierarchy, { query: "sre" });
    expect(sre.groups).toHaveLength(1);
    expect(sre.groups[0].org.name).toBe("Acme");
    expect(sre.groups[0].depts).toHaveLength(1);
    expect(sre.groups[0].depts[0].dept.name).toBe("Eng");
    expect(sre.groups[0].depts[0].teams.map((t) => t.name)).toEqual(["SRE"]);
    expect(sre.orphanDepts).toEqual([]);
    expect(sre.orphanTeams).toEqual([]);

    const acme = filterHierarchy(hierarchy, { query: "acme" });
    expect(acme.groups).toHaveLength(1);
    expect(acme.groups[0].depts.map((d) => d.dept.name)).toEqual(["Eng", "Ops"]);
    expect(acme.orphanDepts).toEqual([]);

    const onlyOrg = filterHierarchy(hierarchy, { orgId: "o2" });
    expect(onlyOrg.groups.map((g) => g.org.name)).toEqual(["Beta"]);
    expect(onlyOrg.groups[0].depts).toEqual([]);
    expect(onlyOrg.orphanDepts).toEqual([]);
    expect(onlyOrg.orphanTeams).toEqual([]);

    const onlyDept = filterHierarchy(hierarchy, { deptId: "d2" });
    expect(onlyDept.groups).toHaveLength(1);
    expect(onlyDept.groups[0].depts.map((d) => d.dept.name)).toEqual(["Ops"]);
    expect(onlyDept.groups[0].depts[0].teams.map((t) => t.name)).toEqual(["Billing"]);

    const ghost = filterHierarchy(hierarchy, { query: "ghost" });
    expect(ghost.groups).toEqual([]);
    expect(ghost.orphanDepts.map((d) => d.dept.name)).toEqual(["Ghost"]);
  });
});

describe("permission verdicts and tool refusals", () => {
  it("reads the door's hasPermission verdict and reason", () => {
    expect(
      permissionResultText({ hasPermission: true, agentId: "agent_1", permission: "canWrite" }),
    ).toEqual({ allowed: true, text: "Allowed: agent_1 has canWrite." });
    expect(
      permissionResultText({
        hasPermission: false,
        agentId: "agent_1",
        permission: "canWrite",
        reason: "No role assigned",
      }),
    ).toEqual({
      allowed: false,
      text: "Not allowed: agent_1 lacks canWrite (No role assigned).",
    });
  });

  it("surfaces typed tool refusals instead of a guessed answer", () => {
    expect(toolRefusalText({ error: "Org already exists: Acme", code: "E_DUPLICATE" })).toBe(
      "E_DUPLICATE: Org already exists: Acme",
    );
    expect(toolRefusalText({ result: { error: "Denied", code: "E_NOPE" } })).toBe(
      "E_NOPE: Denied",
    );
    expect(toolRefusalText({ orgs: [] })).toBeNull();
    expect(permissionResultText({ result: { error: "Denied", code: "E_NOPE" } })).toEqual({
      allowed: null,
      text: "Not checked: E_NOPE: Denied",
    });
    expect(permissionResultText({})).toEqual({
      allowed: null,
      text: "The pod did not return a permission result.",
    });
  });
});

describe("organization detail panel", () => {
  it("renders the read-only lookup when teams_getOrg is allowed", () => {
    const html = renderToString(
      <OrgDetailPanel orgs={[{ id: "o1", name: "Acme" }]} enabled />,
    );
    expect(html).toContain("Organization detail");
    expect(html).toContain("Acme");
    expect(html).toContain("o1");
    expect(html).toContain("Load organization");
    expect(html).not.toContain("cannot load organization details");
  });

  it("says plainly when teams_getOrg is unavailable", () => {
    const html = renderToString(
      <OrgDetailPanel orgs={[{ id: "o1", name: "Acme" }]} enabled={false} />,
    );
    expect(html).toContain("This account cannot load organization details on this pod.");
    expect(html).not.toContain("Load organization");
  });
});

describe("Organizations module rendering", () => {
  it("renders the header, summary, filters, forms tabs, and initial loading skeleton", () => {
    const html = renderToString(<Organizations />);
    expect(html).toContain("Organizations");
    expect(html).toContain("Refresh");
    expect(html).toContain("Organization structure");
    expect(html).toContain("Roles");
    expect(html).toContain("Assignments");
    expect(html).toContain("Search");
    expect(html).toContain("Organization");
    expect(html).toContain("Department");
    expect(html).toContain("Team");
    expect(html).toContain("Role");
    expect(html).toContain("Assignment");
    expect(html).toContain("Permission check");
    expect(html).toContain("Create or change");
    expect(html).toContain("Create organization");
    expect(html).toContain('data-testid="org-actions"');
    expect(html).toContain('data-skeleton');
    expect(html).toContain("—");
  });

  it("does not call list tools the door marks refused and names the missing ones", () => {
    mock.tools = TEAM_TOOLS.map((name) =>
      name === "teams_listOrgs" ? { name, allowed: false } : name,
    );
    const html = renderToString(<Organizations />);
    expect(html).toContain("This account cannot list the organization structure.");
    expect(html).toContain("The pod does not allow teams_listOrgs for this seat.");
    expect(html).not.toContain("data-skeleton");
    expect(html).toContain('data-testid="org-actions"');
  });

  it("renders the honest Not connected state when this account has no teams access", () => {
    mock.tools = [];
    const html = renderToString(<Organizations />);
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot use the teams actions");
    expect(html).not.toContain("Structure actions");
  });

  it("renders grouped hierarchy cards plus unlinked records without dropping them", () => {
    const hierarchy = buildHierarchy(
      [
        { id: "o1", name: "Acme", plan: "team", desc: "Main org" },
        { id: "o2", name: "Empty Org" },
      ],
      [
        { id: "d1", name: "Eng", org: "o1", desc: "Builds things" },
        { id: "dx", name: "Ghost", org: "missing_org" },
      ],
      [
        { id: "t1", name: "Platform", dept: "d1", desc: "Deploys" },
        { id: "tx", name: "Lost", dept: "missing_dept" },
      ],
    );
    const html = renderToString(<HierarchyCards hierarchy={hierarchy} />);
    expect(html).toContain("Acme");
    expect(html).toContain("team");
    expect(html).toContain("Main org");
    expect(html).toContain("Eng");
    expect(html).toContain("Platform");
    expect(html).toContain("Deploys");
    expect(html).toContain("Empty Org");
    expect(html).toContain("No departments yet.");
    expect(html).toContain("Items without a visible parent");
    expect(html).toContain("Ghost");
    expect(html).toContain("Lost");
    expect(html).toContain('data-testid="org-card"');
    expect(html).toContain('data-testid="dept-card"');
  });

  it("renders an honest empty state for a filter that matches nothing", () => {
    const html = renderToString(
      <HierarchyCards hierarchy={{ groups: [], orphanDepts: [], orphanTeams: [] }} />,
    );
    expect(html).toContain("No matching organization structure");
  });

  it("renders saved roles and assignments with resolved names and an Edit button", () => {
    const orgs = [{ id: "o1", name: "Aurora Works" }];
    const depts = [{ id: "d1", name: "Engineering", org: "o1" }];
    const teams = [{ id: "t1", name: "Mesh Crew", dept: "d1" }];
    const roles = [
      {
        id: "r1",
        name: "Mesh Reviewer",
        team: "t1",
        permissions: ["canRead", "canWrite"],
      },
      { id: "r2", name: "Mesh Observer", team: "t1", permissions: [] },
    ];
    const rolesHtml = renderToString(
      <RolesSection roles={roles} teams={teams} failure={null} canList={true} />,
    );
    expect(rolesHtml).toContain("Mesh Reviewer");
    expect(rolesHtml).toContain("r1");
    expect(rolesHtml).toContain("Mesh Crew");
    expect(rolesHtml).toContain("canRead");
    expect(rolesHtml).toContain("canWrite");
    expect(rolesHtml).toContain("Mesh Observer");
    expect(rolesHtml).toContain("No permissions.");

    const assignments = [
      {
        agentId: "agent_aurora_1",
        org: "o1",
        dept: "d1",
        team: "t1",
        role: "r1",
        brain: "devstage",
        reportsTo: "agent_aurora_0",
      },
    ];
    const assignHtml = renderToString(
      <AssignmentsSection
        assignments={assignments}
        orgs={orgs}
        depts={depts}
        teams={teams}
        roles={roles}
        failure={null}
        canList={true}
        canEdit={true}
        onEdit={() => undefined}
      />,
    );
    expect(assignHtml).toContain("agent_aurora_1");
    expect(assignHtml).toContain("Aurora Works");
    expect(assignHtml).toContain("Engineering");
    expect(assignHtml).toContain("Mesh Crew");
    expect(assignHtml).toContain("Mesh Reviewer");
    expect(assignHtml).toContain("agent_aurora_0");
    expect(assignHtml).toMatch(/brain: (?:<!-- -->)?devstage/);
    expect(assignHtml).toContain("Edit");
    expect(assignHtml).toContain('aria-label="Edit assignment for agent_aurora_1"');
  });

  it("shows honest list states for missing tools, refusals, and empty lists", () => {
    const emptyHtml = renderToString(
      <AssignmentsSection
        assignments={[]}
        orgs={[]}
        depts={[]}
        teams={[]}
        roles={[]}
        failure={null}
        canList={true}
        canEdit={false}
      />,
    );
    expect(emptyHtml).toContain("No saved assignments yet");
    const loadingRoles = renderToString(
      <RolesSection roles={[]} teams={[]} failure={null} canList={true} loading />,
    );
    expect(loadingRoles).toContain("Loading roles…");
    expect(loadingRoles).not.toContain("No roles yet.");
    const loadingAssignments = renderToString(
      <AssignmentsSection
        assignments={[]}
        orgs={[]}
        depts={[]}
        teams={[]}
        roles={[]}
        failure={null}
        canList={true}
        canEdit={false}
        loading
      />,
    );
    expect(loadingAssignments).toContain("Loading assignments…");
    expect(loadingAssignments).not.toContain("No saved assignments yet");
    const noToolHtml = renderToString(
      <RolesSection roles={[]} teams={[]} failure={null} canList={false} />,
    );
    expect(noToolHtml).toContain("teams_listRoles");
    const refusedHtml = renderToString(
      <AssignmentsSection
        assignments={[]}
        orgs={[]}
        depts={[]}
        teams={[]}
        roles={[]}
        failure="E_DENIED: not allowed"
        canList={true}
        canEdit={false}
      />,
    );
    expect(refusedHtml).toMatch(/Could not load assignments: (?:<!-- -->)?E_DENIED: not allowed/);
  });
});

describe("Hierarchy load tickets", () => {
  it("keeps only the newest hierarchy load live when reads overlap", () => {
    const tickets = loadTickets();
    const first = tickets.start();
    expect(tickets.live(first)).toBe(true);
    const second = tickets.start();
    expect(tickets.live(first)).toBe(false);
    expect(tickets.live(second)).toBe(true);
  });
});
