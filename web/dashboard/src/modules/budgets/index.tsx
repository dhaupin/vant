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
    return <NotConnected why="No identity is active yet." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The bridge is unreachable, so budgets cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking available budget actions...</p>;
  }

  const caps = [
    ...toolsByPrefix(toolsQ.data, "escrow_"),
    ...toolsByPrefix(toolsQ.data, "budget_"),
  ];
  if (caps.length === 0) {
    return (
      <NotConnected why="This pod has no budget actions for this identity. The pod still enforces budget checks." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Budgets</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Read pod budgets and escrow limits through the actions available to this
        identity.
      </p>
      {caps.map((cap) => (
        <ToolCall key={cap.name} name={cap.name} description={cap.description} />
      ))}
    </div>
  );
}
