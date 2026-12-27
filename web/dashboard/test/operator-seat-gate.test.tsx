import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Admin-only dashboard page gates: the tools list can advertise admin tools
 * to every seat, so these pages must not show admin controls unless the
 * session has the required role or an active operator seat for this pod.
 */

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useToolsQuery: () => ({
      isError: false,
      isPending: false,
      isSuccess: true,
      data: {
        tools: [
          { name: "pairing_voucher_generate", description: "Generate a voucher" },
          { name: "pairing_voucher_redeem", description: "Redeem a voucher" },
          { name: "guest_list", description: "List guests" },
          { name: "guest_issue", description: "Issue a guest" },
          { name: "guest_revoke", description: "Revoke a guest" },
          { name: "security_pipeline_report", description: "Check pipeline safety" },
          { name: "vant_audit_list", description: "Read the audit ledger" },
          { name: "vant_audit_log", description: "Append an audit entry" },
          { name: "nodes_list", description: "List nodes" },
          { name: "agora_nodes", description: "List peers" },
          { name: "era_current", description: "Read the open era" },
          { name: "era_list", description: "List past eras" },
          { name: "era_trace", description: "Read era steps" },
          { name: "era_start", description: "Start an era" },
          { name: "era_close", description: "Close an era" },
          { name: "vant_succession_info", description: "Read succession info" },
        ],
      },
      refetch: () => Promise.resolve(),
    }),
  };
});

const { default: Pairing } = await import("../src/modules/pairing");
const { default: Guests } = await import("../src/modules/guests");
const { default: Security } = await import("../src/modules/security");
const { default: Audit } = await import("../src/modules/audit");
const { default: Users } = await import("../src/modules/users");
const { default: Era } = await import("../src/modules/era");
const { actions } = await import("../src/state");
const { Refusal, isPermissionError } = await import("../src/frame/Refusal");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

afterEach(() => {
  actions.clearAccount();
});

describe("admin-only page gates", () => {
  it("hides admin-only controls for a viewer with a guest seat", () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Pairing vouchers need an operator seat");
    expect(pairing).not.toContain("Create pairing voucher");
    expect(pairing).not.toContain("Redeem a voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Managing guests needs admin access");
    expect(guests).not.toContain("Guest list");
    expect(guests).not.toContain("Invite a guest");
    expect(guests).not.toContain("Create guest");

    const security = plain(renderToString(<Security />));
    expect(security).toContain("Admin access is needed to read pipeline checks");
    expect(security).toContain("Admin access is needed to read the guest list");
    expect(security).not.toContain("Try again");
    expect(security).toContain('data-testid="security-refresh"');

    const audit = plain(renderToString(<Audit />));
    expect(audit).not.toContain("More audit actions");
    expect(audit).not.toContain("vant_audit_log");

    const users = plain(renderToString(<Users />));
    expect(users).toContain("Managing accounts needs admin access");
    expect(users).not.toContain("Refresh list");

    const eras = plain(renderToString(<Era />));
    expect(eras).toContain("Managing eras needs admin access");
    expect(eras).not.toContain("Refresh");
  });

  it("requires an operator seat even for an admin account", () => {
    actions.setAccount({ role: "admin" }, ["local"], []);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Pairing vouchers need an operator seat");
    expect(pairing).not.toContain("Create pairing voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Managing guests needs admin access");
    expect(guests).not.toContain("Guest list");
    expect(guests).not.toContain("Create guest");

    const security = plain(renderToString(<Security />));
    expect(security).toContain("Admin access is needed to read pipeline checks");

    const audit = plain(renderToString(<Audit />));
    expect(audit).not.toContain("More audit actions");

    const eras = plain(renderToString(<Era />));
    expect(eras).toContain("Managing eras needs admin access");

    // Users is dashboard-account admin, not operator-seat gated.
    const users = plain(renderToString(<Users />));
    expect(users).not.toContain("Managing accounts needs admin access");
    expect(users).toContain("Dashboard accounts");
    expect(users).toContain("Refreshing");
  });

  it("shows admin-only controls to an admin with an active operator seat", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Create pairing voucher");
    expect(pairing).not.toContain("Pairing vouchers need an operator seat");
    expect(pairing).toContain("Redeem voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Guest list");
    expect(guests).toContain("Invite a guest");
    expect(guests).toContain("Create guest");
    expect(guests).not.toContain("Managing guests needs admin access");

    const security = plain(renderToString(<Security />));
    expect(security).not.toContain("Admin access is needed to read pipeline checks");
    expect(security).toContain('data-testid="security-refresh"');

    const audit = plain(renderToString(<Audit />));
    expect(audit).toContain("More audit actions");

    const eras = plain(renderToString(<Era />));
    expect(eras).not.toContain("Managing eras needs admin access");
    expect(eras).toContain("Refresh");
  });

  it("explains an operator-seat tool refusal with the pod host CLI path", () => {
    const error = {
      message: 'E_OPERATOR_TOOL_DENIED: operator seat does not allow "vant_sudo_grant"',
      status: 403,
    };
    expect(isPermissionError(error)).toBe(true);
    const html = plain(renderToString(<Refusal error={error} />));
    expect(html).toContain("This operator seat cannot run that tool");
    expect(html).toContain("operator seat allowlist");
    expect(html).toContain("pod host CLI");
  });
});
