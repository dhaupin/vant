import { useApp } from "../state";
import { AppLink } from "./AppLink";
import { Help } from "./Tooltip";

/**
 * Plain permission explainer (prd-web.md §13): when a page or tool says no,
 * show the current seat, what is needed, and one step to fix it.
 */
export interface PermissionContext {
  accountRole: "admin" | "viewer" | null;
  bound: boolean;
  operator: boolean;
}

export interface PermissionExplanation {
  current: string;
  needed: string;
  next: string;
}

export function permissionExplanation(
  ctx: PermissionContext,
  neededOverride?: string,
): PermissionExplanation {
  if (ctx.operator) {
    return {
      current: "Operator seat bound (admin account)",
      needed: neededOverride ?? "A pod capability this seat allows",
      next: "Refresh or rebind the operator seat in Settings, or ask the pod owner to allow this tool for the seat.",
    };
  }
  if (ctx.accountRole === "admin" && ctx.bound) {
    return {
      current: "Admin account bound to this pod, without an operator seat",
      needed: neededOverride ?? "An operator seat bound in Settings",
      next: "Bind an operator seat in Settings for this pod.",
    };
  }
  if (ctx.accountRole === "admin") {
    return {
      current: "Admin account, not bound to this pod",
      needed: neededOverride ?? "A bound pod session with an operator seat",
      next: "Sign in again with an admin account and bind an operator seat in Settings.",
    };
  }
  if (ctx.accountRole === "viewer") {
    return {
      current: "Viewer account",
      needed: neededOverride ?? "An admin account with an operator seat",
      next: "Sign in with an admin account, then bind an operator seat in Settings.",
    };
  }
  return {
    current: "Guest seat (pasted token or no account)",
    needed: neededOverride ?? "An admin account with an operator seat",
    next: "Sign in with an admin account, then bind an operator seat in Settings.",
  };
}

export function PermissionExplainer({
  needed,
  testId = "permission-explainer",
}: {
  needed?: string;
  testId?: string;
}) {
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const operator = useApp((s) => s.operatorFor.includes(s.property));
  const info = permissionExplanation(
    { accountRole: account?.role ?? null, bound, operator },
    needed,
  );
  return (
    <div
      className="mt-2 rounded border border-line bg-paper p-2 text-xs text-ink-soft"
      data-testid={testId}
    >
      <p>
        <span className="font-medium text-ink">
          <Help text="The dashboard account role and pod seat this browser currently has for the active property.">
            Current seat:
          </Help>
        </span>{" "}
        {info.current}
      </p>
      <p>
        <span className="font-medium text-ink">
          <Help text="The seat or capability the refused action needs on the pod door.">
            Needed:
          </Help>
        </span>{" "}
        {info.needed}
      </p>
      <p>
        <span className="font-medium text-ink">
          <Help text="The smallest change that can grant this action, usually binding an operator seat in Settings.">
            Next step:
          </Help>
        </span>{" "}
        {info.next}{" "}
        <AppLink to="/settings">Open Settings</AppLink>
      </p>
    </div>
  );
}
