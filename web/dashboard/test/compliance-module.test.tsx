import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { ComplianceCards } = await import("../src/modules/connections");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

const catalog = {
  contract: "vant-adapters/1",
  adapter: {
    id: "readonly-evidence",
    version: "1.0.0",
    kind: "read-only",
    scopes: ["read"],
    endpoints: ["/mcp/exec"],
    tools: ["vant_vaf_status", "qos_status", "vant_health"],
    egress: { maxQueriesPerExport: 8, maxResponseBytes: 65536, timeoutMs: 8000, retries: 0 },
    audit: true,
  },
  packs: [
    {
      id: "iso27001-baseline",
      version: "0.1.0",
      title: "ISO/IEC 27001:2022 baseline evidence",
      description: "Selected Annex A controls mapped to read-only Vant pod evidence.",
      standard: { id: "ISO/IEC 27001:2022", name: "Information security management systems", scope: "Selected controls" },
      retentionDays: 90,
      controls: [
        {
          id: "A.8.16",
          title: "Monitoring activities",
          objective: "Monitor systems.",
          queries: [
            { id: "vaf-posture", tool: "vant_vaf_status" },
            { id: "qos-posture", tool: "qos_status" },
          ],
        },
      ],
    },
  ],
  notice: "Declarative packs list read-only pod evidence queries. They do not enforce policy or certify compliance.",
};

const report = {
  contract: "vant-adapters/1",
  schema: "vant-evidence-export/1",
  pack: {
    id: "iso27001-baseline",
    version: "0.1.0",
    title: "ISO/IEC 27001:2022 baseline evidence",
    standard: { id: "ISO/IEC 27001:2022", name: "Information security management systems", scope: "Selected controls" },
    retentionDays: 90,
    notice: "This pack lists evidence queries only.",
  },
  property: "work",
  generatedAt: "2026-12-21T12:00:00.000Z",
  controls: [{ id: "A.8.16", title: "Monitoring activities", objective: "Monitor systems.", queries: [] }],
  attestation: "Self-attested evidence read from the pod through allow-listed read-only tools. This export is not a compliance certificate.",
  digest: "sha256:" + "a".repeat(64),
};

describe("compliance evidence card", () => {
  it("shows loading and refusal states without inventing data", () => {
    const loading = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "loading" }}
          exportState={{ s: "idle" }}
          operatorSeat
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(loading).toContain("Compliance evidence");
    expect(loading).toContain("Loading installed packs");

    const down = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "down", msg: "The dashboard could not reach the pod." }}
          exportState={{ s: "idle" }}
          operatorSeat
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(down).toContain("The dashboard could not reach the pod.");
    expect(down).toContain("Retry");
  });

  it("lists the installed pack with controls and the read-only export control", () => {
    const operator = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "ok", catalog: catalog as never }}
          exportState={{ s: "idle" }}
          operatorSeat
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(operator).toContain("ISO/IEC 27001:2022 baseline evidence");
    expect(operator).toContain("iso27001-baseline");
    expect(operator).toContain("ISO/IEC 27001:2022");
    expect(operator).toContain("A.8.16");
    expect(operator).toContain("vant_vaf_status, qos_status");
    expect(operator).toContain('data-testid="compliance-export-iso27001-baseline"');
    expect(operator).toContain("Export evidence");

    const guest = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "ok", catalog: catalog as never }}
          exportState={{ s: "idle" }}
          operatorSeat={false}
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(guest).toContain("Export needs an admin account with an operator seat.");
    expect(guest).not.toContain('data-testid="compliance-export-iso27001-baseline"');
  });

  it("shows the digest and self-attested notice, or the typed refusal", () => {
    const ok = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "ok", catalog: catalog as never }}
          exportState={{ s: "ok", pack: "iso27001-baseline", report: report as never }}
          operatorSeat
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(ok).toContain("Evidence export ready: iso27001-baseline");
    expect(ok).toContain("sha256:" + "a".repeat(64));
    expect(ok).toContain("not a compliance certificate");

    const refused = plain(
      renderToString(
        <ComplianceCards
          catalogState={{ s: "ok", catalog: catalog as never }}
          exportState={{ s: "down", pack: "iso27001-baseline", msg: "The pod refused the evidence query (FORBIDDEN)." }}
          operatorSeat
          onExport={vi.fn()}
          onRetry={vi.fn()}
        />,
      ),
    );
    expect(refused).toContain("Evidence export refused: iso27001-baseline");
    expect(refused).toContain("The pod refused the evidence query (FORBIDDEN).");
  });
});
