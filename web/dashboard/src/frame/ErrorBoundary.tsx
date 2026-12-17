import { Component, type ReactNode } from "react";

/**
 * Frame-owned error boundary (prd-web.md 3.3 rule 8): a themed typed
 * page with recovery paths - never a raw stack trace inside the app.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null; copyState: "idle" | "copied" | "failed" }
> {
  state = { error: null as Error | null, copyState: "idle" as "idle" | "copied" | "failed" };

  static getDerivedStateFromError(error: Error) {
    return { error, copyState: "idle" as const };
  }

  copyDetails = () => {
    const message = this.state.error?.message ?? "";
    if (!navigator.clipboard) {
      this.setState({ copyState: "failed" });
      return;
    }
    void navigator.clipboard.writeText(message).then(
      () => this.setState({ copyState: "copied" }),
      () => this.setState({ copyState: "failed" }),
    );
  };

  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="rounded-lg border border-err/40 bg-err/5 p-4 text-sm">
          <p className="font-medium text-err">This part of the dashboard stopped working</p>
          <p className="mt-1 text-ink-soft">
            The rest of the dashboard still works. Try this part again. If the problem stays, copy the
            error below for the audit page.
          </p>
          <p className="mt-2 break-words font-mono text-xs text-ink-soft">
            {this.state.error.message}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null, copyState: "idle" })}
              className="rounded bg-accent px-2.5 py-1 text-paper hover:bg-accent-deep"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={this.copyDetails}
              className="rounded border border-line px-2.5 py-1 hover:bg-ink/5"
            >
              {this.state.copyState === "copied" ? "Copied" : this.state.copyState === "failed" ? "Copy failed" : "Copy details"}
            </button>
            <span role="status" className="text-xs text-ink-soft">
              {this.state.copyState === "copied"
                ? "Error details copied."
                : this.state.copyState === "failed"
                  ? "Could not copy. Select the error text above."
                  : ""}
            </span>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
