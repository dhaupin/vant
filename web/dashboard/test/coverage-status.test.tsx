import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import summary from "../src/generated/dashboard-coverage-status.json";

const mock = vi.hoisted(() => ({ operatorSeat: true }));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useOperatorSeat: () => mock.operatorSeat,
  };
});

const { CoverageStatusCard } = await import("../src/modules/status/coverage-card");
const { default: Status } = await import("../src/modules/status");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.operatorSeat = true;
});

describe("coverage status card", () => {
  it("shows the generated coverage counts and last preview walk date", () => {
    expect(summary).toMatchObject({
      schema: 1,
      guided: 242,
      explorerOnly: 106,
      cliOnly: 6,
      total: 354,
      lastPreviewWalk: "2026-12-16",
    });
    const html = plain(renderToString(<CoverageStatusCard />));
    expect(html).toContain('data-testid="status-coverage-card"');
    expect(html).toContain("354 pod tools");
    expect(html).toContain("242 guided · 106 explorer-only · 6 CLI-only");
    expect(html).toContain("Last preview walk: 2026-12-16");
    expect(html).toContain('href="/tools"');
    expect(html).toContain('href="/workbench"');
  });

  it("renders an explicit not-recorded date when the map has none", () => {
    const html = plain(
      renderToString(
        <CoverageStatusCard
          summary={{
            schema: 1,
            source: "test",
            total: 3,
            guided: 1,
            explorerOnly: 1,
            cliOnly: 1,
            lastPreviewWalk: null,
          }}
        />,
      ),
    );
    expect(html).toContain("3 pod tools");
    expect(html).toContain("Last preview walk: not recorded");
  });

  it("is operator-only on Status; a guest sees the operator gate instead", () => {
    const operator = plain(renderToString(<Status />));
    expect(operator).toContain('data-testid="status-coverage-card"');
    expect(operator).toContain("Tool coverage");

    mock.operatorSeat = false;
    const guest = plain(renderToString(<Status />));
    expect(guest).toContain('data-testid="status-pipeline-gate"');
    expect(guest).not.toContain('data-testid="status-coverage-card"');
    expect(guest).not.toContain("Tool coverage");
  });
});
