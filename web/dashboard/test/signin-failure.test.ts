import { describe, expect, it } from "vitest";
import {
  NO_API_NOTICE,
  SIGN_IN_ALTERNATIVE,
  isMissingApiStatus,
  probeAuthApiStatus,
  shouldShowNoApiNotice,
  signInFailureMessage,
} from "../src/frame/signin-failure";

/**
 * The sign-in panel's failure copy (T1279).
 *
 * Measured before this module existed, on a real static-only Pages deploy (the
 * built `dist` with no `functions/` beside it):
 *
 *   POST /api/auth/request-otp -> 405, no body, no content-type
 *   panel text -> "The sign-in service did not accept this request."
 *
 * That sentence names nothing and points nowhere. Every pin here grades the two
 * halves a refusal owes: what happened, and the lane that works.
 */

describe("signInFailureMessage - a refusal names what happened and the way out", () => {
  it("names a bodyless non-JSON status instead of blaming 'the service' (the measured static deploy)", () => {
    const msg = signInFailureMessage({ status: 405, body: null });
    expect(msg).toContain("405");
    expect(msg).toContain("no sign-in service deployed");
    expect(msg).toContain(SIGN_IN_ALTERNATIVE);
    expect(msg).not.toBe("The sign-in service did not accept this request.");
  });

  it("treats 404 and 501 the same way: the route is not there", () => {
    for (const status of [404, 501]) {
      expect(signInFailureMessage({ status, body: {} })).toContain("no sign-in service deployed");
    }
    expect(isMissingApiStatus(404)).toBe(true);
    expect(isMissingApiStatus(405)).toBe(true);
    expect(isMissingApiStatus(501)).toBe(true);
    expect(isMissingApiStatus(500)).toBe(false);
    expect(isMissingApiStatus(429)).toBe(false);
  });

  it("quotes a detail the door did send, and still names the alternative", () => {
    const msg = signInFailureMessage({
      status: 502,
      body: { error: "E_EMAIL_DELIVERY", detail: "The email sender refused the request (HTTP 500)." },
    });
    expect(msg).toContain("The email sender refused the request (HTTP 500).");
    expect(msg).toContain(SIGN_IN_ALTERNATIVE);
  });

  it("names a coded refusal when there is no detail", () => {
    const msg = signInFailureMessage({ status: 409, body: { error: "E_OTP_COOLDOWN" } });
    expect(msg).toContain("E_OTP_COOLDOWN");
    expect(msg).toContain("409");
    expect(msg).toContain(SIGN_IN_ALTERNATIVE);
  });

  it("names the status when the body says nothing at all (a proxy 502 page)", () => {
    const msg = signInFailureMessage({ status: 502, body: null });
    expect(msg).toContain("502");
    expect(msg).toContain("no explanation");
    expect(msg).toContain(SIGN_IN_ALTERNATIVE);
  });

  it("says the request never arrived when the fetch itself failed", () => {
    const msg = signInFailureMessage({ status: 0, body: null });
    expect(msg).toContain("no answer came back");
    expect(msg).toContain(SIGN_IN_ALTERNATIVE);
  });

  it("never returns an empty sentence for any status in the 4xx/5xx space", () => {
    for (const status of [400, 401, 403, 404, 405, 409, 415, 429, 500, 502, 503, 504]) {
      const msg = signInFailureMessage({ status, body: null });
      expect(msg.length).toBeGreaterThan(40);
      expect(msg).toContain(SIGN_IN_ALTERNATIVE);
    }
  });
});

describe("the standing 'this site has no API' notice", () => {
  it("appears for a definite no-handler status", () => {
    expect(shouldShowNoApiNotice({ status: 405, contentType: "" })).toBe(true);
    expect(shouldShowNoApiNotice({ status: 404, contentType: "application/json" })).toBe(true);
  });

  it("appears for the static host's SPA fallback (measured: HTML 200 on an /api path)", () => {
    expect(shouldShowNoApiNotice({ status: 200, contentType: "text/html; charset=utf-8" })).toBe(true);
  });

  it("stays quiet for a real API answer (a JSON 401 is a live deploy, signed out)", () => {
    expect(shouldShowNoApiNotice({ status: 401, contentType: "application/json" })).toBe(false);
    expect(shouldShowNoApiNotice({ status: 200, contentType: "application/json" })).toBe(false);
    expect(shouldShowNoApiNotice({ status: 500, contentType: "application/json" })).toBe(false);
  });

  it("stays quiet when the probe never answered (a transient failure is not a verdict)", () => {
    expect(shouldShowNoApiNotice(null)).toBe(false);
    expect(shouldShowNoApiNotice({ status: 0, contentType: "" })).toBe(false);
  });

  it("names the lane that works without the API", () => {
    expect(NO_API_NOTICE).toContain("pod token");
  });
});

describe("probeAuthApiStatus", () => {
  const res = (status: number, contentType: string | null) => ({
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null) },
  });

  it("reads the status and content type of the session route", async () => {
    const probe = await probeAuthApiStatus(async () => res(405, "application/json"));
    expect(probe).toEqual({ status: 405, contentType: "application/json" });
  });

  it("carries the HTML content type through (the SPA fallback)", async () => {
    const probe = await probeAuthApiStatus(async () => res(200, "text/HTML; charset=utf-8"));
    expect(probe?.contentType).toContain("text/html");
  });

  it("answers null when the probe throws (no verdict, no notice)", async () => {
    const probe = await probeAuthApiStatus(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(probe).toBeNull();
  });

  it("probes the session route with GET and no-store", async () => {
    const seen: Array<{ input: string; init?: RequestInit }> = [];
    await probeAuthApiStatus(async (input, init) => {
      seen.push({ input, init });
      return res(200, "application/json");
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].input).toBe("/api/auth/session");
    expect(seen[0].init?.method).toBe("GET");
    expect(seen[0].init?.cache).toBe("no-store");
  });
});
