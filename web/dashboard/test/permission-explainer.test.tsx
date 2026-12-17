import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { Refusal } from "../src/frame/Refusal";
import { PermissionExplainer, permissionExplanation } from "../src/frame/PermissionExplainer";

const plain = (html: string) =>
  html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

describe("permission explainer", () => {
  it("names the current seat, needed seat, and next step for each seat", () => {
    const guest = permissionExplanation({ accountRole: null, bound: false, operator: false });
    expect(guest.current).toContain("Guest seat");
    expect(guest.needed).toContain("admin account");
    expect(guest.next).toContain("bind an operator seat in Settings");

    const viewer = permissionExplanation({ accountRole: "viewer", bound: true, operator: false });
    expect(viewer.current).toContain("Viewer account");
    expect(viewer.needed).toContain("admin account");

    const unbound = permissionExplanation({ accountRole: "admin", bound: false, operator: false });
    expect(unbound.current).toContain("not bound");
    expect(unbound.next).toContain("Sign in again");

    const noSeat = permissionExplanation({ accountRole: "admin", bound: true, operator: false });
    expect(noSeat.current).toContain("without an operator seat");
    expect(noSeat.next).toBe("Bind an operator seat in Settings for this pod.");

    const operator = permissionExplanation(
      { accountRole: "admin", bound: true, operator: true },
      "Operator seat with this tool allowed",
    );
    expect(operator.current).toContain("Operator seat bound");
    expect(operator.needed).toBe("Operator seat with this tool allowed");
    expect(operator.next).toContain("Refresh or rebind");
  });

  it("renders the seat explanation and one-step Settings link", () => {
    const html = plain(renderToString(<PermissionExplainer />));
    expect(html).toContain('data-testid="permission-explainer"');
    expect(html).toContain("Current seat:");
    expect(html).toContain("Guest seat");
    expect(html).toContain("Needed:");
    expect(html).toContain("Next step:");
    expect(html).toContain('href="/settings"');
    expect(html).toContain("Open Settings");
  });

  it("is attached to permission refusals", () => {
    const html = plain(
      renderToString(
        <Refusal
          error={
            new ApiError("The pod refused this request: E_FORBIDDEN (HTTP 403).", "refused", 403, {
              code: "E_FORBIDDEN",
            })
          }
        />,
      ),
    );
    expect(html).toContain('data-testid="refusal-permission-explainer"');
    expect(html).toContain("Current seat:");
    expect(html).toContain("Next step:");
    expect(html).not.toContain("Try again");
  });
});
