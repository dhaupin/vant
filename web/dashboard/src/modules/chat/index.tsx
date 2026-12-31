import { useEffect, useRef, useState } from "react";
import { exec, ApiError } from "../../api";
import { actionErrorText, actionFailure, actionResult } from "../../lib/action-result";
import { Refusal } from "../../frame/Refusal";
import { AppLink } from "../../frame/AppLink";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";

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

export interface Msg {
  from?: string;
  content?: string;
  timestamp?: number;
}

export const TAIL_INTERVAL_MS = 5000;

/** Normalize a typed channel name; keep the old form's exact refusal text. */
export function parseChannelName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const clean = raw.trim().replace(/\s+/g, "-").slice(0, 40);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(clean)) {
    return { ok: false, error: "Use letters, numbers, and dashes, and start with a letter or number." };
  }
  return { ok: true, name: clean };
}

/** Read a msg_list answer without inventing messages. */
export function readMessages(raw: unknown): Msg[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Msg => !!item && typeof item === "object");
}

/** Read one msg_list answer and keep a returned refusal typed, never empty. */
export function readMessageList(raw: unknown): { ok: true; messages: Msg[] } | { ok: false; text: string } {
  const failure = actionFailure(raw);
  if (failure) {
    return {
      ok: false,
      text: `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}`,
    };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, text: "The pod sent a message list this page could not read." };
  }
  return { ok: true, messages: readMessages(raw) };
}

/** A returned msg_send refusal, or null when the message was accepted. */
export function messageSendFailure(raw: unknown): string | null {
  const result = actionResult(raw, { successText: "Message sent.", falseFields: ["sent"] });
  return result.bad ? result.text : null;
}

const CHANNELS_KEY = "bolete-channels"; // non-sensitive: channel NAMES the user visited

function visitedChannels(): string[] {
  try {
    const raw = localStorage.getItem(CHANNELS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      if (typeof item !== "string" || seen.has(item)) continue;
      // the browser store can be edited outside this page: keep only names
      // that already satisfy the channel-name rule exactly
      const parsed = parseChannelName(item);
      if (!parsed.ok || parsed.name !== item) continue;
      seen.add(item);
      out.push(item);
      if (out.length === 20) break;
    }
    return out;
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
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "msg_").filter((cap) => cap.allowed !== false)
    : [];

  const [channels, setChannels] = useState<string[]>(() => visitedChannels());
  const [active, setActive] = useState<string>(visitedChannels()[0] ?? "");

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use chat." />
    );
  }

  const hasList = caps.some((c) => c.name === "msg_list" && (operatorSeat || c.guestClass === "read"));
  const hasSend = operatorSeat && caps.some((c) => c.name === "msg_send");

  const openChannel = (c: string) => {
    rememberChannel(c);
    setChannels(visitedChannels());
    setActive(c);
  };

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Chat reads and sends messages in pod channels with msg_list and msg_send. A channel owned by another workspace is refused by the pod and the refusal appears here.">Chat</Help>
      </h1>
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
      {toolsQ.isSuccess && !hasList ? (
        <NotConnected why="This account cannot read chat messages on this pod." />
      ) : null}
      {toolsQ.isSuccess && hasList && !hasSend ? (
        <p className="mt-4 text-xs text-ink-soft">
          Sending messages needs an operator seat. You can read messages and use Tail.
        </p>
      ) : null}

      {hasList ? (
        <div className="mt-4 flex flex-col gap-4 sm:flex-row">
          <ChannelRail channels={channels} active={active} onOpen={openChannel} />
          <div className="min-w-0 flex-1">
            {active ? (
              <ChannelView key={active} channel={active} canSend={hasSend} />
            ) : (
              <p className="text-sm text-ink-soft">
                Pick a channel, or enter a new name, to start.
              </p>
            )}
          </div>
        </div>
      ) : null}

      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/workbench">Workbench</AppLink> keeps the task tree, run logs, and session
        events the pod itself emits beside this chat. <AppLink to="/work">Work</AppLink> assigns work to agents.
      </p>
    </div>
  );
}

function ChannelRail({ channels, active, onOpen }: { channels: string[]; active: string; onOpen: (c: string) => void }) {
  const [draft, setDraft] = useState("");
  const [nameError, setNameError] = useState("");
  const go = () => {
    const parsed = parseChannelName(draft);
    if (!parsed.ok) {
      setNameError(parsed.error);
      return;
    }
    setNameError("");
    onOpen(parsed.name);
    setDraft("");
  };
  return (
    <aside className="w-full shrink-0 rounded-lg border border-line bg-surface p-3 sm:w-52">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        <Help text="Channels you opened are saved in this browser only as names. Pick one to read its messages, or open a new name below.">Channels</Help>
      </p>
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
      <div className="mt-3 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        <Help text="Enter a channel name using letters, numbers, and dashes. Opening a channel does not create it on the pod; the first message or read reaches the pod.">Open a channel</Help>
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
          <Help text="Opens this channel name in the reader. The pod still decides whether your seat can read it.">
            <button
              type="button"
              onClick={go}
              disabled={!draft.trim()}
              className="shrink-0 rounded bg-accent px-2 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              Open
            </button>
          </Help>
        </div>
      </div>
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

function ChannelView({ channel, canSend }: { channel: string; canSend: boolean }) {
  const [msgs, setMsgs] = useState<Msg[] | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "refused" | "empty">("loading");
  const [refusal, setRefusal] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [tail, setTail] = useState(false);
  const [tailNote, setTailNote] = useState("");
  const [sendError, setSendError] = useState("");
  // the channel on screen NOW: a tail read that answers after the person
  // opened another channel must not paint its messages under the new name
  const shown = useRef(channel);
  shown.current = channel;
  // One request per channel at a time: a slow poll must not overlap the next.
  // The lock object keeps a fast channel switch from clearing a newer read.
  const inFlightFor = useRef<{ channel: string } | null>(null);

  const load = async (silent = false) => {
    if (inFlightFor.current?.channel === channel) return;
    const requestChannel = channel;
    const lock = { channel: requestChannel };
    inFlightFor.current = lock;
    if (!silent) setState("loading");
    try {
      const r = (await exec("msg_list", { channel, limit: 50 })) as unknown;
      if (shown.current !== requestChannel) return;
      const parsed = readMessageList(r);
      if (!parsed.ok) {
        if (silent) {
          setTailNote("Could not refresh messages just now. Showing the last loaded messages.");
          return;
        }
        setRefusal(parsed.text);
        setState("refused");
        return;
      }
      setMsgs(parsed.messages);
      setTailNote("");
      setState(parsed.messages.length === 0 ? "empty" : "ok");
    } catch (err) {
      if (shown.current !== requestChannel) return;
      if (silent) {
        setTailNote("Could not refresh messages just now. Showing the last loaded messages.");
        return;
      }
      setRefusal(actionErrorText(err));
      setState("refused");
    } finally {
      if (inFlightFor.current === lock) inFlightFor.current = null;
    }
  };

  useEffect(() => {
    setTailNote("");
    void load();
  }, [channel]);

  useEffect(() => {
    if (!tail) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void load(true);
    }, TAIL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [tail, channel]);

  const send = async () => {
    const content = draft.trim();
    if (!canSend || !content || busy) return;
    setBusy(true);
    setSendError("");
    try {
      const raw = (await exec("msg_send", { channel, content, from: "dashboard" })) as unknown;
      const failure = messageSendFailure(raw);
      if (failure) {
        setSendError(failure);
        return;
      }
      setDraft("");
      await load();
    } catch (err) {
      setSendError(actionErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-mono text-sm font-medium">
          <Help text="Messages in this channel, newest first. The pod returns the latest 50 messages and enforces workspace and seat access."><span className="text-accent">#</span> {channel}</Help>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <Help text={tail ? "Stop tail ends polling and keeps the messages already shown." : "Tail polls msg_list every 5 seconds while this tab is visible. It is not a push stream."}>
            <button
              type="button"
              aria-pressed={tail}
              onClick={() => setTail((value) => !value)}
              className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink"
            >
              {tail ? "Stop tail" : "Start tail"}
            </button>
          </Help>
          <Help text="Reads the latest 50 messages for this channel again from the pod. Any refusal replaces the list with its reason.">
            <button
              type="button"
              onClick={() => void load()}
              className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink"
            >
              Refresh messages
            </button>
          </Help>
        </div>
      </div>
      <p className="mt-2 text-[10px] text-ink-soft">
        Tail polls every {TAIL_INTERVAL_MS / 1000} seconds. It is not a push stream.
      </p>
      {tailNote ? (
        <p role="status" className="mt-1 text-[10px] text-ink-soft">{tailNote}</p>
      ) : null}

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

      {sendError ? (
        <p
          role="alert"
          data-testid="chat-send-error"
          className="mt-3 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
        >
          {sendError}
        </p>
      ) : null}

      {canSend ? (
        <div className="mt-3 flex gap-2">
          <Help text="Type a message for this channel. Press Enter or choose Send to post it as the dashboard sender.">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void send(); }}
              placeholder={`Write a message in #${channel}`}
              aria-label={`Message in #${channel}`}
              className="w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
            />
          </Help>
          <Help text="Sends your message to this channel as the dashboard sender. A refusal stays visible above the input.">
            <button
              type="button"
              onClick={send}
              disabled={busy || !draft.trim()}
              className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy ? "Sending…" : "Send"}
            </button>
          </Help>
        </div>
      ) : (
        <p className="mt-3 text-xs text-ink-soft">Sending messages needs an operator seat.</p>
      )}
    </div>
  );
}
