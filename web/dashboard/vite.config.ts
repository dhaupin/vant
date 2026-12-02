import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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
  plugins: [react(), tailwindcss()],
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
