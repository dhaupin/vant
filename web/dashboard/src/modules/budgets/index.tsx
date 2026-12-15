import { ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { ToolCall } from "../../frame/ToolCall";

/**
 * Module: budgets (catalog #15, Tier S). Real escrow_/budget_ tools get
 * call panels; budgets the pod keeps to itself are stated as such.
 */
export default function Budgets() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in to view budgets." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The dashboard cannot reach the pod, so budgets cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking what budget actions are available…</p>;
  }

  const caps = [
    ...toolsByPrefix(toolsQ.data, "escrow_"),
    ...toolsByPrefix(toolsQ.data, "budget_"),
  ];
  if (caps.length === 0) {
    return (
      <NotConnected why="This account cannot use budget actions on this pod. The pod still checks budgets for every request." />
    );
  }

  const writeHint = /(create|hold|release|set|record|update|write)/i;
  const changes = caps.filter((cap) => writeHint.test(cap.name)).length;

  return (
    <div>
      <h1 className="text-lg font-semibold">Budgets</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Check budgets, holds, and spending limits for this pod. Open an action
        below to run it with values you choose.
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        {changes > 0
          ? `${changes} of these actions change a budget or hold. The pod checks each one and shows its answer.`
          : "These actions only read budget details."}
      </p>
      <section className="mt-4" data-testid="budget-actions">
        <h2 className="text-sm font-semibold">Available actions</h2>
        <p className="mt-1 text-xs text-ink-soft">
          Open an action, enter its values, and choose Call. If the pod says no,
          its code and message appear here.
        </p>
        {caps.map((cap) => (
          <ToolCall
            key={cap.name}
            name={cap.name}
            description={
              writeHint.test(cap.name)
                ? `${cap.description ?? ""} (Changes a budget or hold. Check it first.)`.trim()
                : cap.description
            }
          />
        ))}
      </section>
    </div>
  );
}
