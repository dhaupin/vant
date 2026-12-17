import { ApiError } from "../api";
import { actionFailure } from "./action-result";

/**
 * One pure rule for a guarded dashboard tool read. Locked/refused/absent
 * seats never call the pod. A returned refusal stays a refusal with its code,
 * an unexpected answer shape is named with the tool, and thrown errors keep
 * their typed message.
 */
export type ToolAccess = "usable" | "locked" | "refused" | "absent";

export interface AccessTool {
  name?: string;
  allowed?: boolean;
  guestClass?: string;
}

export type PodReadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T }
  | { s: "locked" }
  | { s: "refused" }
  | { s: "absent" }
  | { s: "down"; err: ApiError };

/**
 * Same gate every dashboard module uses: operator seat or door read-class.
 * `operatorOnly` keeps a read closed to non-operator guests even when the
 * pod's door classifies it as read-class.
 */
export function toolAccess(
  tools: AccessTool[],
  name: string,
  operatorSeat: boolean,
  operatorOnly = false,
): ToolAccess {
  const cap = tools.find((tool) => tool.name === name);
  if (!cap) return "absent";
  if (cap.allowed === false) return "refused";
  if (operatorSeat) return "usable";
  if (operatorOnly) return "locked";
  return cap.guestClass === "read" ? "usable" : "locked";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof Error) return new ApiError(error.message, "network");
  if (isRecord(error)) {
    const code = typeof error.code === "string" && error.code.trim() ? error.code.trim() : undefined;
    const message =
      typeof error.message === "string" && error.message.trim()
        ? error.message.trim()
        : typeof error.error === "string" && error.error.trim()
          ? error.error.trim()
          : "The pod did not answer.";
    return new ApiError(code ? `${code}: ${message}` : message, "refused", undefined, code ? { code } : {});
  }
  return new ApiError(String(error), "network");
}

export async function readToolState<T>(
  tool: string,
  access: ToolAccess,
  run: () => Promise<unknown>,
  parse: (raw: unknown) => T | null,
): Promise<PodReadState<T>> {
  if (access !== "usable") return { s: access } as PodReadState<T>;
  try {
    const raw = await run();
    const failure = actionFailure(raw);
    if (failure) {
      return {
        s: "down",
        err: new ApiError(
          failure.code ? `${failure.code}: ${failure.message}` : failure.message,
          "refused",
          undefined,
          failure.code ? { code: failure.code } : {},
        ),
      };
    }
    const parsed = parse(raw);
    if (parsed === null) {
      return {
        s: "down",
        err: new ApiError(`The pod sent ${tool} data in an unexpected shape.`, "shape"),
      };
    }
    return { s: "ok", data: parsed };
  } catch (error) {
    return { s: "down", err: asApiError(error) };
  }
}
