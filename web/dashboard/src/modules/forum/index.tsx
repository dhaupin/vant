import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix, type ToolCap } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { AppLink } from "../../frame/AppLink";
import { actionFailure, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

interface StatusShape {
  publications?: number;
  listeners?: number;
  inSpace?: boolean;
  forumId?: string | null;
  [k: string]: unknown;
}

export interface ForumPost {
  id: string;
  title: string;
  content: string;
  author?: string;
  createdAt?: number;
  tags: string[];
}

/** Normalize the pod's forum_list answer into newest-first rows. */
export function parseForumPosts(result: unknown): ForumPost[] {
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const raw = Array.isArray(r.publications) ? r.publications : [];
  const out: ForumPost[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    const title = typeof p.title === "string" ? p.title.trim() : "";
    const content = typeof p.content === "string" ? p.content.trim() : "";
    if (!title && !content) continue;
    const id = typeof p.id === "string" ? p.id : "";
    const author = typeof p.author === "string" && p.author.trim() ? p.author.trim() : undefined;
    const createdAt =
      typeof p.createdAt === "number" && Number.isFinite(p.createdAt) ? p.createdAt : undefined;
    const tags = Array.isArray(p.tags)
      ? p.tags
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    out.push({ id, title: title || "Untitled post", content, author, createdAt, tags });
  }
  return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 20);
}

/** Typed refusal from forum reads, or null when the answer is usable. */
export function forumReadFailure(result: unknown): string | null {
  const failure = actionFailure(result);
  if (!failure) return null;
  return failure.code ? `${failure.code}: ${failure.message}` : failure.message;
}

function formatPostTime(createdAt?: number): string {
  if (!createdAt) return "";
  const d = new Date(createdAt);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export default function Forum() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "forum_") : [];
  const usableCaps = caps.filter((c) => c.allowed !== false);
  const readableCaps = usableCaps.filter((c) => operatorSeat || c.guestClass === "read");
  const usable = (name: string) => readableCaps.some((c) => c.name === name);
  const hasPublish = usable("forum_publish");
  const hasList = usable("forum_list");
  const hasStatus = usable("forum_status");
  const actionCaps = usableCaps.filter((c) => FORUM_ACTIONS.some((item) => item.tool === c.name));
  const readableActionCaps = actionCaps.filter(
    (c) => operatorSeat || c.guestClass === "read",
  );
  const hasLockedPublish =
    !operatorSeat && usableCaps.some((c) => c.name === "forum_publish" && c.guestClass !== "read");
  const hasLockedActions =
    !operatorSeat && actionCaps.some((c) => c.guestClass !== "read");
  const [refresh, setRefresh] = useState(0);

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to read the forum." />
    );
  }

  return (
    <div>
      <Help text="Read recent forum posts and send forum actions through the pod door. You see only the actions your seat can use, and the pod shows its answer or refusal.">
        <h1 className="text-lg font-semibold">Forum</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Read recent posts and share your own. The pod checks each post before it
        appears, then shows the result here.
      </p>
      {toolsQ.isPending ? <p className="mt-4 text-sm text-ink-soft">Opening the forum…</p> : null}
      {toolsQ.isError ? (
        (() => {
          const e = toolsQ.error as ApiError;
          return e.kind === "network"
            ? <NotConnected why="The dashboard cannot reach the pod, so the forum cannot load." />
            : <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
        })()
      ) : null}
      {toolsQ.isSuccess && readableCaps.length === 0 ? (
        <NotConnected why="This account cannot use the forum on this pod." />
      ) : null}
      {hasPublish ? <PublishPanel onPosted={() => setRefresh((v) => v + 1)} /> : null}
      {hasLockedPublish ? (
        <p
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-xs text-ink-soft"
          data-testid="forum-publish-gate"
        >
          Sharing posts needs an operator seat.
        </p>
      ) : null}
      {hasList ? (
        <RecentPosts
          refreshKey={refresh}
          onRefresh={() => setRefresh((v) => v + 1)}
          canPost={hasPublish}
        />
      ) : null}
      {hasStatus ? <StatusCard refreshKey={refresh} /> : null}
      {readableActionCaps.length > 0 ? (
        <ForumActionPanel caps={actionCaps} onChanged={() => setRefresh((v) => v + 1)} />
      ) : null}
      {hasLockedActions ? (
        <p className="mt-4 text-xs text-ink-soft">
          Voting, messaging, and decision controls need an operator seat.
        </p>
      ) : null}
      <p className="mt-6 text-xs text-ink-soft">
        Votes linked to posts live in <AppLink to="/consensus">Consensus</AppLink>.
      </p>
    </div>
  );
}

function RecentPosts({
  refreshKey,
  onRefresh,
  canPost,
}: {
  refreshKey: number;
  onRefresh: () => void;
  canPost: boolean;
}) {
  const [posts, setPosts] = useState<ForumPost[]>([]);
  const [state, setState] = useState<"loading" | "ok" | "refused">("loading");
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    setState("loading");
    exec("forum_list", {})
      .then((r) => {
        if (!alive) return;
        const failure = forumReadFailure(r);
        if (failure) {
          setErr(failure);
          setState("refused");
          return;
        }
        setPosts(parseForumPosts(r));
        setErr("");
        setState("ok");
      })
      .catch((e) => {
        if (!alive) return;
        setErr(e instanceof ApiError ? e.message : "The pod did not answer.");
        setState("refused");
      });
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  return (
    <section className="mt-4" aria-labelledby="forum-recent-posts">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Help text="The newest posts the pod returned from forum_list. Refresh asks the pod for the list again; it does not change any post.">
          <h2 id="forum-recent-posts" className="text-sm font-semibold">
            Recent posts
          </h2>
        </Help>
        <Help text="Ask the pod for the latest forum post list again.">
          <button
            type="button"
            onClick={onRefresh}
            disabled={state === "loading"}
            className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
          >
            {state === "loading" ? "Loading…" : "Refresh posts"}
          </button>
        </Help>
      </div>
      {state === "loading" && posts.length === 0 ? (
        <p className="mt-2 text-sm text-ink-soft">Loading posts…</p>
      ) : null}
      {state === "refused" ? (
        <p
          role="alert"
          className="mt-2 break-words rounded border border-err/40 bg-err/5 p-3 text-xs text-err"
        >
          Recent posts are not available right now: {err}
        </p>
      ) : null}
      {state === "ok" && posts.length === 0 ? (
        <p className="mt-2 text-sm text-ink-soft">
          No posts yet.{canPost ? " Share the first post above." : ""}
        </p>
      ) : null}
      {posts.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {posts.map((post, i) => (
            <li
              key={`${post.id}-${i}`}
              className="rounded-lg border border-line bg-surface p-3"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <h3 className="min-w-0 break-words text-sm font-medium">{post.title}</h3>
                {post.id ? (
                  <span className="font-mono text-[10px] text-ink-soft">{post.id}</span>
                ) : null}
              </div>
              {post.author || post.createdAt ? (
                <p className="mt-1 text-[11px] text-ink-soft">
                  {[post.author, formatPostTime(post.createdAt)].filter(Boolean).join(" · ")}
                </p>
              ) : null}
              {post.content ? (
                <p className="mt-2 whitespace-pre-wrap break-words text-xs">
                  {post.content.length > 400 ? `${post.content.slice(0, 400)}…` : post.content}
                </p>
              ) : null}
              {post.tags.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {post.tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function PublishPanel({ onPosted }: { onPosted: () => void }) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  const [out, setOut] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const publish = async () => {
    if (!title.trim() || !content.trim() || busy) return;
    setBusy(true);
    setOut(null);
    const args: Record<string, unknown> = { title: title.trim(), content: content.trim() };
    const tagList = tags.split(",").map((t) => t.trim()).filter(Boolean);
    if (tagList.length) args.tags = tagList;
    try {
      const r = (await exec("forum_publish", args)) as {
        published?: boolean;
        publication?: { id?: string };
        error?: string;
        reason?: string;
        detail?: string;
        code?: string;
      };
      if (r.published === true) {
        const id = r.publication?.id;
        setOut({
          text: id
            ? `Posted. Post ID: ${id}. It now appears in Recent posts.`
            : "Posted. It now appears in Recent posts.",
          bad: false,
        });
        setTitle("");
        setContent("");
        setTags("");
        onPosted();
      } else {
        const pieces = [r.code, r.error ?? r.reason, r.detail].filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        );
        setOut({
          text:
            pieces.length > 0
              ? `The pod did not allow this post: ${pieces.join(": ")}`
              : "The pod did not confirm the post. Check the forum, then try again.",
          bad: true,
        });
      }
    } catch (err) {
      setOut({ text: err instanceof ApiError ? err.message : "The post did not reach the pod.", bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4">
      <Help text="Publish a new post to this pod's forum. The pod checks the post before it appears, then returns the post id or a refusal.">
        <h2 className="text-sm font-semibold">Share a post</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Add a title and a message. Tags help others find the post.
      </p>
      <FieldLabel
        className={fieldLabel}
        label={<><span>Title</span></>}
        help="A short headline for the post. Required."
      >
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What is this post about?"
          aria-label="Post title"
          className={fieldInput}
        />
      </FieldLabel>
      <FieldLabel
        className={fieldLabel}
        label={<><span>Message</span></>}
        help="The body of the post. Required."
      >
        <textarea
          rows={3}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Write your post…"
          aria-label="Post body"
          className={fieldInput}
        />
      </FieldLabel>
      <FieldLabel
        className={fieldLabel}
        label={<><span>Tags (optional)</span></>}
        help="Comma-separated tags such as news or release. Optional; tags help others find the post."
      >
        <input
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder="news, release, question"
          aria-label="Post tags"
          className={fieldInput}
        />
      </FieldLabel>
      <Help text="Send this post to the pod. The answer below shows the new post id, or the reason the pod refused it.">
        <button
          type="button"
          onClick={publish}
          disabled={busy || !title.trim() || !content.trim()}
          className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
        >
          {busy ? "Posting…" : "Share post"}
        </button>
      </Help>
      {out ? (
        <p
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 break-words rounded-md border px-3 py-2 text-xs ${out.bad ? "border-err/40 text-err" : "border-line"}`}
        >
          {out.text}
        </p>
      ) : null}
    </div>
  );
}

export type ForumAction = "enter" | "vote" | "cast" | "message" | "decisions" | "links";

export const FORUM_ACTIONS: ReadonlyArray<{ action: ForumAction; tool: string; label: string }> = [
  { action: "enter", tool: "forum_enter", label: "Enter forum space" },
  { action: "vote", tool: "forum_vote", label: "Create a vote" },
  { action: "cast", tool: "forum_castVote", label: "Cast a vote" },
  { action: "message", tool: "forum_message", label: "Message an agent" },
  { action: "decisions", tool: "forum_decisions", label: "Read decision trail" },
  { action: "links", tool: "forum_thread_links", label: "List thread links" },
];

export interface ForumActionFields {
  proposal?: string;
  options?: string;
  minQuorum?: string;
  useTrustWeight?: boolean;
  deadline?: string;
  thread?: string;
  scopeOwner?: string;
  scopeVisibility?: string;
  voteId?: string;
  choice?: string;
  agentId?: string;
  agent?: string;
  content?: string;
}

export type ForumActionBuild =
  | { ok: true; action: ForumAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

/** Build the exact door args for one Forum action. */
export function buildForumArgs(action: ForumAction, fields: ForumActionFields): ForumActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  switch (action) {
    case "enter":
      return { ok: true, action, tool: "forum_enter", args: {} };
    case "links":
      return { ok: true, action, tool: "forum_thread_links", args: {} };
    case "vote": {
      const proposal = clean(fields.proposal);
      if (!proposal) return { ok: false, error: "Enter a proposal." };
      const args: Record<string, unknown> = { proposal };
      const options = (fields.options ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      if (options.length > 0) args.options = options;
      if (clean(fields.minQuorum)) {
        const value = Number(clean(fields.minQuorum));
        if (!Number.isInteger(value) || value < 0) {
          return { ok: false, error: "Min quorum must be a whole number of 0 or more." };
        }
        args.minQuorum = value;
      }
      if (fields.useTrustWeight) args.useTrustWeight = true;
      if (clean(fields.deadline)) {
        const value = Number(clean(fields.deadline));
        if (!Number.isInteger(value) || value <= 0) {
          return { ok: false, error: "Deadline must be a positive whole number in milliseconds." };
        }
        args.deadline = value;
      }
      if (clean(fields.thread)) args.thread = clean(fields.thread);
      const scopeOwner = clean(fields.scopeOwner);
      const scopeVisibility = clean(fields.scopeVisibility);
      if (scopeVisibility && scopeVisibility !== "scope" && scopeVisibility !== "public") {
        return { ok: false, error: "Scope visibility must be scope or public." };
      }
      if (scopeOwner || scopeVisibility) {
        args.scope = {
          ...(scopeOwner ? { owner: scopeOwner } : {}),
          ...(scopeVisibility ? { visibility: scopeVisibility } : {}),
        };
      }
      return { ok: true, action, tool: "forum_vote", args };
    }
    case "cast": {
      const voteId = clean(fields.voteId);
      const choice = clean(fields.choice);
      if (!voteId) return { ok: false, error: "Enter the vote ID." };
      if (!choice) return { ok: false, error: "Enter a choice." };
      const args: Record<string, unknown> = { voteId, choice };
      if (clean(fields.agentId)) args.agentId = clean(fields.agentId);
      return { ok: true, action, tool: "forum_castVote", args };
    }
    case "message": {
      const agent = clean(fields.agent);
      const content = clean(fields.content);
      if (!agent) return { ok: false, error: "Enter the agent name." };
      if (!content) return { ok: false, error: "Enter a message." };
      return { ok: true, action, tool: "forum_message", args: { agent, content } };
    }
    case "decisions": {
      const thread = clean(fields.thread);
      if (!thread) return { ok: false, error: "Enter a thread ID." };
      return { ok: true, action, tool: "forum_decisions", args: { thread } };
    }
  }
}

const FORUM_EMPTY_TEXT: Record<ForumAction, string> = {
  enter: "Entered the forum space. The pod returned no details.",
  vote: "Vote created. The pod returned no details.",
  cast: "Vote cast. The pod returned no details.",
  message: "Message sent. The pod returned no details.",
  decisions: "The pod returned no decision trail.",
  links: "The pod returned no thread links.",
};

/** Build, call, and classify one Forum action. */
export async function runForumAction(action: ForumAction, fields: ForumActionFields): Promise<ActionResult> {
  const built = buildForumArgs(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, { emptyText: FORUM_EMPTY_TEXT[action] });
  } catch (err) {
    return { text: err instanceof ApiError ? err.message : "The pod did not answer.", bad: true };
  }
}

export function ForumActionPanel({ caps, onChanged }: { caps: ToolCap[]; onChanged: () => void }) {
  const operatorSeat = useOperatorSeat();
  const available = FORUM_ACTIONS.filter((item) =>
    caps.some(
      (cap) =>
        cap.name === item.tool &&
        cap.allowed !== false &&
        (operatorSeat || cap.guestClass === "read"),
    ),
  );
  const [action, setAction] = useState<ForumAction>(available[0]?.action ?? "enter");
  const [fields, setFields] = useState<ForumActionFields>({});
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  if (available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];
  const setField = (key: keyof ForumActionFields, value: string | boolean) => {
    setFields((previous) => ({ ...previous, [key]: value }));
  };
  const run = async () => {
    setBusy(true);
    setOut(null);
    try {
      const result = await runForumAction(active.action, fields);
      setOut(result);
      if (!result.bad && active.action !== "decisions" && active.action !== "links") onChanged();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="forum-actions">
      <Help text="Send one forum action through the pod door. The list shows only actions your seat can use, and the answer below shows the result or refusal.">
        <h2 className="text-sm font-semibold">Forum actions</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Enter the space, create and cast votes, message agents, and read decision trails. The pod checks each action and shows its answer.
      </p>
      <FieldLabel
        className={fieldLabel}
        label={<><span>Action</span></>}
        help="Choose the forum action to send. The fields below change to match the action."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as ForumAction);
            setOut(null);
          }}
          className={fieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>{item.label}</option>
          ))}
        </select>
      </FieldLabel>
      {active.action === "vote" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Proposal</span></>}
            help="The proposal or question to put to a vote. Required."
          >
            <input value={fields.proposal ?? ""} onChange={(e) => setField("proposal", e.target.value)} placeholder="What should we decide?" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Options (comma-separated, optional)</span></>}
            help="Comma-separated choices such as yes, no. Optional; leave empty to use the pod default."
          >
            <input value={fields.options ?? ""} onChange={(e) => setField("options", e.target.value)} placeholder="yes, no" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Min quorum (optional)</span></>}
            help="Whole number of votes needed before the vote counts. Optional."
          >
            <input value={fields.minQuorum ?? ""} onChange={(e) => setField("minQuorum", e.target.value)} inputMode="numeric" placeholder="2" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Deadline in ms (optional)</span></>}
            help="When the vote closes, as Unix time in milliseconds. Optional; must be a positive whole number."
          >
            <input value={fields.deadline ?? ""} onChange={(e) => setField("deadline", e.target.value)} inputMode="numeric" placeholder="1735689600000" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Thread ID (optional)</span></>}
            help="Thread this vote is linked to. Optional."
          >
            <input value={fields.thread ?? ""} onChange={(e) => setField("thread", e.target.value)} placeholder="PUB-..." className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Scope owner (optional)</span></>}
            help="Owner for a scoped vote, such as org:acme. Optional."
          >
            <input value={fields.scopeOwner ?? ""} onChange={(e) => setField("scopeOwner", e.target.value)} placeholder="org:acme" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Scope visibility (optional)</span></>}
            help="Who can see the vote: scope only or public. Leave as Any to omit the scope visibility."
          >
            <select value={fields.scopeVisibility ?? ""} onChange={(e) => setField("scopeVisibility", e.target.value)} className={fieldInput}>
              <option value="">Any</option>
              <option value="scope">Scope only</option>
              <option value="public">Public</option>
            </select>
          </FieldLabel>
          <CheckboxLabel
            className="mt-3 flex items-center gap-2 text-xs text-ink-soft"
            label={<><span>Weight votes by trust</span></>}
            help="When checked, the pod weights each vote by the voter's trust score."
          >
            <input type="checkbox" checked={!!fields.useTrustWeight} onChange={(e) => setField("useTrustWeight", e.target.checked)} />
          </CheckboxLabel>
        </>
      ) : null}
      {active.action === "cast" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Vote ID</span></>}
            help="The id returned when the vote was created. Required."
          >
            <input value={fields.voteId ?? ""} onChange={(e) => setField("voteId", e.target.value)} placeholder="vote id returned by Create a vote" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Choice</span></>}
            help="The option to choose, such as yes or no. Required."
          >
            <input value={fields.choice ?? ""} onChange={(e) => setField("choice", e.target.value)} placeholder="yes" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Agent ID (optional)</span></>}
            help="Agent that casts the vote. Optional; leave empty to vote as your own seat."
          >
            <input value={fields.agentId ?? ""} onChange={(e) => setField("agentId", e.target.value)} placeholder="agent-id" className={fieldInput} />
          </FieldLabel>
        </>
      ) : null}
      {active.action === "message" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Agent name</span></>}
            help="Name of the agent to message. Required. The agent must already share an intersection with this seat."
          >
            <input value={fields.agent ?? ""} onChange={(e) => setField("agent", e.target.value)} placeholder="agent name" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<><span>Message</span></>}
            help="Message text to send to the agent. Required."
          >
            <textarea rows={3} value={fields.content ?? ""} onChange={(e) => setField("content", e.target.value)} placeholder="Write a message…" className={fieldInput} />
          </FieldLabel>
          <p className="mt-2 text-xs text-ink-soft">
            This needs an existing intersection with the agent. A fresh pod has none, so the door returns NOT_FOUND until one exists.
          </p>
        </>
      ) : null}
      {active.action === "decisions" ? (
        <FieldLabel
          className={fieldLabel}
          label={<><span>Thread ID</span></>}
          help="Thread id to read the decision trail for. Required."
        >
          <input value={fields.thread ?? ""} onChange={(e) => setField("thread", e.target.value)} placeholder="PUB-..." className={fieldInput} />
        </FieldLabel>
      ) : null}
      {active.action === "enter" || active.action === "links" ? (
        <p className="mt-3 text-xs text-ink-soft">
          {active.action === "enter" ? "Enter the geometric forum space." : "List forum threads with linked consensus votes."}
        </p>
      ) : null}
      <Help text="Send the selected action to the pod. The answer below shows the result or the pod's refusal.">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
        >
          {busy ? "Running…" : "Run forum action"}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${out.bad ? "border-err/40 text-err" : "border-line"}`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}

function StatusCard({ refreshKey }: { refreshKey: number }) {
  const [status, setStatus] = useState<StatusShape | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setErr(null);
    exec("forum_status", {})
      .then((r) => {
        if (!alive) return;
        const failure = forumReadFailure(r);
        if (failure) {
          setErr(failure);
          setStatus(null);
          return;
        }
        setStatus((r ?? {}) as StatusShape);
      })
      .catch((e) => { if (alive) setErr(e instanceof ApiError ? e.message : "Status could not be read."); });
    return () => { alive = false; };
  }, [refreshKey]);

  if (err) {
    return (
      <p className="mt-4 break-words rounded-md border border-line bg-surface px-3 py-2 text-xs text-ink-soft">
        Forum status is not available right now: {err}
      </p>
    );
  }
  if (!status) {
    return <p className="mt-4 text-xs text-ink-soft">Checking forum status…</p>;
  }
  return (
    <div className="mt-4" aria-live="polite">
      <Help text="Forum counters as the pod reports them at this read: published posts, connected listeners, whether this seat is in the shared space, and the forum id.">
        <h2 className="text-sm font-semibold">Forum status</h2>
      </Help>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Posts" value={status.publications} help="Number of posts the pod has published in this forum." />
        <Stat label="Listeners" value={status.listeners} help="Number of listeners currently watching the forum." />
        <Stat label="In shared space" value={status.inSpace ? "Yes" : "No"} help="Whether this seat is present in the shared geometric forum space." />
        <Stat label="Forum ID" value={status.forumId ?? "—"} help="Identifier of this pod's forum. A dash means the pod did not report one." />
      </div>
    </div>
  );
}

const fieldLabel =
  "mt-3 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft";
const fieldInput =
  "mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent";

function Stat({ label, value, help }: { label: string; value: unknown; help: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <Help text={help}>
        <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      </Help>
      <p className="mt-1 text-sm font-medium flex items-center gap-1">
        {value === undefined ? "—" : String(value)}
      </p>
    </div>
  );
}
