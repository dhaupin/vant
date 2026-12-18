import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LIVE_BOARD_TOUR_KEY,
  LiveBoardTour,
  liveBoardTourSteps,
  readTourDone,
  writeTourDone,
} from "../src/modules/live-board/tour";
import LiveBoard from "../src/modules/live-board";
import { actions } from "../src/state";

/**
 * Live board tour pins:
 *   - operator seats get the Pod today step; viewer seats skip it;
 *   - the done flag uses the house namespace and is safe when storage fails;
 *   - the tour card renders progress, navigation, and next-step links;
 *   - a connected board exposes the manual Tour button.
 */

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

beforeEach(() => {
  const rows = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(k: string) {
        return rows.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        rows.set(k, v);
      },
      removeItem(k: string) {
        rows.delete(k);
      },
    },
  });
});

afterEach(() => {
  actions.clearAccount();
  actions.setToken("local", null);
});

describe("live board tour steps", () => {
  it("includes Pod today for every connected seat with seat-aware copy", () => {
    const operator = liveBoardTourSteps(true);
    const viewer = liveBoardTourSteps(false);
    expect(operator.map((step) => step.id)).toEqual([
      "stream",
      "pod-today",
      "filters",
      "events",
      "next",
    ]);
    expect(viewer.map((step) => step.id)).toEqual([
      "stream",
      "pod-today",
      "filters",
      "events",
      "next",
    ]);
    expect(operator[1].body).toContain("five cards");
    expect(viewer[1].body).toContain("operator seat");
  });

  it("names the stream status, pause, filters, rows, and next-step links", () => {
    const steps = liveBoardTourSteps(false);
    expect(steps[0].title).toBe("Live status");
    expect(steps[0].body).toContain("Pause");
    expect(steps[2].body).toContain("All event types");
    expect(steps[2].body).toContain("page link");
    expect(steps[3].body).toContain("Details");
    expect(steps[4].links?.map((link) => link.to)).toEqual(["/agents", "/status", "/settings"]);
  });
});

describe("live board tour storage", () => {
  it("uses a bolete key and clears the done flag on reset", () => {
    expect(LIVE_BOARD_TOUR_KEY.startsWith("bolete-")).toBe(true);
    expect(readTourDone()).toBe(false);
    writeTourDone();
    expect(readTourDone()).toBe(true);
    writeTourDone(false);
    expect(readTourDone()).toBe(false);
  });

  it("reads as not done when storage throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem() {
          throw new Error("blocked");
        },
        setItem() {
          throw new Error("blocked");
        },
        removeItem() {
          throw new Error("blocked");
        },
      },
    });
    expect(readTourDone()).toBe(false);
    expect(() => writeTourDone()).not.toThrow();
  });
});

describe("live board tour card", () => {
  it("renders the first step with progress and navigation", () => {
    const steps = liveBoardTourSteps(false);
    const html = plain(
      renderToString(
        <LiveBoardTour
          steps={steps}
          step={0}
          onBack={() => undefined}
          onNext={() => undefined}
          onSkip={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="live-board-tour"');
    expect(html).toContain("Step 1 of 5");
    expect(html).toContain("Live status");
    expect(html).toContain("Skip tour");
    expect(html).toContain('data-testid="live-board-tour-back"');
    expect(html).toMatch(/<button[^>]*data-testid="live-board-tour-back"[^>]*disabled/);
    expect(html).toContain("Next");
  });

  it("renders Finish and the next-step links on the last step", () => {
    const steps = liveBoardTourSteps(true);
    const html = plain(
      renderToString(
        <LiveBoardTour
          steps={steps}
          step={steps.length - 1}
          onBack={() => undefined}
          onNext={() => undefined}
          onSkip={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Step 5 of 5");
    expect(html).toContain("Keep going");
    expect(html).toContain("Finish");
    expect(html).toContain('href="/agents"');
    expect(html).toContain('href="/status"');
    expect(html).toContain('href="/settings"');
  });

  it("shows the manual Tour button on a connected live board", () => {
    actions.setToken("local", "vguest_tour_token");
    const html = renderToString(<LiveBoard />);
    expect(html).toContain('data-testid="live-board-tour-open"');
    expect(html).toContain("Open the live board tour");
  });
});
