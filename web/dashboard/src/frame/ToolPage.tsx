import type { ReactNode } from "react";
import { ApiError } from "../api";
import { NotConnected, useDoorOpen, useToolsQuery } from "./conn";
import { Refusal } from "./Refusal";
import { PanelSkeleton } from "./ui";
import type { AccessTool } from "../lib/tool-read";
import { Help } from "./Tooltip";

/**
 * Shared shell for guided tool pages: heading, door check, tools query
 * loading/error states, then the page body with the real tool list.
 */
export function ToolPage({
  title,
  blurb,
  noun,
  testId,
  children,
}: {
  title: string;
  blurb: string;
  noun: string;
  testId: string;
  children: (tools: AccessTool[]) => ReactNode;
}) {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();
  return (
    <div>
      <Help text={`This page uses the tool list from the pod door and the shared client. The pod stays the authority for every read, write, and refusal on ${title}.`}>
        <h1 className="text-lg font-semibold">{title}</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">{blurb}</p>
      {!open ? (
        <div className="mt-4">
          <NotConnected
            why={`You are not connected yet. Sign in or add a guest token in Settings to ${noun}.`}
          />
        </div>
      ) : toolsQ.isPending ? (
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      ) : toolsQ.isError ? (
        <div className="mt-4" data-testid={`${testId}-tools-error`}>
          {(toolsQ.error as ApiError).kind === "network" ? (
            <NotConnected why={`The pod is unreachable, so ${title.toLowerCase()} cannot load.`} />
          ) : (
            <Refusal error={toolsQ.error as ApiError} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      ) : (
        children(toolsQ.data?.tools ?? [])
      )}
    </div>
  );
}
