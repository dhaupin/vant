import type { Handler } from "../../types";
import { catalogResponse } from "../../lib/compliance";

/**
 * GET /api/compliance - installed declarative compliance packs and the
 * read-only adapter contract capabilities. Public metadata only: no pod
 * origins, no tokens, and no policy changes.
 */
export const onRequestGet: Handler = async () => catalogResponse();
