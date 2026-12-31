import { ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { ToolCall } from "../../frame/ToolCall";
import { Help } from "../../frame/Tooltip";
import { AssignForm } from "./assign-form";

/**
 * Module: work (catalog #7). The console discovers the pod's REAL work_
 * tools from the door and calls exactly those - no assumed schemas, no
 * invented fields. While disconnected: one plain "Not connected".
 */
export default function Work() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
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

  const offered = toolsByPrefix(toolsQ.data, "work_").filter((c) => c.allowed !== false);
  const caps = offered.filter((c) => operatorSeat || c.guestClass === "read");
  const locked = offered.filter((c) => !(operatorSeat || c.guestClass === "read"));
  if (caps.length === 0 && locked.length > 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Work sends one task to an agent through the pod door. You need an operator seat for write actions; the pod checks every request.">Work</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Give a task to an agent. Pick an agent to reuse, or start a new one.
          The pod checks each request and shows its answer.
        </p>
        <section
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="work-operator-gate"
        >
          <p className="font-medium">
            <Help text="Assigning work is write-class. An admin account with a bound operator seat can assign and spawn agents; a guest token cannot.">Assigning work needs an operator seat</Help>
          </p>
          <p className="mt-1 text-ink-soft">
            Work actions are write-class actions. Sign in with an admin account
            and bind an operator seat in Settings to assign work.
          </p>
        </section>
      </div>
    );
  }
  if (caps.length === 0) {
    return (
      <NotConnected why="This account cannot use work actions on this pod. Connect a pod that accepts work, or ask the pod owner for access." />
    );
  }

  const canAssign = operatorSeat && caps.some((c) => c.name === "work_assign");
  const otherCaps = caps.filter((c) => c.name !== "work_assign");

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Work sends one task to an agent through the pod door. Pick an existing agent or start a new one. The pod checks each request and returns its answer or refusal.">Work</Help>
      </h1>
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
        Related: <AppLink to="/workbench">Workbench</AppLink> shows task trees, session events the pod itself emits, and run logs.{" "}
        <AppLink to="/agents">Agents</AppLink> shows the crew roster.{" "}
        <AppLink to="/audit">Audit</AppLink> shows each assignment record.{" "}
        <AppLink to="/consensus">Consensus</AppLink> holds votes.{" "}
        <AppLink to="/governance">Governance</AppLink> shows the pod&apos;s decision log.
      </p>
      {otherCaps.length > 0 ? (
        <section className="mt-8" data-testid="work-other-actions">
          <h2 className="text-sm font-semibold">
            <Help text="These are the other work_ actions this pod exposes to your seat. Open one to see its fields and run it; the pod returns the result or a typed refusal.">Other work actions</Help>
          </h2>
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
