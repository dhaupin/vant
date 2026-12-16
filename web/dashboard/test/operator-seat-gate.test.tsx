import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Pairing and Guests operator-seat gate pins: the tools list can advertise
 * admin tools to every seat, so the pages must not show admin-only controls
 * unless the session has an active operator seat for this pod.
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
        ],
      },
      refetch: () => Promise.resolve(),
    }),
  };
});

const { default: Pairing } = await import("../src/modules/pairing");
const { default: Guests } = await import("../src/modules/guests");
const { actions } = await import("../src/state");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

afterEach(() => {
  actions.clearAccount();
});

describe("Pairing and Guests operator-seat gate", () => {
  it("hides admin-only controls for a viewer with a guest seat", () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Creating a voucher needs admin access");
    expect(pairing).not.toContain("Create pairing voucher");
    expect(pairing).toContain("Redeem a voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Managing guests needs admin access");
    expect(guests).not.toContain("Guest list");
    expect(guests).not.toContain("Invite a guest");
    expect(guests).not.toContain("Create guest");
  });

  it("requires an operator seat even for an admin account", () => {
    actions.setAccount({ role: "admin" }, ["local"], []);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Creating a voucher needs admin access");
    expect(pairing).not.toContain("Create pairing voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Managing guests needs admin access");
    expect(guests).not.toContain("Guest list");
    expect(guests).not.toContain("Create guest");
  });

  it("shows admin-only controls to an admin with an active operator seat", () => {
    actions.setAccount({ role: "admin" }, ["local"], ["local"]);

    const pairing = plain(renderToString(<Pairing />));
    expect(pairing).toContain("Create pairing voucher");
    expect(pairing).not.toContain("Creating a voucher needs admin access");
    expect(pairing).toContain("Redeem voucher");

    const guests = plain(renderToString(<Guests />));
    expect(guests).toContain("Guest list");
    expect(guests).toContain("Invite a guest");
    expect(guests).toContain("Create guest");
    expect(guests).not.toContain("Managing guests needs admin access");
  });
});
