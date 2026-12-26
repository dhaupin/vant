import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Menu as MenuIcon } from "lucide-react";
import { MODULES } from "./registry";
import { NAV_CATEGORIES, moduleGroups, modulesIn, navRoot, type NavCategoryId } from "./nav";
import { loadUiState, routeToRestore, setUiCategory, setUiRoute } from "./uistate";
import { Footer } from "./Footer";
import { moduleDocsUrl } from "./module-docs";
import { ErrorBoundary } from "./ErrorBoundary";
import { PanelSkeleton } from "./ui";
import { AuthGate } from "./AuthGate";
import { isPublicPage } from "./public-pages";
import { useRouter } from "@tanstack/react-router";
import { actions, getState, useApp } from "../state";
import { Help } from "./Tooltip";
import { closeBoard, setDesiredProperty } from "./events";
import { BUILD_STAMP, stampsAgree, withBuildStamp } from "../lib/build";
import { useProperties } from "./Properties";
import { CommandPalette } from "./CommandPalette";
import { AccountMenu } from "./AccountMenu";
import { AppLink } from "./AppLink";
import { SkipLink } from "./SkipLink";
import { useDoorOpen } from "./conn";
import { useFocusTrap } from "./focus";
import { setDocumentRoute } from "./page-title";
import { timeoutSignal } from "../api";

/**
 * The frame (prd-web.md 3.3): nav + routes render FROM the module
 * registry; property switching rides ?p= (3.4); footer + help layer +
 * loading system + error boundary are frame-owned (10). Modules never
 * edit this file - a new module lands in the registry.
 */

export function Frame({ children }: { children?: React.ReactNode }) {
  const theme = useApp((s) => s.theme);
  const property = useApp((s) => s.property);
  const location = useLocation();
  // (3.3-5c) the nav hierarchy: null = the root (category) sidebar. The
  // last open category is remembered per property (10, ui-state memory).
  const [category, setCategory] = useState<NavCategoryId | null>(() => loadUiState(property).category);
  // The module menu: open by default on desktop, collapsed on phones
  // (viewport economy — CF-dashboard pattern). The burger toggles BOTH
  // sizes: on <sm it opens a left drawer, on ≥sm it collapses/shows
  // the static sidebar.
  const [navOpen, setNavOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 640 : true,
  );

  // theme token application: .dark on <html> (prd-web.md 2.6: tokens via class)
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.classList.toggle("dark", themeIsDark(theme, media.matches));
    };
    apply();
    if (theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    setDocumentRoute(location.pathname);
  }, [location.pathname]);

  // A property switch re-reads ITS remembered sidebar (positions are per
  // property, like the theme prefs).
  useEffect(() => {
    setCategory(loadUiState(property).category);
  }, [property]);

  const openCategory = (id: NavCategoryId | null) => {
    setCategory(id);
    setUiCategory(property, id);
  };

  // A legal page is readable signed out: the gate would answer it with the
  // lander, which is the one moment a person needs the page's own text.
  if (isPublicPage(location.pathname)) {
    return (
      <div className="flex min-h-screen flex-col">
        <SkipLink />
        <header className="border-b border-line bg-surface">
          <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-3">
            <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight">
              <img alt="" className="size-6 rounded-md" src="/vant-bolete-logo-sm.png" />
              Bolete
            </Link>
          </div>
        </header>
        <main id="main" className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
          <ErrorBoundary>
            <Suspense fallback={<PanelSkeleton />}>
              {children}
            </Suspense>
          </ErrorBoundary>
        </main>
        <Footer />
      </div>
    );
  }

  const docsUrl = moduleDocsUrl(location.pathname);

  return (
    <AuthGate>
      <PropertySync />
      <DeployCheck>
      <div className="flex min-h-screen flex-col">
        <SkipLink />
        <TopBar
          property={property}
          navOpen={navOpen}
          onToggleNav={() => setNavOpen((v) => !v)}
          onHome={() => openCategory(null)}
        />
        {/* the frame owns the one SSE connection: property change -> reconnect (3.4) */}
        <BoardConnection property={property} />
        <RouteMemory property={property} />
        <div className="mx-auto flex w-full max-w-5xl flex-1 gap-6 px-4 py-4">
          <SideNav
            open={navOpen}
            onClose={() => setNavOpen(false)}
            category={category}
            onOpenCategory={openCategory}
          />
          <main id="main" className="min-w-0 flex-1">
            <SetupBanner pathname={location.pathname} property={property} />
            {docsUrl ? (
              <p className="mb-1 text-right text-xs">
                <a
                  href={docsUrl}
                  target="_blank"
                  rel="noopener"
                  data-testid="module-docs-link"
                  className="text-ink-soft underline decoration-line underline-offset-2 hover:text-ink"
                >
                  Docs for this page
                </a>
              </p>
            ) : null}
            <ErrorBoundary>
              <Suspense fallback={<PanelSkeleton />}>
                {children}
              </Suspense>
            </ErrorBoundary>
          </main>
        </div>
        <Footer />
      </div>
      </DeployCheck>
    </AuthGate>
  );
}

/** A first-run nudge for a signed-in account that has no pod seat for the
 *  active property yet. It disappears as soon as the seat is bound and stays
 *  off the two pages that own the fix. */
export function themeIsDark(theme: string, systemDark: boolean): boolean {
  return theme === "dark" || (theme === "system" && systemDark);
}

export function SetupBanner({ pathname, property }: { pathname: string; property: string }) {
  const open = useDoorOpen();
  const account = useApp((s) => s.account);
  if (open || !account) return null;
  if (pathname === "/onboarding" || pathname === "/settings") return null;
  return (
    <section
      className="mb-4 rounded-lg border border-accent/40 bg-accent/5 p-4 text-sm"
      data-testid="setup-banner"
    >
      <p className="font-medium">Finish setting up your dashboard</p>
      <p className="mt-1 text-xs text-ink-soft">
        You are signed in as {account.role}, but this browser has no pod seat for{" "}
        <span className="font-mono text-ink">{property}</span> yet. Add a guest token
        so the pages can read live data.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <AppLink
          to="/onboarding"
          className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-paper hover:bg-accent-deep"
        >
          Connect your pod
        </AppLink>
        <AppLink
          to="/settings"
          className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
        >
          Open Settings
        </AppLink>
      </div>
    </section>
  );
}

/** (prd-web.md 10, layer 3) The shell and the bridge must agree on the
 *  deploy stamp. A disagreement is a CDN pinning one half of the deploy
 *  against the other - the honest answer is a stale-deploy state, not a
 *  half-working frame. Unverifiable (a "dev" build) never alarms. */
function DeployCheck({ children }: { children: React.ReactNode }) {
  const [staleApi, setStaleApi] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch(withBuildStamp("/api/build"), { headers: { accept: "application/json" }, signal: timeoutSignal() })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: unknown) => {
        if (!live || !body || typeof body !== "object") return;
        const api = (body as { stamp?: unknown }).stamp;
        if (stampsAgree(BUILD_STAMP, typeof api === "string" ? api : null) === false) {
          setStaleApi(api as string);
        }
      })
      .catch(() => {
        // unreachable bridge: the module pages own their own error states
      });
    return () => {
      live = false;
    };
  }, []);
  if (staleApi) return <StaleDeploy api={staleApi} />;
  return <>{children}</>;
}

function StaleDeploy({ api }: { api: string }) {
  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-6">
      <h1 className="text-lg font-semibold tracking-tight">This page is out of date</h1>
      <p className="text-sm text-ink-soft">
        This page and the server are from different versions of the app. A cached
        copy is holding one side back. Reload to load a matching pair.
      </p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="self-start rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep"
      >
        Reload page
      </button>
      <p className="font-mono text-xs text-ink-soft">
        Page: {BUILD_STAMP} · Server: {api}
      </p>
    </div>
  );
}

/** The active property rides the URL (?p=) so route + view persist (3.4). */
function PropertySync() {
  // Keyed on the ROUTER's ?p=, not on the pathname: the switcher changes
  // only the search (same route), so a pathname-keyed effect never ran on
  // a switch; and the browser URL commits a microtask after the router's
  // location, so re-reading window.location here could see the old URL.
  const property = useLocation().search.p ?? "local";
  useEffect(() => {
    if (getState().property !== property) actions.switchProperty(property);
  }, [property]);
  return null;
}

/** UI-state memory (prd-web.md 10): remember the last module route per
 *  property and restore it when the person lands on the root - unless they
 *  explicitly navigated somewhere (a deep link, or 3.5's returnTo, wins).
 *  Positions, never payloads. */
function RouteMemory({ property }: { property: string }) {
  const router = useRouter();
  const location = useLocation();
  const boot = useMemo(
    () => ({
      path: location.pathname,
      search: typeof window !== "undefined" ? window.location.search : "",
      state: loadUiState(property),
    }),
    // boot-only per property: re-running on every navigation would loop
    // // eslint-disable-next-line react-hooks/exhaustive-deps
    [property],
  );
  useEffect(() => {
    const target = routeToRestore(boot.state, boot.path, MODULES.map((m) => m.route), boot.search);
    if (!target) return;
    const search = new URLSearchParams(window.location.search);
    search.set("p", property);
    router.history.replace(`${target}?${search.toString()}`);
  }, [boot, property, router]);
  useEffect(() => {
    if (location.pathname !== "/") setUiRoute(property, location.pathname);
  }, [property, location.pathname]);
  return null;
}

/** The frame-owned board connection: ONE EventSource per active property
 *  (prd-web.md 3.3 resp. 3). Connects when a pasted token exists OR a
 *  live account session has the pod token bound server-side (P2; the
 *  HttpOnly cookie carries auth). */
function BoardConnection({ property }: { property: string }) {
  const token = useApp((s) => s.tokens[s.property] ?? null);
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const open = !!token || (!!account && bound);
  // the stream lane follows the entered door origin (events.ts
  // streamUrlFor): a newly verified or cleared endpoint must re-open it
  const podEndpoint = useApp((s) => s.podEndpoint);
  useEffect(() => {
    if (!open) return;
    setDesiredProperty(property);
    // sign-out unmounts the frame (or drops `open`): the stream goes with
    // it, or the signed-out tab keeps the pod's SSE slot and the next
    // sign-in reuses the old identity's stream
    return () => closeBoard();
  }, [property, open, podEndpoint]);
  return null;
}

function TopBar({
  property,
  navOpen,
  onToggleNav,
  onHome,
}: {
  property: string;
  navOpen: boolean;
  onToggleNav: () => void;
  onHome: () => void;
}) {
  return (
    <header className="border-b border-line bg-surface">
      <div className="mx-auto flex min-w-0 max-w-5xl items-center gap-3 px-4 py-3">
        <button
          type="button"
          aria-label={navOpen ? "Hide module menu" : "Show module menu"}
          aria-expanded={navOpen}
          onClick={onToggleNav}
          className="shrink-0 rounded-md border border-line p-1.5 text-ink-soft hover:bg-ink/5"
        >
          <MenuIcon size={16} />
        </button>
        {/* the brand mark is also the way back to the root sidebar (5c) */}
        <Link
          to="/"
          onClick={onHome}
          aria-label="Bolete"
          className="flex shrink-0 items-center gap-2 font-semibold tracking-tight"
        >
          {/* (wave 19.25) the 96px cut of the master bolete art: the spot
              renders at 24px, so the browser was pulling the 221KB master
              for a stamp. One small creature, everywhere. */}
          <img
            alt=""
            className="size-6 rounded-md"
            src="/vant-bolete-logo-sm.png"
          />
          <span className="hidden min-[390px]:inline">Bolete</span>
        </Link>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:justify-start">
          <PropertySwitcher active={property} />
          <CommandPalette />
          <AccountMenu />
        </div>
      </div>
    </header>
  );
}

function PropertySwitcher({ active }: { active: string }) {
  const propsQ = useProperties();
  const pending = propsQ.isPending;
  const list = propsQ.data?.properties?.filter((p) => /^[a-z0-9-]{1,40}$/.test(p.id)) ?? [];
  const router = useRouter();
  const choose = (id: string) => {
    if (id === active) return;
    // route + scroll persist; everything data-side re-keys (prd-web.md 3.4).
    // The switch goes through the router's OWN history adapter: the typed
    // search reducer rejects literal objects for an all-optional search
    // schema (v1 quirk), and replace() keeps the router fully in sync.
    router.history.replace(`${router.history.location.pathname}?p=${encodeURIComponent(id)}`);
  };
  if (!pending && list.length === 0) {
    return (
      <Help text="Each connected Vant install is a property. This dashboard cannot list any properties yet. To attach one, add its origin in Pages settings as VANT_PROPERTY_<ID>_ORIGIN. Switching keeps your page and view.">
        <span className="min-w-0 max-w-full truncate rounded-md border border-line px-2 py-1 text-xs text-ink-soft">
          property: <span className="font-mono text-ink">{active}</span>
        </span>
      </Help>
    );
  }
  const attached = list.some((p) => p.id === active);
  const help = pending
    ? "Checking which Vant pods this dashboard can reach. You can switch pods when the list loads."
    : list.length === 1
      ? `One connected property (${list[0].id}). To attach more, add VANT_PROPERTY_<ID>_ORIGIN pairs in Pages settings. They show up here without rebuilding the app.`
      : `${list.length} connected properties. Switching keeps your page, module, and filters, and reconnects live events to the chosen pod.`;
  return (
    <Help text={help}>
      <select
        aria-label="Active property"
        disabled={pending}
        value={active}
        onChange={(e) => choose(e.target.value)}
        className={`h-7 w-full min-w-0 max-w-full truncate rounded-md border px-2 text-xs outline-none ${
          pending
            ? "border-line bg-surface text-ink-soft"
            : attached
              ? "border-line bg-surface text-ink"
              : "border-err/50 bg-err/5 text-err" // honest: URL rides an id the bridge does not serve
        }`}
      >
        {pending ? (
          <option value={active}>{active}</option>
        ) : !attached ? (
          <option value={active}>{active} (not attached)</option>
        ) : null}
        {!pending &&
          list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.id === p.name ? p.id : `${p.name} (${p.id})`}
            </option>
          ))}
      </select>
    </Help>
  );
}

/** Escape closes the phone drawer only, never the desktop sidebar. */
export function shouldCloseMobileNav(key: string, isMobile: boolean): boolean {
  return key === "Escape" && isMobile;
}

function isMobileNavViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") return window.matchMedia("(max-width: 639px)").matches;
  return window.innerWidth < 640;
}

function SideNav({
  open,
  onClose,
  category,
  onOpenCategory,
}: {
  open: boolean;
  onClose: () => void;
  category: NavCategoryId | null;
  onOpenCategory: (id: NavCategoryId | null) => void;
}) {
  const location = useLocation();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 639px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const onChange = (event: MediaQueryListEvent) => setMobile(event.matches);
    setMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (shouldCloseMobileNav(event.key, isMobileNavViewport())) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  useFocusTrap(open && mobile, panelRef);
  // ONE nav truth (registry), two presentations:
  //   ≥sm: static column, burger toggles it open/closed (CF-dashboard)
  //   <sm: left drawer overlay, burger opens, backdrop click closes
  // and two DEPTHS (3.3-5c): the root lists categories, a category lists
  // its modules. Never deeper.
  const active = (route: string) =>
    route === "/" ? location.pathname === "/" : location.pathname.startsWith(route);
  const current = category ? NAV_CATEGORIES.find((c) => c.id === category) ?? null : null;
  const nav = (
    <nav aria-label="Modules" className="w-44 shrink-0 space-y-4 pt-1">
      {current ? (
        <div>
          <button
            type="button"
            onClick={() => onOpenCategory(null)}
            className="mb-1 flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-soft hover:bg-ink/5"
          >
            <ChevronLeft size={13} />
            {current.label}
          </button>
          {moduleGroups(current.id).map((group, gi) => (
            <div key={group.label ?? gi}>
              {group.label ? (
                <p className="mb-1 mt-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                  {group.label}
                </p>
              ) : null}
              <ul className="space-y-0.5">
                {group.items.map((m) => {
                  const Icon = m.icon;
                  return (
                    <li key={m.id}>
                      <Link
                        to={m.route}
                        onClick={onClose}
                        className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-ink/5 ${
                          active(m.route) ? "bg-ink/10 font-medium" : "text-ink-soft"
                        }`}
                      >
                        <Icon size={15} />
                        {m.title}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <div>
          <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
            Modules
          </p>
          <ul className="space-y-0.5">
            {navRoot().map((c) => {
              const Icon = c.icon;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => onOpenCategory(c.id)}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-ink/5 ${
                      modulesIn(c.id).some((m) => active(m.route))
                        ? "bg-ink/5 font-medium text-ink"
                        : "text-ink-soft"
                    }`}
                  >
                    <Icon size={15} />
                    <span className="flex-1 text-left">{c.label}</span>
                    <span className="text-[10px] tabular-nums text-ink-soft">{c.count}</span>
                    <ChevronRight size={13} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!current ? <SitesCrosslinks onClose={onClose} /> : null}
    </nav>
  );
  return (
    <>
      {/* ≥sm static column */}
      <div className={open ? "hidden sm:block" : "hidden"}>{nav}</div>
      {/* <sm drawer: overlay + panel; onClose kills state so a resize to
          desktop never leaves a phantom-open drawer state */}
      <div
        className={`sm:hidden fixed inset-0 z-40 ${open ? "" : "hidden"}`}
        role="dialog"
        aria-modal="true"
        aria-label="Module menu"
      >
        <button
          type="button"
          aria-label="Close module menu"
          onClick={onClose}
          className="absolute inset-0 bg-ink/30"
        />
        <div
          ref={panelRef}
          className="absolute inset-y-0 left-0 w-60 max-w-[80vw] overflow-y-auto border-r border-line bg-surface p-4 shadow-xl"
        >
          {nav}
        </div>
      </div>
    </>
  );
}

/** Frame-owned crosslinks (passes 296/313): one of three crosslinked sites -
 *  the Brain dashboard is THIS surface; out-links ride target=_blank so a
 *  click never nukes an in-flight session. Root sidebar only (5c). */
function SitesCrosslinks({ onClose }: { onClose: () => void }) {
  const links = [
    ["https://vant.creadev.org", "Vant Home"],
    ["https://docs.creadev.org/vant", "Docs"],
    ["https://www.npmjs.com/package/vant-os", "npm"],
    // The status board (vant#260 wave 19): the twelve-surface uptime board.
    ["https://vant.creadev.org/status", "Status"],
    // The ailment checker (vant#260 wave 18): paste CLI output, get the
    // known-issue rows back - dashboard-side crosslink.
    ["https://vant.creadev.org/ailments", "Ailment checker"],
    ["https://creadev.org", "Creadev.org"],
    ["https://github.com/dhaupin/vant/issues", "Contact"],
  ] as const;
  return (
    <div>
      <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        Sites
      </p>
      <ul className="space-y-0.5">
        {links.map(([href, label]) => (
          <li key={href}>
            <a
              href={href}
              rel="noopener"
              target="_blank"
              onClick={onClose}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-ink-soft hover:bg-ink/5"
            >
              {label}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
