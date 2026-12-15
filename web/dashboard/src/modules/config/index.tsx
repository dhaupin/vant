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
    return <NotConnected why="No identity is active yet." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The bridge is unreachable, so config cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking available config actions...</p>;
  }

  const all = toolsQ.data?.tools ?? [];
  const caps = all.filter(
    (t) =>
      typeof t.name === "string" &&
      (t.name.toLowerCase().includes("config") || t.name.toLowerCase().includes("settings")),
  );
  if (caps.length === 0) {
    return (
      <NotConnected why="This pod has no config actions for this identity. Use `vant config get` or `vant config set` on the pod for now." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Config</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Read and change pod settings through the actions available to this
        identity. Writes can change live behavior, so check each change before
        you run it.
      </p>
      {caps.map((cap) => (
        <ToolCall
          key={cap.name}
          name={cap.name}
          description={
            cap.name.toLowerCase().includes("set")
              ? `${cap.description ?? ""} (write — check this before you run it)`.trim()
              : cap.description
          }
        />
      ))}
    </div>
  );
}
