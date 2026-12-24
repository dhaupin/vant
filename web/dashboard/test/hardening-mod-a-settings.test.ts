import { describe, expect, it } from "vitest";
import { readHealthBody } from "../src/modules/settings/door-probe";
import { readCapsBody, readRelayPosture } from "../src/modules/settings/relay-posture";

/**
 * Pins for the settings endpoint cards' reply readers.
 *
 * Defect: a 200 reply with a non-JSON body (an HTML fallback page on a
 * static host or a non-Vant address) rejected inside the cards' own promise
 * chain and fell into the "no answer" / door-failure buckets. The cards then
 * said "No answer from this relay" or "the pod does not allow this site",
 * even though the host answered. The readers below answer null for such a
 * body so the cards say "answered, but could not be read" / "does not look
 * like a Vant pod". These are new named helpers; the pre-fix code had no
 * such surface (it called r.json() inline), so the pins fail pre-fix with
 * "not a function" and grade the new behaviour post-fix.
 */

describe("readHealthBody — a non-JSON 200 never becomes a door failure", () => {
  it("returns the parsed object for a Vant health page", async () => {
    const res = new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    await expect(readHealthBody(res)).resolves.toEqual({ status: "ok" });
  });

  it("answers null for HTML, a bare array, a primitive, or a non-2xx reply", async () => {
    await expect(readHealthBody(new Response("<!doctype html><p>hi</p>", { status: 200 }))).resolves.toBeNull();
    await expect(readHealthBody(new Response("[1,2]", { status: 200 }))).resolves.toBeNull();
    await expect(readHealthBody(new Response("null", { status: 200 }))).resolves.toBeNull();
    await expect(readHealthBody(new Response("{}", { status: 503 }))).resolves.toBeNull();
  });
});

describe("readCapsBody — a relay that answered is never filed under 'no answer'", () => {
  it("returns the caps object for a JSON object", async () => {
    const res = new Response(JSON.stringify({ relay: "r/2", e2e: "envelope-required" }), { status: 200 });
    await expect(readCapsBody(res)).resolves.toEqual({ relay: "r/2", e2e: "envelope-required" });
  });

  it("answers null for HTML, an array, or a primitive 200", async () => {
    await expect(readCapsBody(new Response("<html>not a relay page</html>", { status: 200 }))).resolves.toBeNull();
    await expect(readCapsBody(new Response("[]", { status: 200 }))).resolves.toBeNull();
    await expect(readCapsBody(new Response('"ok"', { status: 200 }))).resolves.toBeNull();
  });

  it("readRelayPosture still settles on down for a 200 HTML page and on off for 404", async () => {
    const htmlFetch = (async () => new Response("<html></html>", { status: 200 })) as unknown as typeof fetch;
    await expect(readRelayPosture(htmlFetch)).resolves.toEqual({ kind: "down" });

    const offFetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    await expect(readRelayPosture(offFetch)).resolves.toEqual({ kind: "off" });
  });
});
