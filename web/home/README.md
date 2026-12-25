# vant-home (vant.creadev.org)

The Vant public home site: React pages prerendered at build time by prestruct, plus small browser islands and optional Pages Functions. Everything this app needs lives in this folder. The pod never requires anything under `web/`, and this app never requires the pod's `lib/` graph.

## Pages and routes

| Route | Content |
|-------|---------|
| `/` | Product overview, quick start, MCP command, and FAQ |
| `/install` | npm and Docker install paths, source development path, requirements, and first-run steps |
| `/brain` | Overview of the Bolete dashboard and the public instance |
| `/security` | Private disclosure path and the fail-closed security chain |
| `/showcase` | Public Vant installs and the submission issue composer |
| `/status` | Public surface health. Gated by `VITE_STATUS_LIVE=1`; otherwise shows the maintenance line |
| `/audit` | Combined Struct audit from stamped feeds |
| `/ailments` | Known-issue checker for Vant CLI output, with client-side matching |
| `/changelog` | Build-time rendering of the repo `CHANGELOG.md` |
| `/contact` | Issue composer and project links |
| `/terms` | Terms summary, linked to `LEGAL.md` |
| `/privacy` | Privacy summary, including status monitor and checker API behavior |

`src/walk.mjs` is the single source for the menu, footer, and page-walk order. `src/AppLayout.jsx` and `ssr.config.js` must keep matching page titles and descriptions; the tests pin both.

## Build and test

Use Node 22 (the repo `.nvmrc`). The root package accepts Node 20.19 or newer, below 27.

From the repo root:

```bash
npm run build:home     # regenerates stats and changelog, then runs prestruct build
npm run lint:home      # home checks, style check, and stats check
npm run lint:web       # eslint coverage for web paths
```

From `web/home`:

```bash
npm ci                 # exact-pinned install from package-lock.json
npm run dev            # Vite dev server
npm run build          # prestruct build (no stats or changelog regeneration)
npm run test:run       # Vitest one-shot
npm run lint
```

The build output is `dist/`. `web/home/functions/` and `web/home/migrations/` deploy with the Pages project.

## Cloudflare Pages setup

**Deploy lanes (vant#783).** This app deploys as a Cloudflare Pages project and nothing else: there is no container image and no npm package. The runtime IS the Pages Functions under `functions/` (workerd), and the repo ships no Wrangler config, so a container would have to re-implement that runtime with `wrangler pages dev` and would silently drop the functions it forgot to wire. Any family publish matrix that lists this app must say `docker: false`. `tests/check-web-headers.test.js` pins that no app under `web/` carries a `Dockerfile`: if one is ever added, the pin fails so this decision moves with the artifact.

Create a Pages project connected to this repo with these settings:

| Setting | Value |
|---------|-------|
| Root directory | `web/home` |
| Framework preset | Vite |
| Build command | `node scripts/parse-changelog.mjs && npx prestruct build` |
| Build output directory | `dist` |
| Node version | 22 |

The build command matches `DEPLOY.md`: it regenerates `src/generated/changelog.json` before the build. Run `npm run build:home` from the repo root when generated stats also need refreshing.

No Wrangler config is committed. All bindings and variables belong in Pages project settings. The status monitor needs the `DB` D1 binding plus `STATUS_ADMIN_KEY`, and the visible Status surface needs the `VITE_STATUS_LIVE=1` build variable. The full checklist, route map, and postures live in [functions/README.md](functions/README.md).

The public checker API for agents is documented in [docs/ailments-api.md](docs/ailments-api.md).

## Public copy rules

- Vant ships on npm as `vant-os` (the command is `vant`). The npm package named `vant` is an unrelated Vue UI library: never tell readers to install the bare `vant` package from npm.
- The Docker Hub image is `dhaupin/vant`, with release tags such as `0.8.6` and `latest` for main. Source install is clone plus `npm ci` and `npm link` for development.
- Present npm and Docker as live install paths.
- Node requirements must match the root `package.json`: 20.19 or newer, below 27.
- The site has no analytics and no visitor accounts. The status monitor stores aggregate public endpoint checks in D1, and the ailments checker API computes answers in memory. State these facts plainly and do not claim the site is only static files.
- Use plain English, short sentences, and plain hyphens, not typographic dashes.
