declare const __BUILD_STAMP__: string | undefined;

/**
 * The deploy stamp (prd-web.md 10, cache-busting framework, owner directive
 * 2026-10-16). THREE layers, all frame-owned:
 *
 *   1. BUILD-LEVEL - Vite content-hashes every asset and the shell ships
 *      no-store, so a new build is new filenames (vite.config.ts).
 *   2. APP-LEVEL - this stamp is the content hash of the source tree the
 *      shell was built from. Every bridge /api/* call carries it as `?h=`
 *      so no intermediary can serve a response across deploys.
 *   3. FUNCTION-LEVEL - the Pages bridge answers /api/build with the stamp
 *      baked into ITS bundle. If the two ever disagree (a CDN pinning an
 *      old shell against a new functions bundle), the frame renders the
 *      honest stale-deploy state instead of limping on mismatched graphs.
 *
 * No timestamp/query-seed busters: the stamp changes ONLY when content
 * changes.
 */
export const BUILD_STAMP: string =
  typeof __BUILD_STAMP__ === "string" ? __BUILD_STAMP__ : "dev";

/** "dev" is the unversioned build (local dev, tests, a repo checkout that
 *  never ran the build) - it is not a stamp, so verification is skipped
 *  rather than guessed. */
export function isVerifiable(stamp: string | null | undefined): boolean {
  return typeof stamp === "string" && stamp.length > 0 && stamp !== "dev";
}

/** true = shell and API agree; false = STALE DEPLOY; null = cannot verify
 *  honestly (one side unversioned), which never renders a false alarm. */
export function stampsAgree(shell: string, api: string | null | undefined): boolean | null {
  if (!isVerifiable(shell) || !isVerifiable(api)) return null;
  return shell === api;
}

/** Append `?h=<stamp>` to a bridge URL. Relative URLs stay relative (the
 *  browser resolves them); an existing query is preserved. */
export function withBuildStamp(url: string, stamp: string = BUILD_STAMP): string {
  if (!isVerifiable(stamp)) return url;
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(url);
  try {
    const u = new URL(url, "http://stamp.invalid");
    u.searchParams.set("h", stamp);
    return absolute ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}
