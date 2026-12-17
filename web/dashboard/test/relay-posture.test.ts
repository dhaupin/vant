import { describe, expect, it } from "vitest";
import { readRelayPosture } from "../src/modules/settings/relay-posture";

/**
 * The relay posture read (prd-relay.md 4.0) must SETTLE for every answer the
 * deploy can give. THE DEFECT, measured on the pre-fix settings card: the
 * fetch chain did `else if (r.ok) r.json().then(...)` WITHOUT returning the
 * inner promise, so the outer `.catch` never saw an unparseable body. `vite
 * dev` (and any static-only Pages deploy with no functions) answers
 * /api/r/capabilities with 200 + index.html; `r.json()` rejected, nothing
 * caught it, the card stayed on "Reading this deploy's relay posture..."
 * forever, and the console took an unhandled rejection.
 *
 * Discrimination, stated honestly: the read lives in a new module, so on the
 * pre-fix tree this suite fails at the import ("no such export"), not on an
 * assertion. What it grades afterwards is the verdict table the pre-fix chain
 * could not produce: HTML 200 -> DOWN, JSON without `relay` -> DOWN, 404 ->
 * OFF, a real caps page -> ON.
 */

const CAPS = {
  relay: "r/2",
  flavor: "solo-relay",
  gated: true,
  gateReady: true,
  e2e: "envelope-required",
  events: "relay.hop",
};

/** One fresh Response per call: a body can only be read once. */
function fakeFetch(make: () => Response | Promise<Response>) {
  return (() => Promise.resolve().then(make)) as unknown as typeof fetch;
}

describe("relay posture - every answer settles", () => {
  it("a real caps page is ON, body verbatim", async () => {
    const v = await readRelayPosture(
      fakeFetch(() => new Response(JSON.stringify(CAPS), { status: 200 })),
    );
    expect(v).toEqual({ kind: "on", caps: CAPS });
  });

  it("404 is OFF (this deploy is not a relay - a record, not a crash)", async () => {
    const v = await readRelayPosture(fakeFetch(() => new Response("Not Found", { status: 404 })));
    expect(v).toEqual({ kind: "off" });
  });

  it("a 200 that is NOT JSON settles DOWN (dev/static host; pre-fix this stuck on loading)", async () => {
    const v = await readRelayPosture(
      fakeFetch(
        () =>
          new Response("<!doctype html><html><body>app</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      ),
    );
    expect(v).toEqual({ kind: "down" });
  });

  it("a 200 JSON body that does not name `relay` settles DOWN (no optimistic ON)", async () => {
    const v = await readRelayPosture(
      fakeFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    expect(v).toEqual({ kind: "down" });
  });

  it("a 200 JSON array is DOWN (not a caps object)", async () => {
    const v = await readRelayPosture(
      fakeFetch(() => new Response(JSON.stringify([CAPS]), { status: 200 })),
    );
    expect(v).toEqual({ kind: "down" });
  });

  it("a non-2xx posture answer is DOWN", async () => {
    const v = await readRelayPosture(fakeFetch(() => new Response("{}", { status: 503 })));
    expect(v).toEqual({ kind: "down" });
  });

  it("an unreachable edge (fetch throws) is DOWN", async () => {
    const v = await readRelayPosture(
      (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch,
    );
    expect(v).toEqual({ kind: "down" });
  });
});
