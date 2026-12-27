/**
 * One result rule for C1 action panels.
 *
 * A returned refusal is bad and keeps its code. An empty answer (undefined,
 * null, {}, or []) is a plain success with the caller's empty-state text. A
 * `false` answer is a not-found refusal. Everything else is shown as real JSON.
 */

export interface ActionResult {
  text: string;
  bad: boolean;
}

export interface ActionResultOptions {
  /** Text for a `true` answer or an empty answer with no emptyText. */
  successText?: string;
  /** Text for an empty answer: undefined, null, {}, or []. */
  emptyText?: string;
  /** Text for a `false` answer. */
  notFoundText?: string;
  /** A record with an error field that is still a success (for example stream_fail). */
  errorIsSuccess?: (value: Record<string, unknown>) => boolean;
  /** Boolean fields whose false value means the write refused. */
  falseFields?: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function pretty(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/** Unwrap up to two `{ result }` envelopes from the bridge. */
export function unwrapResult(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

/** Return the refusal details when the value is a refusal, else null. */
export function actionFailure(
  value: unknown,
  options?: Pick<ActionResultOptions, "errorIsSuccess">,
): { code?: string; message: string } | null {
  if (!isRecord(value)) return null;
  if (options?.errorIsSuccess?.(value)) return null;
  const code = textOrNull(value.code);
  const error = textOrNull(value.error);
  const reason = textOrNull(value.reason);
  if (value.ok === false) {
    return {
      ...(code ? { code } : {}),
      message: error ?? reason ?? "the tool refused this call",
    };
  }
  if (code) {
    return {
      code,
      message: error ?? reason ?? "the tool refused this call",
    };
  }
  if (error) {
    return { message: error };
  }
  return null;
}

const OPERATOR_TOOL_HINT =
  "The pod's operator seat does not allow this tool. Use the pod host CLI or ask the pod owner for a credential that allows it.";

/** Format a thrown door error with its typed code when one is present. */
export function actionErrorText(err: unknown): string {
  if (err && typeof err === "object") {
    const code = "code" in err && typeof err.code === "string" && err.code.trim() ? err.code.trim() : null;
    const message =
      "message" in err && typeof err.message === "string" && err.message.trim() ? err.message.trim() : null;
    const operatorDenied = code === "E_OPERATOR_TOOL_DENIED" || code === "E_OPERATOR_INVALID";
    if (code && message) {
      const base = `refused — ${code}: ${message}`;
      return operatorDenied ? `${base}\n\n${OPERATOR_TOOL_HINT}` : base;
    }
    if (operatorDenied) return `refused — ${code}\n\n${OPERATOR_TOOL_HINT}`;
    if (message) return message;
  }
  return "The pod did not answer.";
}

/** Turn any pod answer into one plain result or typed refusal. The API client
 * already strips the JSON-RPC envelope, so keep the tool result intact. */
export function actionResult(raw: unknown, options: ActionResultOptions = {}): ActionResult {
  const value = raw;
  const emptyText = options.emptyText ?? options.successText ?? "The pod accepted the action and returned no details.";

  if (
    value === undefined ||
    value === null ||
    (isRecord(value) && Object.keys(value).length === 0) ||
    (Array.isArray(value) && value.length === 0)
  ) {
    return { text: emptyText, bad: false };
  }
  if (value === false) {
    return { text: options.notFoundText ?? "The pod did not find that item.", bad: true };
  }
  if (value === true) {
    return { text: options.successText ?? "The pod accepted the action.", bad: false };
  }
  const refusal = actionFailure(value, options);
  if (refusal) {
    const prefix = refusal.code ? `${refusal.code}: ` : "";
    return { text: `refused — ${prefix}${refusal.message}\n\n${pretty(value)}`, bad: true };
  }
  if (isRecord(value)) {
    for (const field of options.falseFields ?? []) {
      if (value[field] === false) {
        const reason = textOrNull(value.reason) ?? textOrNull(value.error) ?? `the pod reported ${field}: false`;
        return { text: `refused — ${reason}\n\n${pretty(value)}`, bad: true };
      }
    }
  }
  return { text: pretty(value), bad: false };
}
