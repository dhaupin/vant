import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * (dev parity) The vendored contracts under `functions/lib/*-contract.cjs` are
 * CommonJS. Rollup converts them for the production build, but Vite's dev
 * server serves the file raw: `module is not defined`, and every named import
 * from it fails to LINK, so the whole SPA never boots - a blank page with no
 * console error. Measured on `npm run dev`: `import('/src/main.tsx')` answered
 * "The requested module '/functions/lib/traveler-contract.cjs?import' does not
 * provide an export named 'TRAVEL_CODES'".
 *
 * This plugin wraps a contract into ESM for the dev server only, and reads
 * the exported names from the module's own `module.exports = { ... }` block,
 * so a kit bump adds an export without an edit here. Production is untouched
 * (`apply: "serve"`).
 */
function cjsContracts(): Plugin {
  return {
    name: "vant-cjs-contracts",
    apply: "serve",
    enforce: "pre",
    transform(code, id) {
      const file = String(id).split("?")[0];
      if (!/\/functions\/lib\/[a-z0-9-]+-contract\.cjs$/.test(file)) return null;
      const exported = /module\.exports\s*=\s*\{([\s\S]*?)\}\s*;/.exec(code);
      if (!exported) return null;
      const keys = exported[1]
        .split(",")
        .map((part) => part.trim().split(/[:=]/)[0].trim())
        .filter((k) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k));
      // The body runs in its own scope: the contract declares its own top-level
      // `const TRAVEL_VERSION`, which would collide with the re-export below.
      return [
        "const module = { exports: {} };",
        "const exports = module.exports;",
        "(function () {",
        code,
        "})();",
        "const __vantCjs = module.exports;",
        "export default __vantCjs;",
        ...keys.map((k) => `export const ${k} = __vantCjs.${k};`),
      ].join("\n");
    },
  };
}

/**
 * (prd-web.md 10, cache-busting framework) The deploy stamp. The shell bakes
 * it at build time; the Pages bridge answers the same value from ITS runtime
 * env (/api/build). Cloudflare Pages supplies CF_PAGES_COMMIT_SHA to both
 * sides of a deploy, so the two agree on a matched deploy and disagree when a
 * CDN pins an old shell against a new functions bundle. `VANT_BUILD_STAMP`
 * overrides it (self-hosted bridges that do not run on Pages). No stamp means
 * "dev" - unverifiable, never a false alarm. It changes only when the content
 * does, never per request.
 */
const stampOf = (env: Record<string, string>): string => {
  const raw = env.VANT_BUILD_STAMP || env.CF_PAGES_COMMIT_SHA || "";
  return raw ? raw.slice(0, 16) : "dev";
};

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), cjsContracts()],
  define: { __BUILD_STAMP__: JSON.stringify(stampOf(loadEnv(mode, ".", ""))) },
  build: {
    outDir: "dist",
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
                name: "framework-react",
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
                name: "framework-tanstack",
                test: /[\\/]node_modules[\\/]@tanstack[\\/]/,
            },
            {
                name: "framework-zod",
                test: /[\\/]node_modules[\\/]zod[\\/]/,
            },
          ],
        },
      },
    },
  },
}));
