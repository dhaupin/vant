# vant-dashboard (codename: Bolete)

The Vant dashboard: **a guest identity with a browser** (labs/prd-web.md). Everything this app needs lives in this folder - see the self-containment rule (prd-web.md 3.7) and AGENTS.md's web/ boundary (the pod must never require anything here; this app never requires the pod's lib graph).

## Stack (prd-web.md 2.6)

React + Vite + TypeScript, Tailwind v4 tokens, shadcn-style components with **Base UI as the ONLY headless-primitive source**, TanStack Router (frame spine "registry" + routes), Query, Table; zod at the proxy boundary; lucide icons. Motion only where functional.

## Layout

```
src/
  frame/     the ONE set of frame-owned pieces: registry, shell, auth
             gate, footer, help layer, ONE loading system, ONE modal
             system, refusal primitive, error boundary
  modules/   one folder per module (typed manifest; the frame code-splits)
  pages/     404, app-error, terms, privacy
functions/   Cloudflare Pages Worker functions (/api/* proxy contract,
             prd-web.md 3.1) - deployed with this Pages project
```

## Bounds for this scaffold (P1)

- Login is the paste-token gate (memory only); email-OTP accounts land at P2 (prd-web.md 3.5).
- Module routes render from `src/frame/registry.ts`; new module = new folder + one registry row. Nav/tier gating is PRESENTATION only - the door still gates the data.
- SSE fanout, breaker, and the door-visible board render when the Worker functions (3.1) are deployed beside a reachable pod.
- Nav is a two-level category tree (prd-web.md 3.3-5c): the root lists categories (`src/frame/nav.ts`, computed from the registry - never a second list), a category lists its modules, the brand mark and the category header are the way back. Depth stops at two; a category over eight rows gains a render-order subheader instead of a third level.
- UI-state memory (prd-web.md 10): `src/frame/uistate.ts` keeps the last category, the last module route and the last instance per module in localStorage, keyed per property. Positions, never payloads - no token, no draft, nothing the door gated. A boot on `/` restores the remembered route; an explicit deep link (or returnTo) always wins.
- Deploy stamp (prd-web.md 10, cache-busting framework): the shell bakes `__BUILD_STAMP__` at build time (Cloudflare Pages' `CF_PAGES_COMMIT_SHA`, or `VANT_BUILD_STAMP`), every bridge `/api/*` call carries it as `?h=`, and `GET /api/build` answers the bridge's own stamp. A mismatch renders the stale-deploy state ("hard refresh") instead of limping on a half-old deploy; an unversioned build ("dev") never raises a false alarm.

## Commands

```bash
npm install        # inside this folder (never at the repo root)
npm run dev        # vite dev server
npm run build      # tsc --noEmit && vite build -> dist/
npm run typecheck
```

## Linting

Linting is the POD's job. From the repo root:

```bash
npm run lint:web    # eslint web/dashboard/{src,test,functions} + web/relay/{src,functions}
```

`lint:web` resolves the root eslint config and typescript-eslint, covering
exactly the file set this app used to alias. The app's own `lint` script was
removed (issue #473): a fresh `npm ci --prefix web/dashboard` has no eslint
binary, so that script only worked when the root install happened to exist.
