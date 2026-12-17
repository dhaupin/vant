import { Link } from "@tanstack/react-router";

/** Themed 404 (prd-web.md 3.3 rule 8): honest copy + recovery paths. */
export default function NotFound() {
  return (
    <div className="rounded-lg border border-line bg-surface p-6">
      <p className="font-mono text-xs text-ink-soft">404</p>
      <h1 className="mt-1 text-lg font-semibold">This page does not exist</h1>
      <p className="mt-2 max-w-lg text-sm text-ink-soft">
        The address may be mistyped, or the page may not be part of this
        dashboard yet. Use the links below to get back.
      </p>
      <div className="mt-4 flex gap-3 text-sm">
        <Link to="/" className="rounded-md bg-accent px-3 py-1.5 text-paper hover:bg-accent-deep">
          Go to the live board
        </Link>
        <Link to="/settings" className="rounded-md border border-line px-3 py-1.5 hover:bg-ink/5">
          Open Settings
        </Link>
      </div>
    </div>
  );
}
