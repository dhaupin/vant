import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";

/** Shared layout for the legal pages (frame-owned, module 6 in the catalog). */
export function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-6">
      <h1 className="text-lg font-semibold">{title}</h1>
      <div className="mt-4 max-w-2xl space-y-3 text-sm text-ink-soft">{children}</div>
      <p className="mt-6 text-xs">
        <Link to="/" className="text-accent hover:underline">
          Back to the dashboard
        </Link>
      </p>
    </div>
  );
}

export function P({ children }: { children: ReactNode }) {
  return <p>{children}</p>;
}

/**
 * Terms (prd-web.md 10): honest, plain language, calibrated to LEGAL.md's
 * posture. OSS, no warranty, no liability for data loss / PII leaks /
 * what the agents do. Use at your own risk.
 */
export default function Terms() {
  return (
    <Page title="Terms of use">
      <P>
        Vant and this dashboard (called Bolete) are open-source software.
        This dashboard is a view into your own Vant pod. It shows and
        forwards requests to systems you run.
      </P>
      <P>
        <strong>No warranty.</strong> The software comes as is, with no
        guarantee of fitness, availability, or correctness. Data can be
        lost. Use it at your own risk.
      </P>
      <P>
        <strong>No liability.</strong> We are not responsible for data
        loss, personal data leaks, or anything the agents on your pods
        do. Agents act on their own within the boundaries you set; you
        approve their writes.
      </P>
      <P>
        <strong>No data collection by the project.</strong> The dashboard
        does not send your tokens or your brain data anywhere. Your pod
        and your own infrastructure are governed by your own deployment.
      </P>
      <P>
        The upstream license and its supplemental terms are in the repo's
        LEGAL.md. This page is a plain summary, not legal advice.
      </P>
    </Page>
  );
}
