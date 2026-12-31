import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { NO_API_WHY, probeFailure } from "../src/modules/status/model";
import { NO_API_NOTICE } from "../src/frame/signin-failure";

/**
 * The Status cards must not blame a healthy pod for this site's missing API
 * (T1279).
 *
 * Measured on a real static-only deploy (the built `dist` with no `functions/`):
 * `GET /api/health` answered the SPA shell (HTML, 200), so the card read
 * "The pod sent a reply this page could not read. Check that the pod is
 * running, then try again." - while the pod was fine and the missing piece was
 * this site's own API. A reader follows that sentence to the wrong machine.
 *
 * The three verdicts are: unreachable (no answer), refused (the API answered and
 * said no), and "this site has no API" (a shell page, a 404/405/501).
 */

const shape = () => new ApiError("The pod sent a reply this page could not read.", "shape", 200);
const http = (status: number) => new ApiError(`refused ${status}`, "refused", status);
const net = () => new ApiError("no answer", "network");

describe("probeFailure", () => {
  it("I1 the SPA shell on an /api path is THIS SITE's missing API, not a pod fault", () => {
    const kind = probeFailure(shape());
    expect(kind.s).toBe("refused");
    expect("why" in kind ? kind.why : "").toContain(NO_API_WHY);
    expect("why" in kind ? kind.why : "").not.toContain("Check that the pod is running");
  });

  it("I2 a 404/405/501 is the same verdict, and names the status", () => {
    for (const status of [404, 405, 501]) {
      const kind = probeFailure(http(status));
      expect(kind.s).toBe("refused");
      expect("why" in kind ? kind.why : "").toContain(NO_API_WHY);
      expect("why" in kind ? kind.why : "").toContain(String(status));
    }
  });

  it("I3 a typed refusal from a live API keeps the door's own words (no over-reach)", () => {
    const kind = probeFailure(http(403));
    expect(kind.s).toBe("refused");
    expect("why" in kind ? kind.why : "").toBe("refused 403");
    expect("why" in kind ? kind.why : "").not.toContain(NO_API_WHY);
  });

  it("I4 no answer at all is still 'offline' (the pod is down, not the API)", () => {
    expect(probeFailure(net()).s).toBe("offline");
    expect(probeFailure(new Error("boom")).s).toBe("offline");
  });

  it("I5 the two no-API sentences agree on the lane that works", () => {
    // The sign-in notice and the status card describe the same deploy; they must
    // not drift into two different stories.
    expect(NO_API_WHY).toContain("without its API");
    expect(NO_API_NOTICE).toContain("without its API");
  });
});
