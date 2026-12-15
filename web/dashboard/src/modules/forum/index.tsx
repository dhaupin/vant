import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { NotConnected, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";

interface StatusShape {
  publications?: number;
  listeners?: number;
  inSpace?: boolean;
  forumId?: string | null;
  [k: string]: unknown;
}

export default function Forum() {
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "forum_") : [];
  const hasPublish = caps.some((c) => c.name === "forum_publish");

  return (
    <div>
      <h1 className="text-lg font-semibold">Forum</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Share a post with your pod. The pod checks each post before it appears,
        then shows the result here.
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
      {hasPublish ? <PublishPanel /> : null}
      {caps.some((c) => c.name === "forum_status") ? <StatusCard /> : null}
    </div>
  );
}

function PublishPanel() {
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
        setOut({ text: `Posted. Post ID: ${r.publication.id}`, bad: false });
        setTitle("");
        setContent("");
        setTags("");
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

function StatusCard() {
  const [status, setStatus] = useState<StatusShape | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    exec("forum_status", {})
      .then((r) => { if (alive) setStatus((r ?? {}) as StatusShape); })
      .catch((e) => { if (alive) setErr(e instanceof ApiError ? e.message : "Status could not be read."); });
    return () => { alive = false; };
  }, []);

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
