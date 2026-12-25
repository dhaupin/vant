import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: rules. Read-only view of the pod's rule settings plus a test form
 * that asks the pod how it judges one operation. Changing rules stays on the
 * pod host.
 */

const TOOLS = {
  list: "rules_list",
  evaluate: "rules_evaluate",
} as const;

const INTRO =
  "See the pod's rules and test how it judges one operation. This page does not change any rule.";

export interface RuleRow {
  name: string;
  detail: Record<string, unknown> | null;
}

export interface EvaluateResult {
  allowed: boolean;
  rule: string | null;
  reason: string | null;
  principal: string | null;
  raw: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    const inner = value.result;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asError(error: unknown): ApiError | { message: string; status?: number } {
  if (error instanceof ApiError) return error;
  return { message: error instanceof Error ? error.message : "The pod did not answer." };
}

function rowsFromList(value: unknown): RuleRow[] | null {
  const out: RuleRow[] = [];
  const seen = new Set<string>();
  const add = (name: string, detail: Record<string, unknown> | null) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, detail });
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const name = text(item);
        if (name) add(name, null);
        continue;
      }
      if (!isRecord(item)) continue;
      const name = text(item.name) ?? text(item.id);
      if (name) add(name, item);
    }
    return out;
  }
  if (isRecord(value)) {
    for (const [key, detail] of Object.entries(value)) {
      const name = text(key);
      if (!name) continue;
      add(name, isRecord(detail) ? detail : null);
    }
    return out;
  }
  return null;
}

/** Read `{ rules }` / a rule array / a name-keyed map without inventing rows. */
export function normalizeRules(raw: unknown): RuleRow[] | null {
  const value = unwrap(raw);
  if (Array.isArray(value)) return rowsFromList(value);
  if (!isRecord(value)) return null;
  if ("rules" in value) return rowsFromList(value.rules);
  if ("error" in value || "code" in value) return null;
  return rowsFromList(value);
}

/** The `rules_list` version field, when the pod sends one. */
export function readRulesVersion(raw: unknown): string | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const version = value.version;
  if (typeof version === "string" && version.trim()) return version.trim();
  if (typeof version === "number" && Number.isFinite(version)) return String(version);
  return null;
}

export type EvaluateArgs =
  | { ok: true; args: { operation: string; context?: Record<string, unknown> } }
  | { ok: false; error: string };

/** Build the evaluate call from the form. Context must be a JSON object. */
export function buildEvaluateArgs(operationInput: string, contextInput: string): EvaluateArgs {
  const operation = operationInput.trim();
  if (!operation) return { ok: false, error: "Enter an operation to test." };
  const rawContext = contextInput.trim();
  if (!rawContext) return { ok: true, args: { operation } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContext);
  } catch {
    return { ok: false, error: "Context must be valid JSON. Leave it blank when you have none." };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "Context must be a JSON object, for example {\"scope\":\"default\"}." };
  }
  return { ok: true, args: { operation, context: parsed } };
}

/** Read a rules_evaluate answer; null when the pod sent no allow/deny verdict. */
export function readEvaluateResult(raw: unknown): EvaluateResult | null {
  const value = unwrap(raw);
  if (!isRecord(value) || typeof value.allowed !== "boolean") return null;
  const ruleValue = value.rule;
  const rule =
    typeof ruleValue === "string"
      ? ruleValue
      : isRecord(ruleValue) && typeof ruleValue.id === "string"
        ? ruleValue.id
        : null;
  return {
    allowed: value.allowed,
    rule,
    reason: text(value.reason),
    principal: text(value.principal),
    raw: value,
  };
}

/** Plain words for a rule detail object, using only fields the pod sent. */
export function ruleSummary(detail: Record<string, unknown> | null): string | null {
  if (!detail) return null;
  const parts: string[] = [];
  const reason = text(detail.reason);
  if (reason) parts.push(`Reason: ${reason}`);
  const updated = detail.updated;
  if (typeof updated === "number" && Number.isFinite(updated) && updated > 0) {
    parts.push(`Updated: ${formatWhen(updated)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatWhen(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    try {
      return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
    } catch {
      return String(value);
    }
  }
  const asText = text(value);
  return asText ?? "not reported";
}

function RuleCard({ rule }: { rule: RuleRow }) {
  const summary = ruleSummary(rule.detail);
  return (
    <li className="min-w-0 rounded-lg border border-line bg-surface p-3 text-sm" data-testid="rule-row">
      <p className="break-all font-mono text-xs font-medium">{rule.name}</p>
      {summary ? <p className="mt-1 break-words text-xs text-ink-soft">{summary}</p> : null}
      {rule.detail ? (
        <details className="mt-2 min-w-0 text-[10px] text-ink-soft">
          <summary className="cursor-pointer">Details</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
            {JSON.stringify(rule.detail, null, 2)}
          </pre>
        </details>
      ) : (
        <p className="mt-1 text-xs text-ink-soft">
          The pod listed this rule name without its settings.
        </p>
      )}
    </li>
  );
}

function EvaluateForm({ enabled }: { enabled: boolean }) {
  const [operation, setOperation] = useState("");
  const [context, setContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [result, setResult] = useState<EvaluateResult | null>(null);
  const [requestError, setRequestError] = useState<{ message: string; status?: number } | null>(
    null,
  );

  const check = async () => {
    const built = buildEvaluateArgs(operation, context);
    if (!built.ok) {
      setFormError(built.error);
      setResult(null);
      setRequestError(null);
      return;
    }
    setFormError(null);
    setBusy(true);
    setResult(null);
    setRequestError(null);
    try {
      const raw = await exec(TOOLS.evaluate, built.args);
      const parsed = readEvaluateResult(raw);
      if (!parsed) {
        setRequestError({ message: "The pod sent an answer this page could not read." });
      } else {
        setResult(parsed);
      }
    } catch (err) {
      const mapped = asError(err);
      setRequestError(
        mapped instanceof ApiError
          ? { message: mapped.message, status: mapped.status }
          : mapped,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 min-w-0" data-testid="rules-evaluate">
      <h2 className="text-base font-semibold">
        <Help text="Ask the pod how it judges one operation name and optional context. This check does not change any rule; the pod returns its allow or deny verdict with the matched rule.">
          Test an operation
        </Help>
      </h2>
      <p className="mt-0.5 text-xs text-ink-soft">
        Ask the pod how it judges one operation. This check does not change any rule.
      </p>
      {!enabled ? (
        <p className="mt-2 text-sm text-ink-soft">This pod does not offer a rule check.</p>
      ) : (
        <>
          <div className="mt-3 grid gap-2">
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Operation</>}
              help="The operation name to test, for example read or exec. Enter the same name the pod would see for a real call."
            >
              <input
                value={operation}
                onChange={(e) => setOperation(e.target.value)}
                placeholder="e.g. read"
                spellCheck={false}
                className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1.5 font-mono text-sm text-ink"
              />
            </FieldLabel>
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Context (optional JSON object)</>}
              help="Optional JSON object with extra context for the rule check, such as a scope. Leave it blank when the operation has no context."
            >
              <textarea
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder='e.g. {"scope":"default"}'
                rows={3}
                spellCheck={false}
                className="mt-1 w-full min-w-0 rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs text-ink"
              />
            </FieldLabel>
          </div>
          {formError ? (
            <p role="alert" className="mt-2 break-words text-sm text-err">
              {formError}
            </p>
          ) : null}
          <Help text="Send the test to the pod's rule check. No rule changes and nothing is saved. The result names the matched rule and reason.">
            <button
              type="button"
              onClick={() => void check()}
              disabled={busy || !operation.trim()}
              className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? "Checking…" : "Check operation"}
            </button>
          </Help>
          {requestError ? (
            <div className="mt-3">
              <Refusal error={requestError} />
            </div>
          ) : null}
          {result ? (
            <div
              className="mt-3 min-w-0 rounded-md border border-line bg-surface p-3 text-sm"
              data-testid="rules-evaluate-result"
            >
              <p className="font-medium">{result.allowed ? "Allowed" : "Not allowed"}</p>
              <p className="mt-1 break-words text-xs text-ink-soft">
                Matched rule: {result.rule ?? "none"}
              </p>
              <p className="mt-1 break-words text-xs text-ink-soft">
                Reason: {result.reason ?? "none reported"}
              </p>
              {result.principal ? (
                <p className="mt-1 break-words text-xs text-ink-soft">
                  Principal: {result.principal}
                </p>
              ) : null}
              <details className="mt-2 min-w-0 text-[10px] text-ink-soft">
                <summary className="cursor-pointer">Raw answer</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                  {JSON.stringify(result.raw, null, 2)}
                </pre>
              </details>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

type RulesLoad =
  | { s: "loading" }
  | { s: "ok"; rules: RuleRow[]; version: string | null }
  | { s: "down"; error: ApiError | { message: string; status?: number } };

function RulesBody({ caps }: { caps: string[] }) {
  const has = (name: string) => caps.includes(name);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<RulesLoad>({ s: "loading" });

  useEffect(() => {
    let alive = true;
    if (!has(TOOLS.list)) {
      setLoad({ s: "down", error: { message: "This pod does not offer a rule list." } });
      return () => {
        alive = false;
      };
    }
    setLoad({ s: "loading" });
    exec(TOOLS.list, {})
      .then((raw) => {
        if (!alive) return;
        const rules = normalizeRules(raw);
        if (rules === null) {
          setLoad({ s: "down", error: { message: "The pod sent a rule list this page could not read." } });
          return;
        }
        setLoad({ s: "ok", rules, version: readRulesVersion(raw) });
      })
      .catch((err: unknown) => {
        if (alive) setLoad({ s: "down", error: asError(err) });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const refresh = () => setAttempt((n) => n + 1);

  return (
    <div className="min-w-0">
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Read the rule list again from the pod. It changes no rule.">
          <button
            type="button"
            onClick={refresh}
            disabled={load.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {load.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <section className="mt-6 min-w-0" data-testid="rules-list">
        <h2 className="text-base font-semibold">
          <Help text="The rules the pod reports, with each rule's settings when the pod sends them. An empty list means the pod uses its built-in check.">
            Rules on this pod
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Rule names and settings as the pod reports them.
        </p>
        {load.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}
        {load.s === "down" ? (
          <div className="mt-3">
            <Refusal error={load.error} onRetry={refresh} />
          </div>
        ) : null}
        {load.s === "ok" && load.rules.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="No custom rules are set"
              detail={
                <p className="mt-1 text-ink-soft">
                  The pod uses its built-in check: it refuses operations whose name contains
                  shell, exec, cmd, system, fork, or run, except a short reviewed allowlist.
                </p>
              }
            />
          </div>
        ) : null}
        {load.s === "ok" && load.rules.length > 0 ? (
          <>
            <p className="mt-3 text-xs text-ink-soft">
              {load.rules.length} rule{load.rules.length === 1 ? "" : "s"}
              {load.version ? ` · version ${load.version}` : ""}
            </p>
            <ul className="mt-2 space-y-2">
              {load.rules.map((rule) => (
                <RuleCard key={rule.name} rule={rule} />
              ))}
            </ul>
          </>
        ) : null}
      </section>

      <EvaluateForm enabled={has(TOOLS.evaluate)} />

      <section className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="Adding or removing rules stays on the pod host. This page only reads and tests rules.">
            Changes stay on the pod host
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          This page only reads and tests rules. Adding or removing rules stays with
          the pod host tools.
        </p>
      </section>
    </div>
  );
}

export default function Rules() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see rules." />
        </div>
      </div>
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing rules needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read or test the pod&apos;s rules. Sign in with
            an admin account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }
  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    if (error.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so rules cannot be shown." />
          </div>
        </div>
      );
    }
    return (
      <div>
        <div className="mt-4">
          <Refusal error={error} onRetry={() => toolsQ.refetch()} />
        </div>
      </div>
    );
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={4} />
        </div>
      </div>
    );
  }

  const caps = (toolsQ.data?.tools ?? [])
    .filter(
      (tool): tool is { name: string } =>
        typeof tool.name === "string" &&
        tool.allowed !== false &&
        (tool.name === TOOLS.list || tool.name === TOOLS.evaluate),
    )
    .map((tool) => tool.name);
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Rules decide whether the pod allows an operation. This page reads the rules and lets you test one operation; it never changes a rule.">Rules</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This account cannot use the pod's rules tools. Use the pod host tools instead." />
        </div>
      </div>
    );
  }

  return <RulesBody caps={caps} />;
}
