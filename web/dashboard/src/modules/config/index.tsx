import { ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery } from "../../frame/conn";
import { ToolCall } from "../../frame/ToolCall";

/**
 * Module: config (catalog #16, Tier S). Real config-related tools get
 * call panels; the browser additionally owns config through the same
 * brain-scoped resolver the CLI uses.
 */
export default function Config() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in to view pod settings." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The dashboard cannot reach the pod, so settings cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking what settings this pod offers…</p>;
  }

  const all = toolsQ.data?.tools ?? [];
  const caps = all.filter(
    (t) =>
      typeof t.name === "string" &&
      (t.name.toLowerCase().includes("config") || t.name.toLowerCase().includes("settings")),
  );
  if (caps.length === 0) {
    return (
      <NotConnected why="This account cannot use settings actions on this pod. You can still use `vant config get` or `vant config set` in a terminal." />
    );
  }

  const isWrite = (name: string) => name.toLowerCase().includes("set");
  const writes = caps.filter((cap) => isWrite(cap.name)).length;

  return (
    <div>
      <h1 className="text-lg font-semibold">Config</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Read and change settings for this pod. Check any value before you apply
        it, because a change can take effect right away.
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        {writes > 0
          ? `${writes} of these actions change a setting. Each one is marked below.`
          : "These actions only read settings."}
      </p>
      <section className="mt-4" data-testid="config-actions">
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
              isWrite(cap.name)
                ? `${cap.description ?? ""} (Changes a setting. Check it first.)`.trim()
                : cap.description
            }
          />
        ))}
      </section>
    </div>
  );
}
