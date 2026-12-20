import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { AppLink } from "../../frame/AppLink";
import { NotConnected, useDoorOpen, useOperatorSeat } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * Module: origins. Read-only views of where this pod came from:
 *   vant_boot_status     -> boot state and started layers
 *   vant_universe_status -> universe source and default-world fingerprint
 *   world_status         -> the current world session, if one is open
 *   vant_succession_info -> trust level, version, and previous brain
 * Snapshots, forks, and scenario records stay on the pod host.
 */

const INTRO =
  "See where this pod came from: how it booted, which universe it uses, its world session, and the brain it inherited.";

export interface BootStatus {
  initialized: boolean;
  taskId: string | null;
  layers: string[];
  error: string | null;
  uptime: number;
}

export interface UniverseStatus {
  source: string;
  world: string;
  fingerprint: string;
}

export type WorldStatus =
  | { open: false; reason: string }
  | {
      open: true;
      door: string | null;
      principal: string | null;
      cursor: number | null;
      turns: number;
      acts: number;
      refusals: number;
      connected: boolean;
    };

export interface SuccessionInfo {
  trustLevel: string;
  currentVersion: string | null;
  previousBrain: string | null;
}

type LoadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T; raw: unknown }
  | { s: "down"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function layerName(value: unknown): string | null {
  if (typeof value === "string") return text(value);
  if (isRecord(value)) return text(value.name) ?? text(value.layer);
  return null;
}

/** Read the real boot status answer. */
export function parseBootStatus(raw: unknown): BootStatus | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.initialized !== "boolean") return null;
  const layers = Array.isArray(raw.layers)
    ? raw.layers.map(layerName).filter((name): name is string => !!name)
    : [];
  return {
    initialized: raw.initialized,
    taskId: text(raw.taskId),
    layers,
    error: text(raw.error),
    uptime: numberOrNull(raw.uptime) ?? 0,
  };
}

/** Read the real universe status answer. */
export function parseUniverseStatus(raw: unknown): UniverseStatus | null {
  if (!isRecord(raw)) return null;
  const source = text(raw.universeSource);
  const world = text(raw.defaultWorld);
  const fingerprint = text(raw.fingerprint);
  if (!source || !world || !fingerprint) return null;
  return { source, world, fingerprint };
}

/** Read the real world status answer, including the honest no-session shape. */
export function parseWorldStatus(raw: unknown): WorldStatus | null {
  if (!isRecord(raw)) return null;
  if (raw.ok === false) {
    const reason = text(raw.reason);
    return reason ? { open: false, reason } : null;
  }
  if (raw.ok !== true) return null;
  return {
    open: true,
    door: text(raw.door),
    principal: text(raw.principal),
    cursor: numberOrNull(raw.cursor),
    turns: numberOrNull(raw.turns) ?? 0,
    acts: numberOrNull(raw.acts) ?? 0,
    refusals: numberOrNull(raw.refusals) ?? 0,
    connected: raw.connected === true,
  };
}

function previousBrainName(value: unknown): string | null {
  if (typeof value === "string") return text(value);
  if (isRecord(value)) return text(value.name) ?? text(value.id) ?? text(value.brain);
  return null;
}

/** Read the real succession answer. */
export function parseSuccessionInfo(raw: unknown): SuccessionInfo | null {
  if (!isRecord(raw)) return null;
  const trustLevel = text(raw.trustLevel);
  if (!trustLevel) return null;
  return {
    trustLevel,
    currentVersion: text(raw.currentVersion),
    previousBrain: previousBrainName(raw.previousBrain),
  };
}

/** Human duration for the boot uptime. */
export function formatUptime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const total = Math.floor(ms / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (seconds || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

function pretty(raw: unknown): string {
  try {
    const out = JSON.stringify(raw, null, 2);
    return out === undefined ? String(raw) : out;
  } catch {
    return String(raw);
  }
}

function answerError(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  return text(raw.error);
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function settle<T>(
  result: PromiseSettledResult<unknown>,
  parse: (raw: unknown) => T | null,
): LoadState<T> {
  if (result.status === "rejected") {
    return { s: "down", message: errorMessage(result.reason) };
  }
  const returnedError = answerError(result.value);
  if (returnedError) return { s: "down", message: returnedError };
  const data = parse(result.value);
  if (!data) {
    return { s: "down", message: "The pod sent an answer this page could not read." };
  }
  return { s: "ok", data, raw: result.value };
}

function Card({
  title,
  description,
  state,
  children,
}: {
  title: string;
  description: string;
  state: LoadState<unknown>;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">
        <Help text={description}>{title}</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">{description}</p>
      <div className="mt-3">
        {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
        {state.s === "down" ? (
          <p role="alert" className="text-sm text-ink-soft">
            {state.message}
          </p>
        ) : null}
        {state.s === "ok" ? children : null}
      </div>
      {state.s === "ok" ? (
        <details className="mt-3 text-[10px] text-ink-soft">
          <summary className="cursor-pointer">
            <Help text="Shows the complete pod answer as JSON.">Raw answer</Help>
          </summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
            {pretty(state.raw)}
          </pre>
        </details>
      ) : null}
    </section>
  );
}

function BootCard({ state }: { state: LoadState<BootStatus> }) {
  return (
    <Card
      title="Boot"
      description="The boot state and the layers that started for this process."
      state={state}
    >
      {state.s === "ok" ? (
        <div className="space-y-2 text-sm">
          <p>
            <span className="text-ink-soft"><Help text="Whether the pod's boot sequence reported completion.">State:</Help> </span>
            {state.data.initialized ? "Initialized" : "Not initialized"}
          </p>
          <p className="break-all">
            <span className="text-ink-soft"><Help text="The task id tied to this boot, when the pod reports one.">Task:</Help> </span>
            {state.data.taskId ?? "not reported"}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="How long the booted pod process has been up, as reported by the pod.">Uptime:</Help> </span>
            {formatUptime(state.data.uptime)}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="How many boot layers started for this process. The names are listed below when present.">Layers started:</Help> </span>
            {state.data.layers.length}
          </p>
          {state.data.layers.length > 0 ? (
            <p className="break-words text-xs text-ink-soft">
              {state.data.layers.join(", ")}
            </p>
          ) : null}
          {state.data.error ? (
            <p role="alert" className="break-words text-xs text-err">
              {state.data.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

function UniverseCard({ state }: { state: LoadState<UniverseStatus> }) {
  return (
    <Card
      title="Universe"
      description="The universe source and the default-world fingerprint."
      state={state}
    >
      {state.s === "ok" ? (
        <div className="space-y-2 text-sm">
          <p>
            <span className="text-ink-soft"><Help text="The universe source the pod uses for its default world.">Source:</Help> </span>
            {state.data.source}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="The name of the default world this pod boots into.">Default world:</Help> </span>
            {state.data.world}
          </p>
          <p className="break-all font-mono text-[10px] text-ink-soft">
            {state.data.fingerprint}
          </p>
        </div>
      ) : null}
    </Card>
  );
}

function WorldCard({ state }: { state: LoadState<WorldStatus> }) {
  return (
    <Card
      title="World session"
      description="The current world session, if one is open."
      state={state}
    >
      {state.s === "ok" && !state.data.open ? (
        <EmptyState
          title="No world session is open"
          detail={
            <p className="mt-1 text-ink-soft">
              Open one on the pod host with <span className="font-mono">vant world</span>.
            </p>
          }
        />
      ) : null}
      {state.s === "ok" && state.data.open ? (
        <div className="space-y-2 text-sm">
          <p>
            <span className="text-ink-soft"><Help text="The door or entry point recorded for the open world session.">Door:</Help> </span>
            <span className="break-all">{state.data.door ?? "not reported"}</span>
          </p>
          <p>
            <span className="text-ink-soft"><Help text="The identity the pod reports as the principal of this world session.">Principal:</Help> </span>
            {state.data.principal ?? "not reported"}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="The current step cursor of the world session, when one is reported.">Cursor:</Help> </span>
            {state.data.cursor ?? "not reported"}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="Turns taken, acts performed, and refusals recorded in this world session.">Turns:</Help> </span>
            {state.data.turns} · <span className="text-ink-soft">Acts: </span>
            {state.data.acts} · <span className="text-ink-soft">Refusals: </span>
            {state.data.refusals}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="Whether the world session still reports a live connection.">Connected:</Help> </span>
            {state.data.connected ? "Yes" : "No"}
          </p>
        </div>
      ) : null}
    </Card>
  );
}

function SuccessionCard({ state }: { state: LoadState<SuccessionInfo> }) {
  return (
    <Card
      title="Succession"
      description="The trust level, version, and previous brain recorded for this brain."
      state={state}
    >
      {state.s === "ok" ? (
        <div className="space-y-2 text-sm">
          <p>
            <span className="text-ink-soft"><Help text="The trust level succession recorded for this brain.">Trust level:</Help> </span>
            {state.data.trustLevel}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="The brain version reported by succession.">Version:</Help> </span>
            {state.data.currentVersion ?? "not reported"}
          </p>
          <p>
            <span className="text-ink-soft"><Help text="The name of the brain this one inherited from, when recorded.">Previous brain:</Help> </span>
            {state.data.previousBrain ?? "not reported"}
          </p>
        </div>
      ) : null}
    </Card>
  );
}

export default function Origins() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const [attempt, setAttempt] = useState(0);
  const [boot, setBoot] = useState<LoadState<BootStatus>>({ s: "loading" });
  const [universe, setUniverse] = useState<LoadState<UniverseStatus>>({ s: "loading" });
  const [world, setWorld] = useState<LoadState<WorldStatus>>({ s: "loading" });
  const [succession, setSuccession] = useState<LoadState<SuccessionInfo>>({ s: "loading" });

  useEffect(() => {
    if (!open || !operatorSeat) return;
    let alive = true;
    setBoot({ s: "loading" });
    setUniverse({ s: "loading" });
    setWorld({ s: "loading" });
    setSuccession({ s: "loading" });
    Promise.allSettled([
      exec("vant_boot_status", {}),
      exec("vant_universe_status", {}),
      exec("world_status", {}),
      exec("vant_succession_info", {}),
    ]).then(([bootResult, universeResult, worldResult, successionResult]) => {
      if (!alive) return;
      setBoot(settle(bootResult, parseBootStatus));
      setUniverse(settle(universeResult, parseUniverseStatus));
      setWorld(settle(worldResult, parseWorldStatus));
      setSuccession(settle(successionResult, parseSuccessionInfo));
    });
    return () => {
      alive = false;
    };
  }, [attempt, open, operatorSeat]);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows where this pod came from: boot state, universe source, world session, and succession record. Read-only.">Origins</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="No account is signed in yet. Sign in to see this pod's origins." />
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows where this pod came from: boot state, universe source, world session, and succession record. Read-only.">Origins</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Origins need admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view this pod's origin records. Sign in with
            an admin account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  const loading =
    boot.s === "loading" ||
    universe.s === "loading" ||
    world.s === "loading" ||
    succession.s === "loading";

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold"><Help text="Shows where this pod came from: boot state, universe source, world session, and succession record. Read-only.">Origins</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Reads boot, universe, world, and succession status again from the pod.">
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <p className="mt-3 text-xs text-ink-soft">
        Related: <AppLink to="/era">Eras</AppLink> ·{" "}
        <AppLink to="/brain">Brains</AppLink> · <AppLink to="/trust">Trust</AppLink> ·{" "}
        <AppLink to="/status">Status</AppLink>
      </p>

      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <BootCard state={boot} />
        <UniverseCard state={universe} />
        <WorldCard state={world} />
        <SuccessionCard state={succession} />
      </div>

      <p className="mt-4 text-xs text-ink-soft">
        Snapshots, forks, and scenario records stay on the pod host. Use{" "}
        <span className="font-mono">vant universe</span>,{" "}
        <span className="font-mono">vant scenario</span>, and{" "}
        <span className="font-mono">vant world</span> in a terminal.
      </p>
    </div>
  );
}
