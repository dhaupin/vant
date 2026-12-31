# vant-dashboard (codename: Bolete)

The Vant dashboard: **a guest identity with a browser**. Everything this app needs lives in this folder. The one-way boundary holds in both directions: the pod never requires anything under `web/`, and this app never requires the pod's `lib/` graph. See `labs/prd-web.md` for the design source.

## Stack

React 19, Vite, and TypeScript with Tailwind v4 tokens. Local UI primitives use **Base UI as the only headless-primitive source**. TanStack Router owns the frame routes and TanStack Query owns server state. Zod validates the proxy boundary, and lucide-react provides icons. Motion is used only where it has a function.

## Layout

```
src/
  frame/     frame-owned pieces: registry, shell, auth gate, footer,
             help layer, loading and modal primitives, refusal, error boundary
  modules/   one folder per module (typed manifest; the frame code-splits)
  pages/     404, app-error, terms, privacy
functions/   Cloudflare Pages Functions (/api/* bridge and account routes,
             deploy stamp, audit, relay mount) - deployed with this project
```

## Current behavior

- Sign-in uses an email one-time code when `BOLETE_KV` and an email sender are configured. The account session lives on the server; the browser holds an opaque HttpOnly session cookie. A saved instance profile is stored sealed in IndexedDB under a non-extractable device key (see `src/lib/profile-store.ts`).
- When email sign-in is not configured, the login panel falls back to a pasted guest token. With an admin account, an operator can also bind a short-lived `vopcap_` operator seat with `vant guest seat --name dashboard`.
- A guest token bound to an account session is stored on the server. Without an account session, the token stays in this tab's session storage and clears when the tab closes. It is never logged.
- Module routes render from `src/frame/registry.ts`. A new module is a new folder plus one registry row. Nav and tier gating are presentation only; the pod door still gates the data.
- Nav is a two-level category tree (`src/frame/nav.ts`, computed from the registry, never a second list). The root lists categories, a category lists its modules, and the brand mark or category header returns to the root. Depth stops at two.
- UI-state memory (`src/frame/uistate.ts`) keeps the last category, module route, and per-module instance in localStorage, keyed per property. It stores positions, not payloads, tokens, or drafts. A deep link or return target always wins over the remembered route.
- The deploy stamp (`src/lib/build.ts`) is baked at build time from `CF_PAGES_COMMIT_SHA` or `VANT_BUILD_STAMP`. Every bridge `/api/*` call carries it as `?h=`, and `GET /api/build` returns the bridge's own stamp. A mismatch shows the stale-deploy state instead of running a mixed deploy. An unversioned or `dev` build never raises a false alarm.
- The live board keeps filters, search, status, and copy link in the page URL, stores saved views per property and seat in browser storage, opens event details in a focus-trapped drawer with pins, and shows an unread count in the tab title while paused. A property switch clears old events. The Audit page filters the app inbox and exports shown pod ledger rows as CSV or JSON.
- The SSE stream, per-property circuit breaker, and deploy stamp are served by `functions/`. When the functions are not deployed, the app shows honest offline states instead of fake data.

## Help and docs

- Help markers use the shared `Help` component from `src/frame/Tooltip.tsx`. The label or control stays intact and the `?` marker is a separate button next to it, or stands alone when there is no label. Every module entry file and module folder carries at least one marker, and the Settings toggle shows or hides them. Help copy stays plain, short, and free of en and em dashes.
- Accessibility: signed-in pages and the lander carry a skip link and a `main` anchor. Overlays trap Tab and skip hidden or disabled controls. Body text meets WCAG AAA contrast (7:1) and controls meet AA (4.5:1) in both themes. Motion stops under `prefers-reduced-motion`.
- Every module page shows a **Docs for this page** link to its section in `docs/dashboard/modules.md`. `src/frame/module-docs.ts` derives the anchor from the registry module id, with overrides for the two headings that differ, and `test/module-docs.test.ts` pins the mapping.
- Shared confirmation dialogs use `Modal` from the same file and pass explanatory `detail` copy. `test/help-coverage.test.ts` pins both rules.
- User docs live in `docs/dashboard/` with the compact route reference in `docs/reference/dashboard.md`. `docs/dashboard/tool-map.md` is generated from `labs/dashboard-coverage.json` by `node scripts/gen-dashboard-tool-map.js`.

## Functions and settings

`web/dashboard/functions/README.md` lists every route and environment variable. The minimum setup is one `VANT_PROPERTY_<ID>_ORIGIN` per pod. Add `VANT_PROPERTY_<ID>_NAME` to label a property in the switcher.

Accounts and dashboard state need the `BOLETE_KV` binding plus an email sender (`RESEND_API_KEY` with `EMAIL_FROM`, or `EMAIL_WEBHOOK_URL`). Set `VANT_EMAIL_SALT` with a long random value. The relay mount is optional and uses `VANT_RELAY_ENABLED=1` and `VANT_RELAY_GATE_KEY`. All of these live in Pages project settings, never in code. The repo ships no Wrangler config.

## Commands

Run these inside `web/dashboard` (never at the repo root):

```bash
npm ci             # exact-pinned install; do not use npm install
npm run dev        # Vite dev server
npm run build      # tsc -b --noEmit && vite build -> dist/
npm run typecheck
npm run test       # Vitest run
```

`build`, `typecheck`, and `test` each start with `node ../../scripts/require-app-deps.js`. Without `npm ci` that guard stops and names the command, instead of letting a root-resolved `tsc` report `Cannot find module 'react'` - a missing install that reads as broken code. The other apps (`web/relay`, `web/home`) carry the same guard.

Use Node 22 (the repo `.nvmrc`). The root package accepts Node 20.19 or newer, below 27; the Cloudflare Pages build uses Node 22.

## Deploy

Create a Cloudflare Pages project connected to this repo:

| Setting | Value |
|---------|-------|
| Root directory | `web/dashboard` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | 22 |

**Deploy lanes (vant#783).** This app deploys as a Cloudflare Pages project and nothing else: there is no container image and no npm package. The runtime IS the Pages Functions under `functions/` (workerd), and the repo ships no Wrangler config, so a container would have to re-implement that runtime with `wrangler pages dev` and would silently drop the functions it forgot to wire. Any family publish matrix that lists this app must say `docker: false`. `tests/check-web-headers.test.js` pins that no app under `web/` carries a `Dockerfile`: if one is ever added, the pin fails so this decision moves with the artifact.

`functions/` deploys automatically with the project. Set the property origins and optional bindings from `functions/README.md` in Pages settings for both Production and Preview. Do not put `VITE_*` private values in code or build settings: Vite inlines them into the public browser bundle.

## Linting

Linting runs from the repo root:

```bash
npm run lint:web    # eslint web/dashboard/{src,test,functions} + web/relay/{src,functions}
```

The app has no local eslint dependency, so a local lint script would only work when the root install exists (issue #473).
