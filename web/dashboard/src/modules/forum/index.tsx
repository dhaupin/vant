import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { AppLink } from "../../frame/AppLink";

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

function formatPostTime(createdAt?: number): string {
  if (!createdAt) return "";
  const d = new Date(createdAt);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export default function Forum() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "forum_") : [];
  const hasPublish = caps.some((c) => c.name === "forum_publish");
  const hasList = caps.some((c) => c.name === "forum_list");
  const [refresh, setRefresh] = useState(0);

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to read the forum." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Forum</h1>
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
      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected why="This account cannot use the forum on this pod." />
      ) : null}
      {hasPublish ? <PublishPanel onPosted={() => setRefresh((v) => v + 1)} /> : null}
      {hasList ? (
        <RecentPosts
          refreshKey={refresh}
          onRefresh={() => setRefresh((v) => v + 1)}
          canPost={hasPublish}
        />
      ) : null}
      {caps.some((c) => c.name === "forum_status") ? <StatusCard refreshKey={refresh} /> : null}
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
        <h2 id="forum-recent-posts" className="text-sm font-semibold">
          Recent posts
        </h2>
        <button
          type="button"
          onClick={onRefresh}
          disabled={state === "loading"}
          className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
        >
          {state === "loading" ? "Loading…" : "Refresh posts"}
        </button>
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
      const r = (await exec("forum_publish", args)) as { published?: boolean; publication?: { id?: string }; error?: string };
      if (r.published && r.publication?.id) {
        setOut({ text: `Posted. Post ID: ${r.publication.id}. It now appears in Recent posts.`, bad: false });
        setTitle("");
        setContent("");
        setTags("");
        onPosted();
      } else {
        setOut({ text: r.error ? `The pod did not allow this post: ${r.error}` : "The pod did not confirm the post. Check the forum, then try again.", bad: true });
      }
    } catch (err) {
      setOut({ text: err instanceof ApiError ? err.message : "The post did not reach the pod.", bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">Share a post</h2>
      <p className="mt-1 text-xs text-ink-soft">
        Add a title and a message. Tags help others find the post.
      </p>
      <label className={fieldLabel}>
        Title
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What is this post about?"
          aria-label="Post title"
          className={fieldInput}
        />
      </label>
      <label className={fieldLabel}>
        Message
        <textarea
          rows={3}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Write your post…"
          aria-label="Post body"
          className={fieldInput}
        />
      </label>
      <label className={fieldLabel}>
        Tags (optional)
        <input
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder="news, release, question"
          aria-label="Post tags"
          className={fieldInput}
        />
      </label>
      <button
        type="button"
        onClick={publish}
        disabled={busy || !title.trim() || !content.trim()}
        className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
      >
        {busy ? "Posting…" : "Share post"}
      </button>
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

function StatusCard({ refreshKey }: { refreshKey: number }) {
  const [status, setStatus] = useState<StatusShape | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setErr(null);
    exec("forum_status", {})
      .then((r) => { if (alive) setStatus((r ?? {}) as StatusShape); })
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
      <h2 className="text-sm font-semibold">Forum status</h2>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Posts" value={status.publications} />
        <Stat label="Listeners" value={status.listeners} />
        <Stat label="In shared space" value={status.inSpace ? "Yes" : "No"} />
        <Stat label="Forum ID" value={status.forumId ?? "—"} />
      </div>
    </div>
  );
}

const fieldLabel =
  "mt-3 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft";
const fieldInput =
  "mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent";

function Stat({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 text-sm font-medium flex items-center gap-1">
        {value === undefined ? "—" : String(value)}
      </p>
    </div>
  );
}
