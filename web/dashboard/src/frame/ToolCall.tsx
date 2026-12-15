import { useState } from "react";
import { exec, ApiError } from "../api";
import { refusalOf } from "../lib/status-result";

/**
 * The ONE tool-call panel (owner directive: no fakery, one shared
 * mechanism). Renders a real door-registered tool, calls exactly what
 * is typed, and shows the REAL pod result or the typed refusal - never
 * sample output.
 */
export interface ReturnedRefusalView {
  code: string | null;
  detail: string | null;
  retryAfterSeconds: number | null;
}

/** (round 122) text for a returned refusal panel entry; names the door's wait when it sent one. */
export function returnedRefusalText(refused: ReturnedRefusalView, result: unknown): string {
  const wait = refused.retryAfterSeconds !== null && refused.retryAfterSeconds >= 1
    ? ` (retry after ${Math.ceil(refused.retryAfterSeconds)}s)` : "";
  return `refused — ${refused.code ?? "no code"}${wait}: ${refused.detail ?? "the tool refused this call"}\n\n${JSON.stringify(result, null, 2)}`;
}

export function ToolCall({ name, description }: { name: string; description?: string }) {
  const [args, setArgs] = useState("{}");
  const [out, setOut] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const call = async () => {
    setBusy(true);
    try {
      const result = await exec(name, JSON.parse(args || "{}") as Record<string, unknown>);
      // (round 115) A returned refusal keeps HTTP 200 (decision, round 114).
      // Read the result shape so the panel shows the refusal, not a success.
      const refused = refusalOf(result);
      setOut(refused.refusal
        ? { text: returnedRefusalText(refused, result), bad: true }
        : { text: JSON.stringify(result, null, 2), bad: false });
    } catch (err) {
      const waitNote = err instanceof ApiError && typeof err.retryAfterSeconds === "number" && err.retryAfterSeconds >= 1
        ? `\nretry after ${Math.ceil(err.retryAfterSeconds)}s` : "";
      setOut({
        text: err instanceof SyntaxError
          ? "not valid JSON - this panel calls exactly what you type"
          : err instanceof ApiError
            ? err.message + waitNote
            : String(err),
        bad: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="mt-3 rounded-lg border border-line bg-surface p-3 text-sm">
      <summary className="cursor-pointer font-mono text-xs font-medium">{name}</summary>
      {description ? <p className="mt-1 text-xs text-ink-soft">{description}</p> : null}
      <textarea
        rows={3}
        value={args}
        onChange={(e) => setArgs(e.target.value)}
        spellCheck={false}
        className="mt-2 w-full rounded border border-line bg-paper p-2 font-mono text-xs"
      />
      <button
        onClick={call}
        disabled={busy}
        className="mt-2 rounded bg-accent px-2.5 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
      >
        {busy ? "Calling..." : "Call"}
      </button>
      {out ? (
        <pre
          className={`mt-2 overflow-auto rounded border p-3 font-mono text-xs ${out.bad ? "border-err/40" : "border-line"}`}
        >
          {out.text}
        </pre>
      ) : null}
    </details>
  );
}
