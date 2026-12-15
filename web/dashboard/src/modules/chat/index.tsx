import { useEffect, useRef, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { useEvents } from "../../frame/events";

/**
 * Module: chat (catalog #8, P2 depth). Wired to the door's REAL msg set
 * (schemas probed live 2026-10-15):
 *   msg_send   { channel, content, from? }  -> true
 *   msg_list   { channel, limit? }          -> [{ from, content, timestamp }]
 *   msg_subscribe { channel, handler? }
 * Channel ownership rides the door's claim-once stamp (pass 214): a
 * foreign scoped channel answers the typed E_TENANT_CHANNEL refusal and
 * this console renders it verbatim — never a fake success.
 */

interface Msg {
  from?: string;
  content?: string;
  timestamp?: number;
}

const CHANNELS_KEY = "bolete-channels"; // non-sensitive: channel NAMES the user visited

function summarizeMessageEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    const from = typeof r.from === "string" ? r.from : "";
    const content = typeof r.content === "string" ? r.content : "";
    if (from || content) return [from, content].filter(Boolean).join(": ").slice(0, 160);
    return JSON.stringify(r).slice(0, 160);
  }
  return String(raw ?? "");
}

function visitedChannels(): string[] {
  try {
    const raw = localStorage.getItem(CHANNELS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
    return Array.isArray(arr) ? arr.filter((c): c is string => typeof c === "string").slice(0, 20) : [];
  } catch {
    return [];
  }
}

function rememberChannel(c: string) {
  try {
    const set = new Set(visitedChannels());
    set.add(c);
    localStorage.setItem(CHANNELS_KEY, JSON.stringify([...set]));
  } catch { /* private mode: session-only */ }
}

export default function Chat() {
  const fan = useEvents();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "msg_") : [];

  const [channels, setChannels] = useState<string[]>(() => visitedChannels());
  const [active, setActive] = useState<string>(visitedChannels()[0] ?? "");

  const hasSet = caps.some((c) => c.name === "msg_send") && caps.some((c) => c.name === "msg_list");

  const openChannel = (c: string) => {
    rememberChannel(c);
    setChannels(visitedChannels());
    setActive(c);
  };

  return (
    <div>
      <h1 className="text-lg font-semibold">Chat</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Talk with your crew in pod channels. If a channel belongs to another
        workspace, the pod blocks it and this page shows why instead of
        messages.
      </p>

      {toolsQ.isPending ? (
        <p className="mt-4 text-sm text-ink-soft">Opening chat…</p>
      ) : null}
      {toolsQ.isError ? (
        (() => {
          const e = toolsQ.error as ApiError;
          return e.kind === "network"
            ? <NotConnected why="The dashboard cannot reach the pod, so channels cannot load." />
            : <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
        })()
      ) : null}
      {toolsQ.isSuccess && !hasSet ? (
        <NotConnected why="This account cannot send or read chat messages on this pod." />
      ) : null}

      {hasSet ? (
        <div className="mt-4 flex flex-col gap-4 sm:flex-row">
          <ChannelRail channels={channels} active={active} onOpen={openChannel} />
          <div className="min-w-0 flex-1">
            {active ? (
              <ChannelView channel={active} />
            ) : (
              <p className="text-sm text-ink-soft">
                Pick a channel, or enter a new name, to start.
              </p>
            )}
          </div>
        </div>
      ) : null}

      <p className="mt-6 text-xs font-semibold uppercase tracking-wider text-ink-soft">
        Live message activity
      </p>
      {fan.ring.filter((e) => e.family === "msg").length === 0 ? (
        <p className="mt-1 text-xs text-ink-soft">
          {fan.status === "live"
            ? "No messages yet. New messages will show here."
            : "Sign in or connect a pod seat in Settings to see live messages."}
        </p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {fan.ring
            .filter((e) => e.family === "msg")
            .slice(-20)
            .reverse()
            .map((e, i) => (
              <li key={`${e.at}-${i}`} className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs">
                <span className="font-mono text-accent">message</span>{" "}
                <span className="text-ink-soft">{summarizeMessageEvent(e.raw)}</span>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

function ChannelRail({ channels, active, onOpen }: { channels: string[]; active: string; onOpen: (c: string) => void }) {
  const [draft, setDraft] = useState("");
  const [nameError, setNameError] = useState("");
  const go = () => {
    const clean = draft.trim().replace(/\s+/g, "-").slice(0, 40);
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(clean)) {
      setNameError("Use letters, numbers, and dashes, and start with a letter or number.");
      return;
    }
    setNameError("");
    onOpen(clean);
    setDraft("");
  };
  return (
    <aside className="w-full shrink-0 rounded-lg border border-line bg-surface p-3 sm:w-52">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">Channels</p>
      <ul className="mt-2 space-y-0.5">
        {channels.map((c) => (
          <li key={c}>
            <button
              type="button"
              onClick={() => onOpen(c)}
              aria-current={c === active ? "true" : undefined}
              className={`w-full truncate rounded px-2 py-1 text-left text-sm ${c === active ? "bg-ink/10 font-medium" : "text-ink-soft hover:bg-ink/5"}`}
            >
              <span className="font-mono text-accent">#</span> {c}
            </button>
          </li>
        ))}
        {channels.length === 0 ? (
          <li className="px-2 text-xs text-ink-soft">
            No channels yet. Enter a name below to start one.
          </li>
        ) : null}
      </ul>
      <label className="mt-3 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        Open a channel
        <div className="mt-1 flex gap-1.5">
          <input
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (nameError) setNameError("");
            }}
            onKeyDown={(e) => { if (e.key === "Enter") go(); }}
            placeholder="Channel name"
            aria-label="New channel name"
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? "channel-name-error" : undefined}
            spellCheck={false}
            className="w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={go}
            disabled={!draft.trim()}
            className="shrink-0 rounded bg-accent px-2 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            Open
          </button>
        </div>
      </label>
      <p
        id="channel-name-error"
        role={nameError ? "alert" : undefined}
        className={`mt-1 text-[10px] ${nameError ? "text-err" : "text-ink-soft"}`}
      >
        {nameError || "Use letters, numbers, and dashes in a channel name."}
      </p>
    </aside>
  );
}

function ChannelView({ channel }: { channel: string }) {
  const [msgs, setMsgs] = useState<Msg[] | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "refused" | "empty">("loading");
  const [refusal, setRefusal] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  // the channel on screen NOW: a tail read that answers after the person
  // opened another channel must not paint its messages under the new name
  const shown = useRef(channel);
  shown.current = channel;

  const load = async () => {
    setState("loading");
    try {
      const r = (await exec("msg_list", { channel, limit: 50 })) as unknown;
      if (shown.current !== channel) return;
      const arr = Array.isArray(r) ? r as Msg[] : [];
      setMsgs(arr);
      setState(arr.length === 0 ? "empty" : "ok");
    } catch (err) {
      if (shown.current !== channel) return;
      if (err instanceof ApiError) {
        setRefusal(err.message);
      } else {
        setRefusal("The pod did not answer.");
      }
      setState("refused");
    }
  };

  useEffect(() => { void load(); }, [channel]);

  const send = async () => {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      await exec("msg_send", { channel, content, from: "dash-guest" });
      setDraft("");
      await load();
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "The message did not reach the pod.");
      setState("refused");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-mono text-sm font-medium">
          <span className="text-accent">#</span> {channel}
        </h2>
        <button
          type="button"
          onClick={load}
          className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink"
        >
          Refresh messages
        </button>
      </div>

      <div aria-live="polite">
        {state === "loading" ? (
          <p className="mt-3 text-xs text-ink-soft">Loading messages…</p>
        ) : null}
        {state === "refused" ? (
          <p role="alert" className="mt-3 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
            {refusal}
          </p>
        ) : null}
        {state === "empty" ? (
          <p className="mt-3 text-xs text-ink-soft">
            No messages in #{channel} yet. Say hello below.
          </p>
        ) : null}
        {state === "ok" && msgs ? (
          <ul className="mt-3 max-h-72 space-y-2 overflow-y-auto">
            {msgs.slice().reverse().map((m, i) => (
              <li key={m.timestamp ?? i} className="break-words rounded border border-line bg-paper px-3 py-1.5 text-sm">
                <span className="font-medium text-accent">{m.from ?? "unknown sender"}</span>{" "}
                <span>{m.content ?? ""}</span>
                <span className="ml-2 text-[10px] text-ink-soft">
                  {m.timestamp ? new Date(m.timestamp).toLocaleTimeString() : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="mt-3 flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void send(); }}
          placeholder={`Write a message in #${channel}`}
          aria-label={`Message in #${channel}`}
          className="w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={send}
          disabled={busy || !draft.trim()}
          className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Sending…" : "Send"}
        </button>
      </div>
    </div>
  );
}
