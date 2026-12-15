import { ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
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
    return <NotConnected why="No identity is active yet. Sign in or connect a seat in Settings to start work." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The pod cannot be reached right now, so work actions cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking what work this pod offers…</p>;
  }

  const caps = toolsByPrefix(toolsQ.data, "work_");
  if (caps.length === 0) {
    return (
      <NotConnected why="This account cannot use work actions on this pod. Connect a pod that accepts work, or ask the pod owner for access." />
    );
  }

  const canAssign = caps.some((c) => c.name === "work_assign");
  const otherCaps = caps.filter((c) => c.name !== "work_assign");

  return (
    <div>
      <h1 className="text-lg font-semibold">Work</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Give a task to an agent. Pick an agent to reuse, or start a new one.
        The pod checks each request and shows its answer.
      </p>
      {canAssign ? (
        <div className="mt-4">
          <AssignForm />
        </div>
      ) : null}
      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/agents">Agents</AppLink> shows the crew roster.{" "}
        <AppLink to="/audit">Audit</AppLink> shows each assignment record.{" "}
        <AppLink to="/consensus">Consensus</AppLink> holds votes.{" "}
        <AppLink to="/governance">Governance</AppLink> shows the pod&apos;s decision log.
      </p>
      {otherCaps.length > 0 ? (
        <section className="mt-8" data-testid="work-other-actions">
          <h2 className="text-sm font-semibold">Other work actions</h2>
          <p className="mt-1 text-xs text-ink-soft">
            Open an action to see what it needs, then run it. The pod returns
            the result, or its reason for saying no.
          </p>
          {otherCaps.map((cap) => (
            <ToolCall key={cap.name} name={cap.name} description={cap.description} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
