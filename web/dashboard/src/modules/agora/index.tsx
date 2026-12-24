import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import {
  failureOf,
  normalizeSelf,
  normalizeSyncStatus,
  type MeshSelf,
  type SyncStatusModel,
} from "../nodes";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: agora (/agora, prd-web.md C7).
 *
 * The crew-bus mesh surface: known nodes, reachability, last seen, sync state,
 * and the three remote actions (pull, push, vote). Every value comes from the
 * pod's real agora_nodes / agora_sync_status answers. Missing fields say "not
 * reported" instead of inventing state. Non-operator guests see only the
 * read-class sync surface; write-class node and action data stays gated.
 */

export interface AgoraPeer {
  key: string;
  name: string;
  id: string | null;
  url: string | null;
  status: string | null;
  reachable: boolean | null;
  lastSeen: string | null;
  pinned: boolean | null;
}

export interface AgoraAnalytics {
  knownNodes: number | null;
  peers: number | null;
  syncFreshness: string | null;
  voteTotals: number | null;
  pullActivity: string | null;
  pushActivity: string | null;
  pending: number | null;
  msgPending: number | null;
}

export type AgoraAction = "pull" | "push" | "vote";

export interface AgoraActionFields {
  node: string;
  topic: string;
  outcome: string;
  agentId: string;
}

type LoadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T }
  | { s: "absent"; tool: string }
  | { s: "refused"; tool: string }
  | { s: "locked" }
  | { s: "down"; err: unknown };

const AGORA_ACTION_TOOLS: Record<AgoraAction, string> = {
  pull: "agora_pull",
  push: "agora_push",
  vote: "agora_vote",
};

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function timeText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
  }
  return strOrNull(value);
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    const text = timeText(value);
    if (text) return text;
  }
  return null;
}

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function activityText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    const text = strOrNull(value);
    if (text) return text;
  }
  return null;
}

function rawRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/** Read peer rows from agora_nodes, keeping only fields the pod reported. */
export function normalizeAgoraPeers(raw: unknown): AgoraPeer[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { peers?: unknown }).peers)
      ? (raw as { peers: unknown[] }).peers
      : [];
  const out: AgoraPeer[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    let peer: AgoraPeer | null = null;
    if (typeof item === "string") {
      const name = strOrNull(item);
      if (name) {
        peer = {
          key: `${name}|`,
          name,
          id: null,
          url: null,
          status: null,
          reachable: null,
          lastSeen: null,
          pinned: null,
        };
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const r = item as Record<string, unknown>;
      const url = strOrNull(r.url);
      const id = strOrNull(r.id);
      const name = strOrNull(r.name) ?? id ?? url;
      if (name) {
        peer = {
          key: `${name}|${url ?? ""}`,
          name,
          id,
          url,
          status: strOrNull(r.status),
          reachable: typeof r.reachable === "boolean" ? r.reachable : null,
          lastSeen: firstText(r.lastSeen),
          pinned: typeof r.pinned === "boolean" ? r.pinned : null,
        };
      }
    }
    if (!peer || seen.has(peer.key)) continue;
    seen.add(peer.key);
    out.push(peer);
  }
  return out;
}

/** Analytics values read from real fields; null means the pod did not report it. */
export function agoraAnalytics(nodesRaw: unknown, syncRaw: unknown): AgoraAnalytics {
  const nodes = rawRecord(nodesRaw);
  const sync = rawRecord(syncRaw);
  const peers = nodes ? normalizeAgoraPeers(nodes) : [];
  const self = nodes ? normalizeSelf(nodes) : null;
  const hasSelf = !!self && (!!self.name || !!self.agentId || self.configured || self.listening);
  const knownNodes = nodes ? peers.length + (hasSelf ? 1 : 0) : null;
  const syncModel = sync ? normalizeSyncStatus(sync) : null;
  return {
    knownNodes,
    peers: nodes ? peers.length : null,
    syncFreshness: sync ? firstText(sync.lastSyncAt) : null,
    voteTotals: firstNumber(sync?.totalVotes, sync?.voteTotals, nodes?.totalVotes),
    pullActivity: sync ? activityText(sync.pullCount, sync.lastPull) : null,
    pushActivity: sync ? activityText(sync.pushCount, sync.lastPush) : null,
    pending: syncModel?.pending ?? null,
    msgPending: syncModel?.msgPending ?? null,
  };
}

export function buildAgoraArgs(
  action: AgoraAction,
  fields: AgoraActionFields,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const node = fields.node.trim();
  const topic = fields.topic.trim();
  if (!node) return { ok: false, error: "Enter a peer node name." };
  if (!topic) return { ok: false, error: "Enter a topic." };
  if (action === "vote") {
    const outcome = fields.outcome.trim();
    if (!outcome) return { ok: false, error: "Enter a ballot outcome." };
    const args: Record<string, unknown> = { node, topic, outcome };
    const agentId = fields.agentId.trim();
    if (agentId) args.agentId = agentId;
    return { ok: true, args };
  }
  return { ok: true, args: { node, topic } };
}

export async function runAgoraAction(
  action: AgoraAction,
  fields: AgoraActionFields,
): Promise<ActionResult> {
  const built = buildAgoraArgs(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(AGORA_ACTION_TOOLS[action], built.args);
    return actionResult(raw, {
      falseFields: ["pulled", "pushed", "voted"],
      emptyText: "The pod accepted the action and returned no details.",
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

function peerReachability(peer: AgoraPeer): string {
  if (peer.reachable === true) return "Reachable";
  if (peer.reachable === false) return "Unreachable";
  if (peer.status) return peer.status;
  return "Not reported";
}

function peerTone(peer: AgoraPeer): "ok" | "bad" | "unknown" {
  const status = (peer.status ?? "").toLowerCase();
  if (peer.reachable === true || /^(alive|ok|up|online|reachable)$/.test(status)) return "ok";
  if (peer.reachable === false || /^(dead|down|offline|unreachable|error)$/.test(status)) return "bad";
  return "unknown";
}

function AgoraNotice({ testId, title, detail }: { testId: string; title: string; detail: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid={testId}>
      <p className="font-medium">{title}</p>
      <p className="mt-1 text-ink-soft">{detail}</p>
    </div>
  );
}

function ErrorBlock({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError) {
    return <Refusal error={error} onRetry={onRetry} />;
  }
  const message =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : error instanceof Error
        ? error.message
        : String(error ?? "unknown error");
  return (
    <div role="alert" className="rounded-lg border border-err/40 bg-err/5 p-4 text-sm">
      <p className="font-medium text-err">Could not read this section</p>
      <p className="mt-1 text-ink-soft">{message}</p>
      {onRetry ? (
        <Help text="Read this section again from the pod.">
          <button
            type="button"
            onClick={onRetry}
            className="mt-3 rounded border border-line px-2 py-1 hover:bg-ink/5"
          >
            Try again
          </button>
        </Help>
      ) : null}
    </div>
  );
}

export function NodeMap({ self, peers }: { self: MeshSelf; peers: AgoraPeer[] }) {
  const hasSelf = !!self.name || !!self.agentId || self.configured || self.listening;
  if (!hasSelf && peers.length === 0) {
    return (
      <EmptyState
        title="No nodes reported"
        detail={
          <p className="mt-1 text-ink-soft">
            The pod returned no crew-bus identity or peers.
          </p>
        }
      />
    );
  }
  const positions = peers.map((_, index) => {
    const angle = (2 * Math.PI * index) / Math.max(1, peers.length) - Math.PI / 2;
    return {
      x: 160 + 105 * Math.cos(angle),
      y: 110 + 75 * Math.sin(angle),
    };
  });
  return (
    <div data-testid="agora-node-map">
      <div className="rounded-lg border border-line bg-surface p-3">
        <svg viewBox="0 0 320 220" role="img" aria-label="Agora node map" className="h-auto w-full">
          {peers.map((peer, index) => (
            <line
              key={`line-${peer.key}`}
              x1="160"
              y1="110"
              x2={positions[index].x}
              y2={positions[index].y}
              stroke="#c9c1b6"
              strokeWidth="1"
            />
          ))}
          {hasSelf ? (
            <g>
              <circle cx="160" cy="110" r="20" fill="#6d6152" />
              <text x="160" y="114" textAnchor="middle" fontSize="9" fill="#fff">
                {(self.name ?? "this node").slice(0, 14)}
              </text>
            </g>
          ) : null}
          {peers.map((peer, index) => {
            const tone = peerTone(peer);
            const fill = tone === "ok" ? "#4f7a52" : tone === "bad" ? "#b04a3a" : "#8a8175";
            return (
              <g key={`node-${peer.key}`}>
                <circle cx={positions[index].x} cy={positions[index].y} r="16" fill={fill} />
                <text
                  x={positions[index].x}
                  y={positions[index].y + 3}
                  textAnchor="middle"
                  fontSize="8"
                  fill="#fff"
                >
                  {peer.name.slice(0, 12)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <ul className="mt-3 space-y-2" data-testid="agora-peer-list">
        {hasSelf ? (
          <li className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{self.name ?? "This node"}</span>
              <span className="rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-[10px] text-accent">
                this node
              </span>
            </div>
            <p className="mt-1 text-xs text-ink-soft">
              Agent ID: {self.agentId ?? "not reported"} ·{" "}
              {self.configured ? "configured" : "not configured"} ·{" "}
              {self.listening ? "listening" : "not listening"}
            </p>
          </li>
        ) : null}
        {peers.map((peer) => (
          <li key={peer.key} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{peer.name}</span>
              <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                {peerReachability(peer)}
              </span>
            </div>
            <p className="mt-1 break-all text-xs text-ink-soft">
              {peer.url ?? "address not reported"} · last seen: {peer.lastSeen ?? "not reported"}
              {peer.pinned === true ? " · pinned" : ""}
            </p>
          </li>
        ))}
      </ul>
      {peers.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">No peers reported by this node.</p>
      ) : null}
    </div>
  );
}

export function SyncPanel({ model }: { model: SyncStatusModel }) {
  return (
    <div data-testid="agora-sync-panel">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Fact label="Installed buses" help="Number of agora-sync buses installed on this pod." value={model.installedBuses ?? "not reported"} />
        <Fact label="Pending syncs" help="Sync pulls still waiting to finish." value={model.pending ?? "not reported"} />
        <Fact label="Messages pending" help="Crew-bus messages still waiting to be pushed." value={model.msgPending ?? "not reported"} />
        <Fact label="Buses reported" help="Number of bus rows in this answer." value={model.buses.length} />
      </div>
      {model.buses.length === 0 ? (
        <div className="mt-3">
          <EmptyState
            title="No sync buses reported"
            detail={
              <p className="mt-1 text-ink-soft">
                The pod returned no installed agora-sync buses.
              </p>
            }
          />
        </div>
      ) : (
        <ul className="mt-3 space-y-2" data-testid="agora-sync-buses">
          {model.buses.map((bus) => (
            <li key={bus.bus} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium">{bus.name ?? bus.bus}</span>
                <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                  {bus.configured ? "configured" : "not configured"} ·{" "}
                  {bus.listening ? "listening" : "not listening"}
                </span>
              </div>
              <p className="mt-1 text-xs text-ink-soft">
                Bus: {bus.bus} · Agent ID: {bus.agentId ?? "not reported"} · Peers:{" "}
                {bus.peers ?? "not reported"}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Fact({ label, value, help }: { label: string; value: string | number; help: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2">
      <Help text={help}>
        <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      </Help>
      <p className="mt-1 text-sm font-medium tabular-nums">{value}</p>
    </div>
  );
}

function ActionForm({
  action,
  title,
  description,
  buttonLabel,
  showOutcome = false,
  showAgentId = false,
}: {
  action: AgoraAction;
  title: string;
  description: string;
  buttonLabel: string;
  showOutcome?: boolean;
  showAgentId?: boolean;
}) {
  const [node, setNode] = useState("");
  const [topic, setTopic] = useState("");
  const [outcome, setOutcome] = useState("");
  const [agentId, setAgentId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  const fields: AgoraActionFields = { node, topic, outcome, agentId };
  const built = buildAgoraArgs(action, fields);
  const canSubmit = built.ok && !busy;

  const reset = () => {
    setConfirm(false);
    setOut(null);
  };

  const submit = async () => {
    if (!canSubmit) return;
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runAgoraAction(action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section
      className="rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid={`agora-action-${action}`}
    >
      <Help text={description}>
        <h3 className="text-sm font-semibold">{title}</h3>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">{description}</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <FieldLabel
          className="block text-xs font-medium text-ink-soft"
          label={<><span>Peer node</span></>}
          help="Name of the peer node to contact on the crew bus. Required."
        >
          <input
            value={node}
            onChange={(e) => {
              setNode(e.target.value);
              reset();
            }}
            placeholder="peer node name"
            spellCheck={false}
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="block text-xs font-medium text-ink-soft"
          label={<><span>Topic</span></>}
          help="Consensus topic to pull, push, or vote on. Required."
        >
          <input
            value={topic}
            onChange={(e) => {
              setTopic(e.target.value);
              reset();
            }}
            placeholder="consensus topic"
            spellCheck={false}
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm text-ink"
          />
        </FieldLabel>
        {showOutcome ? (
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<><span>Ballot outcome</span></>}
            help="The ballot choice to cast, such as yes or no. Required."
          >
            <input
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value);
                reset();
              }}
              placeholder="yes"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm text-ink"
            />
          </FieldLabel>
        ) : null}
        {showAgentId ? (
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<><span>Agent ID (optional)</span></>}
            help="Agent that casts the ballot. Optional; leave empty to use this node's agent."
          >
            <input
              value={agentId}
              onChange={(e) => {
                setAgentId(e.target.value);
                reset();
              }}
              placeholder="defaults to this node's agent"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm text-ink"
            />
          </FieldLabel>
        ) : null}
      </div>
      {!built.ok && (node.trim() || topic.trim() || (showOutcome && outcome.trim())) ? (
        <p className="mt-2 text-xs text-ink-soft">{built.error}</p>
      ) : null}
      <Help text={confirm ? `Send agora_${action} now. The pod checks the request and shows its answer.` : `First click checks the fields and asks for confirmation. The next click runs the ${buttonLabel}.`}>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!canSubmit}
          className="mt-3 rounded bg-accent px-3 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : confirm ? `Confirm ${buttonLabel}` : `Review ${buttonLabel}`}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
            out.bad ? "border-err/40 text-err" : "border-line"
          }`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}

export default function Agora() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [attempt, setAttempt] = useState(0);
  const [nodesState, setNodesState] = useState<LoadState<{ self: MeshSelf; peers: AgoraPeer[] }>>({
    s: "loading",
  });
  const [syncState, setSyncState] = useState<LoadState<{ model: SyncStatusModel; raw: unknown }>>({
    s: "loading",
  });

  const catalog = toolsQ.isSuccess
    ? (toolsQ.data?.tools ?? []).filter((t) => typeof t.name === "string")
    : [];
  const offered = catalog.filter((t) => t.allowed !== false);
  const usable = (name: string): boolean =>
    offered.some((t) => t.name === name && (operatorSeat || t.guestClass === "read"));
  const nodeTool = catalog.find((t) => t.name === "agora_nodes");
  const syncTool = catalog.find((t) => t.name === "agora_sync_status");
  const canNodes = usable("agora_nodes");
  const canSync = usable("agora_sync_status");
  const canPull = operatorSeat && usable("agora_pull");
  const canPush = operatorSeat && usable("agora_push");
  const canVote = operatorSeat && usable("agora_vote");
  const nodesLocked =
    !!nodeTool && nodeTool.allowed !== false && !operatorSeat && nodeTool.guestClass !== "read";
  const syncLocked =
    !!syncTool && syncTool.allowed !== false && !operatorSeat && syncTool.guestClass !== "read";
  const nodesRefused = !!nodeTool && nodeTool.allowed === false;
  const syncRefused = !!syncTool && syncTool.allowed === false;
  const actionTools = catalog.filter(
    (t) => t.name === "agora_pull" || t.name === "agora_push" || t.name === "agora_vote",
  );
  const actionOffered = actionTools.filter((t) => t.allowed !== false);
  const actionLocked = !operatorSeat && actionOffered.length > 0;
  const actionRefused = actionTools.length > 0 && actionOffered.length === 0;

  useEffect(() => {
    if (!toolsQ.isSuccess) return;
    let alive = true;
    if (!canNodes) {
      setNodesState(
        nodesRefused
          ? { s: "refused", tool: "agora_nodes" }
          : nodesLocked
            ? { s: "locked" }
            : { s: "absent", tool: "agora_nodes" },
      );
      return () => {
        alive = false;
      };
    }
    setNodesState({ s: "loading" });
    exec("agora_nodes", {})
      .then((raw) => {
        if (!alive) return;
        const fail = failureOf(raw);
        if (fail) {
          setNodesState({ s: "down", err: fail });
          return;
        }
        const obj = rawRecord(raw);
        if (!obj || !obj.self || typeof obj.self !== "object" || !Array.isArray(obj.peers)) {
          setNodesState({
            s: "down",
            err: { message: "The pod sent crew bus data in an unexpected shape." },
          });
          return;
        }
        setNodesState({
          s: "ok",
          data: { self: normalizeSelf(raw), peers: normalizeAgoraPeers(raw) },
        });
      })
      .catch((err: unknown) => {
        if (alive) setNodesState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [toolsQ.isSuccess, canNodes, nodesLocked, nodesRefused, attempt]);

  useEffect(() => {
    if (!toolsQ.isSuccess) return;
    let alive = true;
    if (!canSync) {
      setSyncState(
        syncRefused
          ? { s: "refused", tool: "agora_sync_status" }
          : syncLocked
            ? { s: "locked" }
            : { s: "absent", tool: "agora_sync_status" },
      );
      return () => {
        alive = false;
      };
    }
    setSyncState({ s: "loading" });
    exec("agora_sync_status", {})
      .then((raw) => {
        if (!alive) return;
        const fail = failureOf(raw);
        if (fail) {
          setSyncState({ s: "down", err: fail });
          return;
        }
        const obj = rawRecord(raw);
        if (!obj || !Array.isArray(obj.buses)) {
          setSyncState({
            s: "down",
            err: { message: "The pod sent sync data in an unexpected shape." },
          });
          return;
        }
        setSyncState({ s: "ok", data: { model: normalizeSyncStatus(raw), raw } });
      })
      .catch((err: unknown) => {
        if (alive) setSyncState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [toolsQ.isSuccess, canSync, syncLocked, syncRefused, attempt]);

  const refresh = () => {
    void toolsQ.refetch();
    setAttempt((n) => n + 1);
  };

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to see the Agora mesh." />
    );
  }

  const header = (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <Help text="The crew-bus mesh this pod sees: known nodes, reachability, sync state, and remote pull, push, and vote actions.">
          <h1 className="text-lg font-semibold">Agora</h1>
        </Help>
        <p className="mt-1 text-sm text-ink-soft">
          The crew-bus mesh this pod sees: known nodes, reachability, sync state,
          and remote pull, push, and vote actions.
        </p>
      </div>
      <Help text="Read the mesh data and tool list again from the pod.">
        <button
          type="button"
          onClick={refresh}
          disabled={toolsQ.isPending || toolsQ.isFetching}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {toolsQ.isFetching ? "Refreshing…" : "Refresh"}
        </button>
      </Help>
    </div>
  );

  if (toolsQ.isPending) {
    return (
      <div>
        {header}
        <div className="mt-6">
          <PanelSkeleton rows={4} />
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div>
        {header}
        <div className="mt-4" data-testid="agora-tools-error">
          {error.kind === "network" ? (
            <NotConnected why="The dashboard cannot reach the pod, so the Agora mesh cannot load." />
          ) : (
            <Refusal error={error} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      </div>
    );
  }

  const nodesRaw = nodesState.s === "ok" ? nodesState.data : null;
  const syncRaw = syncState.s === "ok" ? syncState.data.raw : null;
  const analytics = agoraAnalytics(nodesRaw, syncRaw);

  return (
    <div>
      {header}

      <section className="mt-6" data-testid="agora-map">
        <Help text="Known nodes from the pod's crew-bus roster. Reachability and last seen stay as reported; missing fields say not reported.">
          <h2 className="text-sm font-semibold">Node map</h2>
        </Help>
        <p className="mt-1 text-xs text-ink-soft">
          Known nodes from the pod&apos;s crew-bus roster. Reachability and last
          seen stay as reported; missing fields say not reported.
        </p>
        <div className="mt-3">
          {nodesState.s === "loading" ? (
            nodesRefused ? (
              <AgoraNotice
                testId="agora-nodes-refusal"
                title="Node map is refused for this seat"
                detail="The pod refuses agora_nodes for this seat."
              />
            ) : nodesLocked ? (
              <AgoraNotice
                testId="agora-nodes-gate"
                title="Node map needs an operator seat"
                detail="Reading the crew-bus roster is a write-class action. Sign in with an admin account and bind an operator seat in Settings to view it."
              />
            ) : (
              <PanelSkeleton rows={3} />
            )
          ) : nodesState.s === "locked" ? (
            <AgoraNotice
              testId="agora-nodes-gate"
              title="Node map needs an operator seat"
              detail="Reading the crew-bus roster is a write-class action. Sign in with an admin account and bind an operator seat in Settings to view it."
            />
          ) : nodesState.s === "refused" ? (
            <AgoraNotice
              testId="agora-nodes-refusal"
              title="Node map is refused for this seat"
              detail={`The pod refuses ${nodesState.tool} for this seat.`}
            />
          ) : nodesState.s === "absent" ? (
            <EmptyState
              title="Crew bus roster is not available"
              detail={
                <p className="mt-1 text-ink-soft">
                  This pod does not offer the crew bus action ({nodesState.tool}).
                </p>
              }
            />
          ) : nodesState.s === "down" ? (
            <ErrorBlock error={nodesState.err} onRetry={refresh} />
          ) : (
            <NodeMap self={nodesState.data.self} peers={nodesState.data.peers} />
          )}
        </div>
      </section>

      <section className="mt-6" data-testid="agora-sync">
        <Help text="Installed agora-sync buses and pending round-trips from the pod. Reading this may need an operator seat.">
          <h2 className="text-sm font-semibold">Sync state</h2>
        </Help>
        <p className="mt-1 text-xs text-ink-soft">
          Installed agora-sync buses and pending round-trips from the pod.
        </p>
        <div className="mt-3">
          {syncState.s === "loading" ? (
            syncRefused ? (
              <AgoraNotice
                testId="agora-sync-refusal"
                title="Sync state is refused for this seat"
                detail="The pod refuses agora_sync_status for this seat."
              />
            ) : syncLocked ? (
              <AgoraNotice
                testId="agora-sync-gate"
                title="Sync state needs an operator seat"
                detail="Reading agora-sync status is a write-class action for this seat."
              />
            ) : (
              <PanelSkeleton rows={3} />
            )
          ) : syncState.s === "locked" ? (
            <AgoraNotice
              testId="agora-sync-gate"
              title="Sync state needs an operator seat"
              detail="Reading agora-sync status is a write-class action for this seat."
            />
          ) : syncState.s === "refused" ? (
            <AgoraNotice
              testId="agora-sync-refusal"
              title="Sync state is refused for this seat"
              detail={`The pod refuses ${syncState.tool} for this seat.`}
            />
          ) : syncState.s === "absent" ? (
            <EmptyState
              title="Sync status is not available"
              detail={
                <p className="mt-1 text-ink-soft">
                  This pod does not offer the sync status action ({syncState.tool}).
                </p>
              }
            />
          ) : syncState.s === "down" ? (
            <ErrorBlock error={syncState.err} onRetry={refresh} />
          ) : (
            <SyncPanel model={syncState.data.model} />
          )}
        </div>
      </section>

      <section className="mt-6" data-testid="agora-analytics">
        <Help text="Counts and activity derived from the pod's answers. Missing fields stay not reported instead of zero.">
          <h2 className="text-sm font-semibold">Analytics</h2>
        </Help>
        <p className="mt-1 text-xs text-ink-soft">
          Counts and activity from the pod&apos;s answers. Missing fields stay not reported.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Fact
            label="Known nodes"
            help="Number of nodes the mesh answer names, including this pod."
            value={analytics.knownNodes ?? "Not reported"}
          />
          <Fact
            label="Sync freshness"
            help="How recent the sync status is, as reported by the pod."
            value={analytics.syncFreshness ?? "Not reported"}
          />
          <Fact
            label="Vote totals"
            help="Vote count reported by the mesh, or not reported."
            value={analytics.voteTotals ?? "Not reported"}
          />
          <Fact
            label="Pull / push activity"
            help="Remote pull and push activity reported by the pod."
            value={
              analytics.pullActivity || analytics.pushActivity
                ? `Pull: ${analytics.pullActivity ?? "not reported"} · Push: ${
                    analytics.pushActivity ?? "not reported"
                  }`
                : "Not reported"
            }
          />
        </div>
        {analytics.pending !== null || analytics.msgPending !== null ? (
          <p className="mt-2 text-xs text-ink-soft">
            Pending syncs: {analytics.pending ?? "not reported"} · Messages pending:{" "}
            {analytics.msgPending ?? "not reported"}
          </p>
        ) : null}
      </section>

      <section className="mt-6" data-testid="agora-actions">
        <Help text="Remote pull, push, and vote over the signed crew bus. These actions need an operator seat and each asks for review before it runs.">
          <h2 className="text-sm font-semibold">Agora actions</h2>
        </Help>
        <p className="mt-1 text-xs text-ink-soft">
          Remote pull, push, and vote over the signed crew bus. Each action asks
          for review before it runs.
        </p>
        {actionLocked ? (
          <div className="mt-3">
            <AgoraNotice
              testId="agora-operator-gate"
              title="Agora actions need an operator seat"
              detail="Pull, push, and vote are write-class actions. Sign in with an admin account and bind an operator seat in Settings to use them."
            />
          </div>
        ) : null}
        {actionRefused ? (
          <div className="mt-3">
            <AgoraNotice
              testId="agora-actions-refusal"
              title="Agora actions are refused for this seat"
              detail="The pod refuses agora_pull, agora_push, and agora_vote for this seat."
            />
          </div>
        ) : null}
        <div className="mt-3 grid gap-3">
          {canPull ? (
            <ActionForm
              action="pull"
              title="Pull a topic"
              description="Ask a peer for a topic ledger and merge it locally."
              buttonLabel="pull"
            />
          ) : null}
          {canPush ? (
            <ActionForm
              action="push"
              title="Push a topic"
              description="Send a local topic ledger to a peer."
              buttonLabel="push"
            />
          ) : null}
          {canVote ? (
            <ActionForm
              action="vote"
              title="Vote on a peer topic"
              description="Cast a ballot on a peer node's consensus topic."
              buttonLabel="vote"
              showOutcome
              showAgentId
            />
          ) : null}
          {!canPull && !canPush && !canVote && !actionLocked && !actionRefused ? (
            <EmptyState
              title="No Agora actions available"
              detail={
                <p className="mt-1 text-ink-soft">
                  This pod does not offer agora_pull, agora_push, or agora_vote to
                  this seat.
                </p>
              }
            />
          ) : null}
        </div>
      </section>
    </div>
  );
}
