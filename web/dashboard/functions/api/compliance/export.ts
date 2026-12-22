import type { Handler } from "../../types";
import { exportEvidence } from "../../lib/compliance";
import { methods } from "../../lib/methods";

/**
 * GET /api/compliance/export?pack=<id>&p=<property> - run the read-only
 * allowlisted evidence queries a declarative pack declares and return a
 * self-attested export with a sha256 digest. GET only; never writes
 * policy. Typed refusals cover a bad id, missing origin or token, open
 * breaker, pod refusal, and oversized or unreadable answers.
 */
export const onRequestGet: Handler = (context) => exportEvidence(context);

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
