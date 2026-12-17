import { describe, expect, it, vi } from "vitest";
import {
  DOOR_DENIED_COPY,
  DOOR_DOWN_COPY,
  classifyDoorFailure,
} from "../src/modules/settings/door-probe";

/**
 * A CORS refusal and a dead host are the SAME TypeError to JS. The card said
 * "Unreachable from THIS browser" for both, so a door that answered and
 * refused this origin read as a dead pod (measured 2026-12-14 on
 * brain.creadev.org against a live pod: /health answered in curl, the page
 * said "unreachable").
 *
 * The classifier's tell is an opaque no-cors probe: it resolves when the host
 * answers at all. P1 (answered → "denied") and P2 (no answer → "down") are
 * the behavioural pair; P3 pins the probe shape that makes the tell honest.
 */

describe("door probe — name the real failure", () => {
  it("P1: a host that answers but refuses this origin is 'denied'", async () => {
    const probe = vi.fn(async () => ({ type: "opaque" }));
    expect(await classifyDoorFailure("https://pod.example", probe)).toBe("denied");
  });

  it("P2: a host that answers nothing is 'down'", async () => {
    const probe = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await classifyDoorFailure("https://pod.example", probe)).toBe("down");
  });

  it("P3: the probe asks /health with no-cors and a deadline", async () => {
    const probe = vi.fn(async () => ({}));
    await classifyDoorFailure("https://pod.example/", probe);
    const [url, init] = probe.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://pod.example/health");
    expect(init.mode).toBe("no-cors");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("P4: the two copies say two different things", () => {
    expect(DOOR_DENIED_COPY).toContain("does not allow this site");
    expect(DOOR_DOWN_COPY).toContain("not reachable from this browser");
    expect(DOOR_DENIED_COPY).not.toBe(DOOR_DOWN_COPY);
  });
});
