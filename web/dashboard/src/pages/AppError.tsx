import { Link } from "@tanstack/react-router";

/** Themed app error page (prd-web.md 3.3 rule 8): recovery, not scare copy. */
export default function AppError() {
  return (
    <div className="rounded-lg border border-err/40 bg-err/5 p-6">
      <p className="font-mono text-xs text-err">Error</p>
      <h1 className="mt-1 text-lg font-semibold">Something went wrong</h1>
      <p className="mt-2 max-w-lg text-sm text-ink-soft">
        The dashboard hit an error and could not recover on its own. Open
        Status to check whether the pod or connection is down. You can also
        reload the page and sign in again if needed.
      </p>
      <div className="mt-4 flex gap-3 text-sm">
        <Link to="/status" className="rounded-md bg-accent px-3 py-1.5 text-paper hover:bg-accent-deep">
          Open Status
        </Link>
        <a
          href="https://github.com/dhaupin/vant/issues"
          rel="noopener"
          className="rounded-md border border-line px-3 py-1.5 hover:bg-ink/5"
        >
          Report on GitHub
        </a>
      </div>
    </div>
  );
}
