import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../api";
import { NotConnected } from "./conn";
import { Refusal } from "./Refusal";
import { PermissionExplainer } from "./PermissionExplainer";
import { Help } from "./Tooltip";
import {
  readToolState,
  type PodReadState,
  type ToolAccess,
} from "../lib/tool-read";
import { unwrapResult } from "../lib/action-result";

/**
 * Shared read-state helpers for guided dashboard pages. One hook, one card,
 * and one row parser, so pages do not drift in loading/refusal/gate copy.
 */
export function useToolRead<T>(
  tool: string,
  access: ToolAccess,
  parse: (raw: unknown) => T | null,
  attempt: number,
  args?: Record<string, unknown>,
): PodReadState<T> {
  const argsKey = args ? JSON.stringify(args) : "";
  const [state, setState] = useState<PodReadState<T>>({ s: "loading" });
  useEffect(() => {
    if (access !== "usable") return;
    let alive = true;
    setState({ s: "loading" });
    const callArgs = argsKey ? (JSON.parse(argsKey) as Record<string, unknown>) : {};
    void readToolState(tool, access, () => exec(tool, callArgs), parse).then((next) => {
      if (alive) setState(next);
    });
    return () => {
      alive = false;
    };
  }, [tool, access, parse, attempt, argsKey]);
  if (access !== "usable") return { s: access } as PodReadState<T>;
  return state;
}

/** Read a named list from an object answer or a bare array; never invent rows. */
export function listFrom(raw: unknown, key?: string): string[] | null {
  const unwrapped = unwrapResult(raw);
  const value =
    key && unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped) && key in unwrapped
      ? (unwrapped as Record<string, unknown>)[key]
      : unwrapped;
  if (!Array.isArray(value)) return null;
  return value
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") {
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      }
      return String(item);
    })
    .filter(Boolean);
}

export function ToolReadCard<T>({
  tool,
  title,
  state,
  emptyText,
  onRetry,
  testId,
  children,
}: {
  tool: string;
  title: string;
  state: PodReadState<T>;
  emptyText?: string;
  onRetry: () => void;
  testId: string;
  children: (data: T) => ReactNode;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm" data-testid={testId}>
      <Help text={`This card reads ${tool} from the pod through the active seat. It shows the pod's real answer, an honest empty state, or the typed refusal.`}>
        <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">{title}</h3>
      </Help>
      {state.s === "loading" ? (
        <p className="mt-2 text-xs text-ink-soft" data-testid={`${testId}-loading`}>
          Reading {tool}…
        </p>
      ) : state.s === "down" ? (
        <div className="mt-2" data-testid={`${testId}-error`}>
          {state.err instanceof ApiError && state.err.kind === "network" ? (
            <NotConnected why={`The pod is unreachable, so ${tool} cannot be read.`} />
          ) : (
            <Refusal error={state.err} onRetry={onRetry} />
          )}
        </div>
      ) : state.s !== "ok" ? (
        <div className="mt-2" data-testid={`${testId}-${state.s}`}>
          <p className="text-xs text-ink-soft">
            {state.s === "locked"
              ? `${tool} needs an operator seat. It is not a read-class guest action.`
              : state.s === "refused"
                ? `The pod refuses ${tool} for this seat.`
                : `This pod does not offer ${tool}.`}
          </p>
          {state.s === "locked" ? <PermissionExplainer needed={`Operator seat for ${tool}`} /> : null}
        </div>
      ) : (
        <div className="mt-2" data-testid={`${testId}-ok`}>
          {children(state.data)}
          {emptyText && Array.isArray(state.data) && (state.data as unknown[]).length === 0 ? (
            <p className="text-xs text-ink-soft">{emptyText}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
