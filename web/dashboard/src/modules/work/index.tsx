import { ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { ToolCall } from "../../frame/ToolCall";
import { AssignForm } from "./assign-form";

/**
 * Module: work (catalog #7). The console discovers the pod's REAL work_
 * tools from the door and calls exactly those - no assumed schemas, no
 * invented fields. While disconnected: one plain "Not connected".
 */
export default function Work() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();

  if (!open) {
    return <NotConnected why="No identity is active yet. Bind a pod seat in Settings to start work." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The bridge is unreachable, so the work actions cannot be loaded." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Loading the work actions this pod offers...</p>;
  }

  const caps = toolsByPrefix(toolsQ.data, "work_");
  if (caps.length === 0) {
    return (
      <NotConnected why="This pod offers no work actions. Check the pod's tool list, or connect a pod that accepts work." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Work</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Assign work and run the actions this pod offers ({caps.length}). Each
        call sends the exact values you type. Refusals appear as received.
      </p>
      {caps.some((c) => c.name === "work_assign") ? <div className="mt-4"><AssignForm /></div> : null}
      {caps.map((cap) => (
        <ToolCall key={cap.name} name={cap.name} description={cap.description} />
      ))}
    </div>
  );
}
