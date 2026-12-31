import { useEffect, useRef, useState } from "react";
import { actions, useApp, useAppRaw } from "../../state";
import { readToolsCount } from "../onboarding";
import { useOperatorSeat } from "../../frame/conn";
import { loadDashboardSettings, saveDashboardSettings } from "../../lib/dashboard-settings";
import { Help } from "../../frame/Tooltip";
import { AppLink } from "../../frame/AppLink";
import { clearUiState } from "../../frame/uistate";
import { ConfirmationModal } from "./confirm";
import { readCapsBody, readRelayPosture } from "./relay-posture";
import { DOOR_DENIED_COPY, DOOR_DOWN_COPY, classifyDoorFailure, readHealthBody } from "./door-probe";
import { relayCaps, E2E_LAW, ApiError, timeoutSignal, type RelayCaps as ApiRelayCaps } from "../../api";
import { exportProfile, importProfile, isLocalPodHost } from "../../lib/profile";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Relay posture (prd-relay.md 4.0 - "participate as a relay" lives in
 * settings). HONEST BY CONSTRUCTION: the browser cannot flip this toggle
 * - it is the operator's deploy posture (Pages env), so this card READS
 * the deploy's public capabilities and states what it sees. No fake
 * switch, ever (the pass-217 honesty directive).
 */
type Caps = {
  relay: string;
  flavor: string;
  gated: boolean;
  gateReady: boolean;
  e2e: string;
  events: string;
};

/** Turn the edge's one long event sentence into short, plain clauses.
 *  Unknown event strings pass through unchanged so the page never hides
 *  what a different relay reports. */
function plainRelayEvents(events: string): string {
  if (
    events ===
    "bridge families served: relay.sync (ingest), relay.lost (beacon), relay.call (api bridge); relay.hop forwards; rides decode at the pod"
  ) {
    return "sync (relay.sync), activity signals (relay.lost), and API bridge calls (relay.call). It forwards hops (relay.hop); the pod decodes rides.";
  }
  return events;
}

/** the usage side (prd-relay.md 6.1): the USER'S own reach choice -
 *  persisted, theirs alone. LIVE since the P6b rung: with an e2e key
 *  bound (the /pairing redeem's one-time delivery) door calls ride the
 *  SEALED lane; without one, ON names intent and traffic stays on the
 *  direct pod bridge (stated plainly, never fake-routed). */
function RelayUsage() {
  const on = useApp((s) => s.relayUsage);
  const boundKey = useApp((s) => s.channelKeys[s.property] ?? null);
  const podEndpoint = useApp((s) => s.podEndpoint);
  return (
    <div className="text-sm">
      <Help text="When on and an encryption key is bound, requests are sealed and sent through this site's relay at /api/r/relay, unless a direct pod address is saved. If the relay fails, requests fall back to the direct pod bridge. Turn it off to always connect directly.">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={on}
            onChange={(e) => actions.setRelayUsage(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            Reach this pod <span className="font-medium text-ink">through the relay route</span> when
            one is set up (off = connect directly)
          </span>
        </label>
      </Help>
      <p className="mt-2 text-ink-soft">
        {on
          ? "Saved to your profile. " +
            (podEndpoint
              ? "A direct pod address is saved, so calls go straight to that pod and skip the relay route."
              : boundKey
                ? "An encryption key is set, so requests are sealed with the pod's key and sent through this site's relay. If that fails, they go straight to the pod. The Chain page shows which route ran."
                : "No encryption key is set yet. Get one on the Pairing page to seal requests. Until then, requests go straight to the pod.")
          : "Direct connection. Turn this on to send sealed requests through a relay when one is ready."}
      </p>
    </div>
  );
}

/**
 * Saved relay origin: the user enters an origin, the card verifies it LIVE
 * against that relay's PUBLIC capabilities page (cross-origin readable by
 * contract - caps are secrets-free), and saves it as a local record. Sealed
 * calls from this browser ride this site's relay at /api/r/relay; the saved
 * origin is planning metadata, not an exec path.
 */
type RelayCaps = {
  relay: string;
  flavor: string;
  gated: boolean;
  gateReady: boolean;
  e2e: string;
  events: string;
};

/**
 * (wave 19.25) THE POD ENDPOINT CARD: the user's own vant door origin,
 * entered + verified LIVE (the door's /health, then /mcp/tools — both
 * honest GETs the door serves; the door's own CORS posture decides what
 * the browser may read). When saved, exec + the board stream ride the
 * door BROWSER-DIRECT (api.execDoorDirect / events.streamUrlFor) — the
 * dashboard then knows where to connect. Never a blind origin: save =
 * verify; clear = empty, and every reach returns to the edge bridge.
 */
function PodEndpointCard() {
  // (2026-12-14) a CORS refusal and an outage both read as "Failed to fetch";
  // the classifier names the real one before the card does.

  const saved = useApp((s) => s.podEndpoint);
  const [draft, setDraft] = useState(saved);
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "ok"; origin: string; tools: number }
    | { kind: "bad"; why: string }
  >({ kind: "idle" });

  // One probe at a time: the ticket drops a stale answer after a newer check
  // or unmount. Enter calls the same guard as the button.
  const checkSeq = useRef(0);
  useEffect(() => () => {
    checkSeq.current += 1;
  }, []);

  const verify = () => {
    if (state.kind === "checking") return;
    const ep = draft.trim().replace(/\/+$/, "");
    if (!ep) {
      checkSeq.current += 1;
      actions.setPodEndpoint("");
      setState({ kind: "bad", why: "Cleared. Connections now use this site's shared connection." });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(ep);
    } catch {
      checkSeq.current += 1;
      setState({ kind: "bad", why: "Enter the full address, starting with http:// or https://." });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      checkSeq.current += 1;
      setState({ kind: "bad", why: "Use http:// or https:// for the pod address." });
      return;
    }
    // The same reach law the state and the direct call enforce: a plain http
    // address is for a loopback or private-LAN pod only, never a public host.
    if (parsed.protocol === "http:" && !isLocalPodHost(parsed.hostname)) {
      checkSeq.current += 1;
      setState({
        kind: "bad",
        why: "Plain http:// only works for a pod on your local network. Use https:// for any other address. Nothing was saved.",
      });
      return;
    }
    const origin = parsed.origin;
    const seq = ++checkSeq.current;
    setState({ kind: "checking" });
    fetch(origin + "/health", { signal: timeoutSignal(8_000) })
      // A 200 with HTML (a non-pod host) reads as null here, so it lands on
      // "does not look like a Vant pod" and never in the door-failure catch.
      .then((r) => readHealthBody(r))
      .then(async (health) => {
        if (checkSeq.current !== seq) return;
        if (!health || health.status !== "ok") {
          setState({ kind: "bad", why: "This address answered, but it does not look like a Vant pod. Nothing was saved." });
          return;
        }
        try {
          const t = await fetch(origin + "/mcp/tools", { signal: timeoutSignal(8_000) });
          const j: unknown = await t.json().catch(() => null);
          if (checkSeq.current !== seq) return;
          const n = readToolsCount(t.ok, j);
          if (n === null) {
            setState({ kind: "bad", why: "The pod health check worked, but its actions list did not answer correctly. Nothing was saved." });
            return;
          }
          actions.setPodEndpoint(origin);
          setState({ kind: "ok", origin, tools: n });
        } catch {
          if (checkSeq.current !== seq) return;
          setState({
            kind: "bad",
            why: "The pod answered its health check, so it is up, but this browser cannot read its actions list: the pod does not allow this page's origin. Set the pod's VANT_MCP_CORS_ORIGINS to this page's exact origin, or use This site's connection. Nothing was saved.",
          });
        }
      })
      .catch(async () => {
        if (checkSeq.current !== seq) return;
        // One bare "Failed to fetch" covers two different causes. Ask which
        // one this is before naming it (door refused the origin vs no answer).
        const failure = await classifyDoorFailure(origin);
        if (checkSeq.current !== seq) return;
        setState({ kind: "bad", why: failure === "denied" ? DOOR_DENIED_COPY : DOOR_DOWN_COPY });
      });
  };

  return (
    <div className="text-sm">
      <FieldLabel
        className="block"
        htmlFor="pod-endpoint-url"
        label={<span className="text-ink-soft">Pod address:</span>}
        help="Enter the pod door address, such as http://localhost:3457. Check and save reads /health and /mcp/tools first and saves the address only when both answers look like a Vant pod."
      />
      <div className="mt-1 flex gap-2">
        <input
          id="pod-endpoint-url"
          type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                verify();
              }
            }}
            placeholder="http://localhost:3457"
            className="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <Help text="Reads the pod address for /health and /mcp/tools. A wrong scheme, an unhealthy answer, or an unreachable host is refused and nothing is saved.">
            <button
              onClick={verify}
              disabled={state.kind === "checking"}
              className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {state.kind === "checking" ? "Checking…" : "Check and save"}
            </button>
          </Help>
      </div>
      <p className="mt-2 text-ink-soft">
        {state.kind === "checking" && <span>Checking the pod address...</span>}
        {state.kind === "idle" && saved && (
          <span>
            Saved <span className="font-mono text-ink">{saved}</span>. Requests and live events go
            straight to this pod. Not checked on this visit; choose Check and save to test it again.
          </span>
        )}
        {state.kind === "idle" && !saved && (
          <span>No pod address saved. This dashboard uses this site's shared connection.</span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Verified. The pod at <span className="font-mono text-ink">{state.origin}</span> answers
            with {state.tools} action{state.tools === 1 ? "" : "s"}. Requests now go straight there;
            the Chain page shows this route. If the pod requires a key, this browser may still be
            refused; the pod's own rules apply.
          </span>
        )}
      </p>
    </div>
  );
}

function RelayEndpoint() {
  const saved = useApp((s) => s.relayEndpoint);
  const [draft, setDraft] = useState(saved);
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "ok"; caps: RelayCaps }
    | { kind: "bad"; why: string }
  >({ kind: "idle" });

  const verify = () => {
    const ep = draft.trim().replace(/\/+$/, "");
    if (!ep) {
      actions.setRelayEndpoint("");
      setState({ kind: "bad", why: "Cleared. The saved relay origin is removed from this browser." });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(ep);
    } catch {
      setState({ kind: "bad", why: "Enter the full address, starting with https://." });
      return;
    }
    if (parsed.protocol !== "https:") {
      setState({ kind: "bad", why: "Use https:// for a public relay." });
      return;
    }
    setState({ kind: "checking" });
    fetch(parsed.origin + "/api/r/capabilities", { signal: timeoutSignal(8_000) })
      .then(async (r) => {
        if (r.status === 404) {
          setState({ kind: "bad", why: "This address answered, but it is not a relay." });
          return;
        }
        if (!r.ok) {
          setState({ kind: "bad", why: `The relay answered with an error (HTTP ${r.status}).` });
          return;
        }
        const caps = (await readCapsBody(r)) as RelayCaps | null;
        if (!caps) {
          // answered, but not with a caps page: a "no answer" line would be false
          setState({ kind: "bad", why: "This relay answered, but its capabilities reply could not be read. Nothing was saved." });
          return;
        }
        if (caps.relay !== "r/2" || caps.e2e !== "envelope-required") {
          setState({ kind: "bad", why: "This relay is not compatible. This dashboard needs relay r/2 and requires encryption." });
          return;
        }
        actions.setRelayEndpoint(parsed.origin);
        setState({ kind: "ok", caps });
      })
      .catch(() => setState({ kind: "bad", why: "No answer from this relay. Check the URL or try again later." }));
  };

  return (
    <div className="text-sm">
      <FieldLabel
        className="block"
        htmlFor="relay-endpoint-url"
        label={<span className="text-ink-soft">Saved relay origin (local record):</span>}
        help="Enter an HTTPS relay origin to save as a local record in this browser. Check and save reads its public /api/r/capabilities page and requires relay r/2 with envelope encryption."
      />
      <div className="mt-1 flex gap-2">
        <input
          id="relay-endpoint-url"
          type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="https://relay.example.com"
            className="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <Help text="Checks the relay's public capabilities and saves the origin only when it speaks relay r/2 and requires encryption.">
            <button
              onClick={verify}
              className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Check and save
            </button>
          </Help>
      </div>
      <p className="mt-2 text-ink-soft">
        {state.kind === "checking" && <span>Checking the relay...</span>}
        {state.kind === "idle" && saved && <span>Saved relay origin <span className="font-mono text-ink">{saved}</span>. Not checked on this visit; choose Check and save to test it again.</span>}
        {state.kind === "idle" && !saved && <span>No relay origin saved.</span>}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Verified: <span className="font-mono text-ink">{state.caps.flavor}</span>, relay{" "}
            <span className="font-mono text-ink">{state.caps.relay}</span> - request signatures{" "}
            {state.caps.gated ? "required" : "not required"}, shared secret{" "}
            {state.caps.gateReady ? "set" : "missing"}. What it carries:{" "}
            {plainRelayEvents(state.caps.events)}
          </span>
        )}
      </p>
      <p className="mt-2 text-ink-soft">
        Relays carry encrypted data only. Your profile's encryption key is set
        on the Pairing page and stays in this browser. This relay is one hop; it
        never holds your key.
      </p>
    </div>
  );
}

/**
 * (P6b) THE CHAIN EDITOR (prd-relay.md 3.3): the user's ordered hop list,
 * hand-curated by decision. Add = verify the origin's LIVE PUBLIC caps
 * (the one cross-origin fetch the chain contract allows, and only there),
 * badge each hop from its OWN read, remove/reorder freely. Non-sensitive
 * entries only (origins + caps metadata), persisted like the reach prefs.
 */
function ChainEditor() {
  const chain = useApp((s) => s.chain);
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "added"; origin: string; flavor: string; e2e: string }
    | { kind: "bad"; why: string }
  >({ kind: "idle" });

  // One check at a time, same rule as the pod address card: Enter and click
  // share the guard, and only the newest answer may add a hop.
  const addSeq = useRef(0);
  useEffect(() => () => {
    addSeq.current += 1;
  }, []);

  const add = async () => {
    if (state.kind === "checking") return;
    const origin = draft.trim().replace(/\/+$/, "");
    if (!origin) {
      addSeq.current += 1;
      setState({ kind: "bad", why: "Enter a relay address." });
      return;
    }
    if (!/^https:\/\//.test(origin)) {
      addSeq.current += 1;
      setState({ kind: "bad", why: "Use an HTTPS address. Relays cannot use HTTP." });
      return;
    }
    const seq = ++addSeq.current;
    setState({ kind: "checking" });
    try {
      const caps: ApiRelayCaps = await relayCaps(origin);
      if (addSeq.current !== seq) return;
      actions.addHop({ origin: origin.replace(/\/+$/, ""), flavor: caps.flavor, e2e: caps.e2e ?? E2E_LAW });
      setState({ kind: "added", origin: origin.replace(/\/+$/, ""), flavor: caps.flavor, e2e: caps.e2e ?? E2E_LAW });
      setDraft("");
    } catch (e) {
      if (addSeq.current !== seq) return;
      const why = e instanceof ApiError ? e.message : "No answer from this address.";
      setState({ kind: "bad", why });
    }
  };

  return (
    <div className="text-sm">
      <FieldLabel
        className="block"
        htmlFor="relay-hop-url"
        label={<span className="text-ink-soft">Relay address (HTTPS; must support relay version r/2 with encryption):</span>}
        help="Add one relay hop to your browser's saved route plan. The relay is checked first and is saved only when it speaks r/2 and requires encryption. Saved hops are planning records; sealed calls from this browser use this site's relay at /api/r/relay."
      />
      <div className="mt-1 flex gap-2">
        <input
          id="relay-hop-url"
          type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void add();
              }
            }}
            placeholder="https://relay.example.com"
            className="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <Help text="Verifies the relay's public capabilities, then adds it to the route list. A failed check leaves the list unchanged.">
            <button
              onClick={() => void add()}
              disabled={state.kind === "checking" || !draft.trim()}
              className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {state.kind === "checking" ? "Checking…" : "Check and add"}
            </button>
          </Help>
      </div>
      <p className="mt-2 text-xs text-ink-soft">
        {state.kind === "added" && (
          <span className="text-moss">
            ✓ Relay checked and added: {state.flavor}, encryption{" "}
            {state.e2e === E2E_LAW ? "required" : "not required"}.
            {state.e2e !== E2E_LAW ? " Calls through this relay will be refused because it does not require encryption." : ""}
          </span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "checking" && <span>Checking the relay…</span>}
        {state.kind === "idle" && <span>Saved hops are local planning records. Sealed requests from this browser go from the browser to this site's relay at /api/r/relay and then to the pod; saved relays carry encrypted data and never hold your key.</span>}
      </p>
      <div className="mt-3 space-y-2">
        {chain.length === 0 ? (
          <p className="text-xs text-ink-soft">No relays yet. Traffic goes straight to the pod.</p>
        ) : (
          chain.map((hop, i) => (
            <div key={hop.id} className="flex flex-wrap items-center gap-2 rounded border border-line bg-paper px-2 py-1">
              <span className="font-mono text-xs text-ink">{i + 1}.</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{hop.origin}</span>
              <span className="text-[10px] text-ink-soft">{hop.flavor}</span>
              <span
                title={hop.e2e}
                className={
                  "rounded border px-1.5 py-0.5 text-[10px] " +
                  (hop.e2e === E2E_LAW
                    ? "border-moss/40 bg-moss/10 text-moss"
                    : "border-err/40 bg-err/5 text-err")
                }
              >
                {hop.e2e === E2E_LAW ? "encryption required" : "encryption not required"}
              </span>
              <Help text="Move this hop earlier in the route order.">
                <button
                  onClick={() => actions.moveHop(hop.id, -1)}
                  disabled={i === 0}
                  className="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-ink/5 disabled:opacity-30"
                  aria-label="move relay up"
                >
                  ↑
                </button>
              </Help>
              <Help text="Move this hop later in the route order.">
                <button
                  onClick={() => actions.moveHop(hop.id, 1)}
                  disabled={i === chain.length - 1}
                  className="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-ink/5 disabled:opacity-30"
                  aria-label="move relay down"
                >
                  ↓
                </button>
              </Help>
              <Help text="Removes this relay from your saved route now. You can add it again with a fresh check.">
                <button
                  onClick={() => actions.removeHop(hop.id)}
                  className="rounded border border-err/30 px-1.5 py-0.5 text-[10px] text-err hover:bg-err/5"
                >
                  Remove
                </button>
              </Help>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * (pass 273, prd-relay.md §2.2) THE SOVEREIGN PROFILE TRANSPORT: the
 * instance profile rides ONE passphrase-sealed file (bolete-profile.enc,
 * the horcrux pattern, web scale) — chain, channel keys, pod guest
 * identities (inside the seal only), reach choice. Export = a download;
 * import = typed-open + merge (never clobbering what this tab holds).
 * No passphrase ever crosses the wire; a wrong one opens to nothing.
//
// (wave 19.25) the pod door origin rides the seal too — it is a route
// pref owned by the same profile (tokens + keys + hops + reach + door).
 */
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function SovereignProfileCard() {
  const app = useAppRaw();
  const [expPass, setExpPass] = useState("");
  const [impPass, setImpPass] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const carrying = Object.keys(app.tokens).filter((p) => app.tokens[p]);

  const doExport = async () => {
    try {
      const assets = {
        chain: app.chain,
        channelKeys: app.channelKeys,
        tokens: app.tokens,
        relayUsage: app.relayUsage,
        podEndpoint: app.podEndpoint || undefined,
      };
      const out = await exportProfile(assets, expPass);
      const blob = new Blob([out.text], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = out.filename;
      a.click();
      URL.revokeObjectURL(url);
      setNote(`Exported ${out.filename}: ${plural(carrying.length, "pod access token", "pod access tokens")}, ${plural(Object.keys(app.channelKeys).length, "encryption key", "encryption keys")}, ${plural(app.chain.length, "relay", "relays")}${app.podEndpoint ? ", and your pod address" : ""}. Only this passphrase opens the file. Nothing readable leaves this tab.`);
      setExpPass("");
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Export failed.");
    }
  };

  const doImport = async (data: string) => {
    try {
      const p = await importProfile(data, impPass);
      let tok = 0, key = 0, hop = 0;
      for (const [prop, tk] of Object.entries(p.tokens)) {
        if (!app.tokens[prop]) { actions.setToken(prop, tk); tok++; }
      }
      for (const [prop, ck] of Object.entries(p.channelKeys)) {
        if (!app.channelKeys[prop]) { actions.bindChannelKey(prop, ck); key++; }
      }
      for (const h of p.chain) {
        if (!app.chain.some((x) => x.origin === h.origin)) { actions.addHop({ origin: h.origin, flavor: h.flavor, e2e: h.e2e }); hop++; }
      }
      if (p.relayUsage && !app.relayUsage) actions.setRelayUsage(true);
      if (p.podEndpoint && !app.podEndpoint) actions.setPodEndpoint(p.podEndpoint);
      setNote(`Imported: ${plural(tok, "pod access token", "pod access tokens")}, ${plural(key, "encryption key", "encryption keys")}, and ${plural(hop, "relay", "relays")} added${p.podEndpoint && !app.podEndpoint ? ", plus your pod address" : ""}. Existing entries stay unchanged.`);
      setImpPass("");
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Import failed.");
    }
  };

  return (
    <div className="text-sm">
            <p className="text-xs text-ink-soft">
        {`Includes: ${plural(carrying.length, "pod access token", "pod access tokens")}`}
        {carrying.length ? (
          <>
            {" "}
            <span className="font-mono text-ink">({carrying.join(", ")})</span>
          </>
        ) : null}
        {`, ${plural(Object.keys(app.channelKeys).length, "encryption key", "encryption keys")}, ${plural(app.chain.length, "relay", "relays")}, relay use ${app.relayUsage ? "on" : "off"}.`}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <FieldLabel
          className="block"
          label={<><span className="text-[10px] uppercase tracking-wider text-ink-soft">Export passphrase (8+ characters)</span></>}
          help="Choose a passphrase of at least 8 characters. The downloaded file is sealed with it; keep it safe because a wrong passphrase cannot open the file."
        >
          <input
            type="password"
            value={expPass}
            onChange={(e) => setExpPass(e.target.value)}
            className="block w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs"
          />
        </FieldLabel>
        <Help text="Downloads one encrypted file with your tokens, encryption keys, relay hops, relay choice, and pod address. Nothing readable leaves this tab.">
          <button
            onClick={() => void doExport()}
            disabled={expPass.length < 8}
            className="rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            Export profile
          </button>
        </Help>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <FieldLabel
          className="block"
          label={<><span className="text-[10px] uppercase tracking-wider text-ink-soft">Import passphrase</span></>}
          help="Enter the passphrase used when this profile file was exported. A wrong passphrase refuses to open the file."
        >
          <input
            type="password"
            value={impPass}
            onChange={(e) => setImpPass(e.target.value)}
            className="block w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs"
          />
        </FieldLabel>
        <Help text="Choose an exported profile file. Restore fills only empty slots and never overwrites entries this tab already holds.">
          <input
            type="file"
            accept=".enc,.txt"
            aria-label="Profile file to restore"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              f.text().then((data) => void doImport(data));
            }}
            className="w-44 text-xs"
          />
        </Help>
      </div>
      <p className="mt-1 text-[10px] text-ink-soft">
        To restore, enter the file&apos;s passphrase first, then pick the profile file.
      </p>
      {note ? <p className="mt-2 text-xs text-ink-soft">{note}</p> : null}
      <DeviceProfileLane onNote={(m) => setNote(m)} />
    </div>
  );
}

/**
 * (pass 274, §2.2 STORAGE RUNG) the DEVICE lane: seal the whole profile
 * into IndexedDB under the NON-EXTRACTABLE device key (possession =
 * unlock; survives tab resets), restore it on any mount (the AuthGate
 * wires the auto-restore; this card surfaces an explicit one + forget),
 * and the WebAuthn PRF attempt (path (b)) which refuses TYPED when the
 * platform cannot serve it — never a fake unlock.
 */
function DeviceProfileLane({ onNote }: { onNote: (m: string) => void }) {
  const device = useApp((s) => s.deviceProfile);
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  return (
    <div className="mt-3 rounded-md border border-line bg-surface p-2">
      <Help text="This browser can keep an encrypted copy of your profile under a non-extractable device key. The copy survives tab resets on this device only.">
        <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">This device (encrypted copy)</p>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        {device?.sealed ? (
          <span>
            Saved here: {plural(device.tokens, "access token", "access tokens")},{" "}
            {plural(device.keys, "encryption key", "encryption keys")},{" "}
            {plural(device.hops, "relay", "relays")}. Encrypted with this device. This site can use it but cannot export the key.
          </span>
        ) : (
          <span>Nothing saved on this device yet.</span>
        )}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Help text="Seals the current profile into IndexedDB under this device's non-extractable key. It can be restored on this device after a tab reset.">
          <button
            onClick={async () => {
              setBusy(true);
              try {
                await actions.storeDeviceProfile();
                onNote("Saved on this device. Your profile now survives tab resets.");
              } catch (e) {
                onNote(e instanceof Error ? e.message : "Could not save to this device.");
              } finally { setBusy(false); }
            }}
            disabled={busy}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                    >
            Store on this device
          </button>
        </Help>
        <Help text="Opens the copy stored on this device and fills empty profile slots. Existing entries stay as they are.">
          <button
            onClick={async () => {
              setBusy(true);
              try {
                const landed = await actions.restoreDeviceProfile();
                onNote(landed ? "Restored from this device. Empty slots were filled; existing ones stayed." : "Nothing new to restore. This tab already holds the saved copy.");
              } catch (e) {
                onNote(e instanceof Error ? e.message : "Could not read from this device.");
              } finally { setBusy(false); }
            }}
            disabled={busy}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            Restore from this device
          </button>
        </Help>
        {confirmForget ? (
          <span className="flex flex-wrap items-center gap-2 rounded border border-err/30 px-2 py-1 text-xs text-err">
            <Help text="Confirming deletes the encrypted copy and its device key. This tab keeps its current profile.">
              <span>Remove the saved copy and its key from this device?</span>
            </Help>
            <button
              onClick={async () => {
                setBusy(true);
                try {
                  await actions.forgetDeviceProfile();
                  onNote("Removed the stored copy and its key from this device.");
                } catch (e) {
                  onNote(e instanceof Error ? e.message : "Could not clear this device.");
                } finally {
                  setConfirmForget(false);
                  setBusy(false);
                }
              }}
              disabled={busy}
              className="rounded bg-err px-2 py-0.5 text-xs text-paper hover:opacity-90 disabled:opacity-50"
            >
              Yes, forget
            </button>
            <button
              onClick={() => setConfirmForget(false)}
              disabled={busy}
              className="rounded border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-50"
            >
              Cancel
            </button>
          </span>
        ) : (
          <Help text="Removes the encrypted copy and its key from this device after you confirm. Your profile in this tab stays.">
            <button
              onClick={() => setConfirmForget(true)}
              disabled={busy}
              className="rounded border border-err/30 px-2 py-1 text-xs text-err hover:bg-err/5 disabled:opacity-50"
            >
              Forget this device
            </button>
          </Help>
        )}
        <Help text="Creates a passkey on this device and seals the current profile with it. The passkey secret stays on this device.">
          <button
            onClick={async () => {
              setBusy(true);
              try {
                await actions.bindPrfKey();
                onNote("Passkey created. Choose Unlock with passkey to open your profile.");
              } catch (e) {
                onNote(e instanceof Error ? e.message : "Could not bind the passkey.");
              } finally { setBusy(false); }
            }}
            disabled={busy}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            Create a passkey
          </button>
        </Help>
        <Help text="Opens the saved profile with the passkey on this device. Empty slots are filled; existing entries stay. Refuses when no passkey is bound yet.">
          <button
            onClick={async () => {
              setBusy(true);
              try {
                const landed = await actions.restorePrfProfile();
                onNote(landed
                  ? "Unlocked with your passkey. Empty slots were filled; existing ones stayed."
                  : "No passkey on this device yet. Create one first.");
              } catch (e) {
                onNote(e instanceof Error ? e.message : "Passkey unlock failed.");
              } finally { setBusy(false); }
            }}
            disabled={busy}
            className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-50"
          >
            Unlock with passkey
          </button>
        </Help>
      </div>
      <p className="mt-1 text-[10px] text-ink-soft">
        Unlock with the profile file and passphrase above, or with a passkey
        created here. The passkey's secret stays on your device.
      </p>
    </div>
  );
}

/**
 * (P6b, pass 272) THE E2E KEY CARD: the sovereign profile's honest key
 * manager. The raw key NEVER re-displays (the binding moment showed it
 * once); the card states its hold, unbinds explicitly (profile + tab
 * copy, gone at sign-out too), and points re-bind at /pairing — the only
 * surface that ever delivers the key again is a fresh voucher redeem
 * against the CURRENT pod posture. Rotation is operator-side; unbinding
 * here never rotates the pod's channel key (stated, not implied).
 */
function E2eKeyCard() {
  const property = useApp((s) => s.property);
  const bound = useApp((s) => s.channelKeys[s.property] ?? null);
  const [confirming, setConfirming] = useState(false);
  if (!bound) {
    return (
      <p className="text-sm text-ink-soft">
        No encryption key is linked for this site yet. To get it, bind once at{" "}
        <a href="/pairing" className="font-mono text-accent underline">
          /pairing
        </a>{" "}
        (the reply shows the key once). Until then, requests go straight to the pod.
      </p>
    );
  }
  return (
    <div className="text-sm">
      <Help text="This is the encryption key bound at pairing. Only a short fingerprint is shown. The full key stays in this tab and is never displayed again.">
        <p>
          Linked: <span className="font-mono text-ink">{bound.slice(0, 4)}…{bound.slice(-2)}</span>{" "}
          <span className="text-ink-soft">(held in this tab only; never shown again or handed out)</span>
        </p>
      </Help>
      <p className="mt-2 text-xs text-ink-soft">
        Removes the linked key from this tab and saved profile. It does{" "}
        <span className="font-medium text-ink">not</span> change the pod&apos;s
        key. Rotation stays operator-side. To link again, redeem a new
        voucher at <span className="font-mono">/pairing</span> to get the pod&apos;s
        current key.
      </p>
      <div className="mt-2 flex gap-2">
        {confirming ? (
          <>
            <button
              onClick={() => { actions.unbindChannelKey(property); setConfirming(false); }}
              className="rounded border border-err/50 bg-err/10 px-2 py-1 text-xs text-err hover:bg-err/20"
            >
              Unbind key
            </button>
            <button
              onClick={() => setConfirming(false)}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Keep key
            </button>
          </>
        ) : (
          <Help text="Asks to remove this encryption key from this tab and saved profile. It does not rotate or change the pod's key.">
            <button
              onClick={() => setConfirming(true)}
              className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5"
            >
              unbind this key
            </button>
          </Help>
        )}
      </div>
    </div>
  );
}

function RelayPosture() {
  const [state, setState] = useState<
    { kind: "loading" } | { kind: "on"; caps: Caps } | { kind: "off" } | { kind: "down" }
  >({ kind: "loading" });

  // the read is cheap and PUBLIC (no pod token involved); a recheck button
  // exists because operators flip the env mid-session - the card must not
  // stale-cache its own conclusion. Every answer SETTLES (relay-posture.ts):
  // a 200 that is not a caps page reads as down, never as a stuck "reading"
  // (vite dev and static-only hosts answer /api/r/capabilities with HTML).
  const read = () => {
    setState({ kind: "loading" });
    let alive = true;
    readRelayPosture<Caps>()
      .then((verdict) => { if (alive) setState(verdict); })
      .catch(() => { if (alive) setState({ kind: "down" }); });
    return () => { alive = false; };
  };

  useEffect(() => read(), []);

  if (state.kind === "loading") {
    return <p className="text-sm text-ink-soft">Checking whether this site can act as a relay...</p>;
  }
  if (state.kind === "down") {
    return <p className="text-sm text-ink-soft">This site's relay settings cannot be read right now.</p>;
  }
  if (state.kind === "off") {
    return (
      <div className="text-sm text-ink-soft">
        <Help text="Relay posture comes from the site's public capabilities route. The site owner controls it, not this page.">
          <p>
            This site does <span className="font-medium text-ink">not act as a relay</span>. To turn
          it on, the site owner sets two variables in the hosting panel:
        </p>
        <ul className="mt-2 list-disc pl-5">
          <li><span className="font-mono">VANT_RELAY_ENABLED=1</span> - turn on the protected relay route</li>
          <li><span className="font-mono">VANT_RELAY_GATE_KEY=&lt;256-bit hex&gt;</span> - the shared secret for relays (create one with <span className="font-mono">vant relay gate</span>)</li>
        </ul>
          <p className="mt-2">
            Without the secret, every relay request is refused. Relays carry
            encrypted data only and refuse plaintext.
          </p>
        </Help>
      </div>
    );
  }
  const c = state.caps;
  return (
    <div className="text-sm">
      <Help text="Reads this site's public relay capabilities again. The site owner controls whether the relay is on.">
        <button
          onClick={read}
          className="mb-2 rounded-md border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5"
        >
          Check again
        </button>
      </Help>
      <p>
        This site <span className="font-medium text-accent">acts as a relay</span> ({c.flavor},
        relay version <span className="font-mono">{c.relay}</span>). The site owner sets this
        in the hosting panel. This page only reports it.
      </p>
      <ul className="mt-2 list-disc pl-5 text-ink-soft">
        <li>Request signatures: <span className="text-ink">{c.gated ? "required" : "not required"}</span> (checked with the <span className="font-mono">X-Signature-256</span> header)</li>
        <li>Shared secret: <span className="text-ink">{c.gateReady ? "set" : "not set"}</span>{c.gateReady ? "" : " - relays are blocked until VANT_RELAY_GATE_KEY is set in the hosting panel"}</li>
        <li>Encryption: <span className="text-ink">{c.e2e === "envelope-required" ? "required" : c.e2e}</span> - encrypted relays only</li>
        <li>What it carries: <span className="text-ink">{plainRelayEvents(c.events)}</span></li>
      </ul>
    </div>
  );
}

/**
 * Module: settings (catalog #4). Theme (both modes, system), the help
 * layer toggle, session controls, and the property-attach notes (3.4).
 * All frame-owned conventions; this module only surfaces them.
 */
export default function Settings() {
  const app = useAppRaw();
  const [viewReset, setViewReset] = useState(false);

  return (
    <div>
      <Help text="Settings holds your pod seat, connection route, display choices, and encrypted profile tools. Each card explains what it reads or changes and what a refusal means.">
        <h1 className="text-lg font-semibold">Settings</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Choose how this dashboard connects, saves your profile, and looks.
      </p>

      {/* One clear Pod seat card: active seat kind, property, release and
          the admin-only short-lived operator seat live in ONE place. */}
      <Section
        title="Pod access (who you are)"
        help="Shows the active pod seat for this property: a server-bound guest seat, a short-lived operator seat, or a tab-only guest token."
      >
        <PodSeatCard />
      </Section>

      <Section
        title="Pod address (direct connection)"
        help="Enter your pod's web address to connect this browser straight to it. Leave it empty to use this site's shared connection."
      >
        <PodEndpointCard />
      </Section>

      <Section title="Theme" help="Choose light, dark, or follow your system theme.">
        <div className="flex gap-2">
          {(["light", "dark", "system"] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={app.theme === t}
              onClick={() => actions.setTheme(t)}
              className={`rounded-md border px-3 py-1.5 text-sm capitalize ${
                app.theme === t ? "border-accent bg-accent/10 font-medium" : "border-line hover:bg-ink/5"
              }`}
            >
              {t}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Help markers" help="Show small ? hints beside some controls. Turning them off changes nothing else.">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={app.help}
            onChange={(e) => actions.toggleHelp(e.target.checked)}
          />
          Show help markers
        </label>
      </Section>

      <Section
        title="Help and tours"
        help="Use these controls to replay the live board tour or clear the remembered category, page, and per-module view for the active pod."
      >
        <div className="space-y-2 text-sm" data-testid="help-tours">
          <p className="text-ink-soft">
            Open the live board tour again, or clear the last category, page,
            and per-module view this browser remembers for this pod. Theme,
            seats, and profile stay as they are.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <AppLink
              to="/?tour=1"
              className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
            >
              Replay the live board tour
            </AppLink>
            <button
              type="button"
              data-testid="reset-view-memory"
              onClick={() => {
                clearUiState(app.property);
                setViewReset(true);
              }}
              className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
            >
              Reset remembered view
            </button>
          </div>
          {viewReset ? (
            <p role="status" data-testid="reset-view-notice" className="text-xs text-moss">
              Remembered view cleared for this pod.
            </p>
          ) : null}
        </div>
      </Section>

      <Section
        title="Relay use (how you reach the pod)"
        help="Choose whether this browser seals requests and sends them through this site's relay route, or connects directly to the pod. This choice is saved only in your profile."
      >
        <RelayUsage />
      </Section>

      <Section
        title="Encryption key (this profile)"
        help="The encryption key from Pairing (also called the link key or e2e channel key). It is shown once when you redeem a voucher; this page never shows it again."
      >
        <E2eKeyCard />
      </Section>

      <Section
        title="Profile backup (save and restore)"
        help="Save or restore your profile in one encrypted file. Your passphrase never leaves this page; a wrong one shows an error."
      >
        <SovereignProfileCard />
      </Section>

      <Section
        title="Relay route (your relays, in order)"
        help="Relays are added by hand. A relay is saved only after its public check passes."
      >
        <ChainEditor />
      </Section>

      <Section
        title="Connect through a relay"
        help="Save one relay origin in this browser profile. The origin is checked live against its public capabilities before it is saved; it stays a local routing record."
      >
        <RelayEndpoint />
      </Section>

      <Section
        title="Let this site act as a relay"
        help="Read-only view of this site's relay posture. The site owner turns the relay on or off in the hosting settings."
      >
        <RelayPosture />
      </Section>

      {app.account?.role === "admin" ? (
        <Section
          title="Dashboard display"
          help="Dashboard-wide display settings. Changing this needs an admin account with an active operator seat for this pod."
        >
          <DashboardDisplayCard />
        </Section>
      ) : null}

      {/* (wave 19.28, owner) the OSS lander setting: the admin's own HTML
          and/or markdown becomes the signed-out landing page. Admin-only
          read+write by the route's gate (the ONE admin gate); the built-in
          gloss stays the default until the admin writes something. */}
      {app.account?.role === "admin" ? (
        <Section
          title="Signed-out page content"
          help="Your text and markup become the page people see before they sign in. HTML is cleaned when you save it (no scripts, frames, or event attributes). Markdown follows the HTML block."
        >
          <LanderCard />
        </Section>
      ) : null}

      <Section
        title="Session and saved pods"
        help="Shows the active site and signs you out. Signing out ends an account session on the server or forgets the tab-only token."
      >
        <p className="text-sm text-ink-soft">
        Current site: <span className="font-mono text-ink">{app.property}</span>.
        Add more sites with <span className="font-mono">VANT_PROPERTY_&lt;ID&gt;_*</span> in
        the hosting settings.
        </p>
        <ConfirmationModal />
      </Section>
    </div>
  );
}

/**
 * One clear Pod seat card (admin-aware): shows the active seat kind for the
 * current property, whether it is server-bound or a tab-only token,
 * how to leave it, and the admin-only short-lived operator seat. Viewer
 * accounts never see operator bind controls (the server enforces it too).
 */
function PodSeatCard() {
  const property = useApp((s) => s.property);
  const account = useApp((s) => s.account);
  const boundFor = useApp((s) => s.boundFor);
  const operatorFor = useApp((s) => s.operatorFor);
  const carried = useApp((s) => s.tokens[property] ?? null);
  const [guestValue, setGuestValue] = useState("");
  const [operatorValue, setOperatorValue] = useState("");
  const [busy, setBusy] = useState<"guest" | "operator" | "release" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const bound = boundFor.includes(property);
  const operatorActive = bound && operatorFor.includes(property);
  const guestBound = bound && !operatorActive;
  const isAdmin = account?.role === "admin";

  const bindGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    const pasted = guestValue.trim();
    if (!pasted.startsWith("vguest_") || pasted.length > 512) {
      setErr("That is not a guest token. It starts with vguest_.");
      return;
    }
    setErr(null);
    setNote(null);
    setBusy("guest");
    try {
      if (account) {
        const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: pasted }),
          signal: timeoutSignal(10_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          bound?: boolean;
          error?: string;
          detail?: string;
        };
        if (res.ok && data.bound) {
          actions.setToken(property, null);
          actions.markBound(property);
          setNote("Guest seat saved on the server for this session. The browser holds no copy.");
          setGuestValue("");
          return;
        }
        const why = data.detail ?? data.error ?? "The server did not accept this token.";
        setErr(`The guest seat was not saved. ${why}`);
        return;
      }
      setNote("No signed-in session on this tab. The token stays in this tab's session storage and clears when the tab closes. It is never logged.");
      actions.setToken(property, pasted);
    } catch {
      if (account) {
        setErr("The server is not reachable. The guest seat was not saved. Try again.");
        return;
      }
      setNote("The server is not reachable. The token stays in this tab only.");
      actions.setToken(property, pasted);
    } finally {
      setBusy(null);
    }
  };

  const bindOperator = async (e: React.FormEvent) => {
    e.preventDefault();
    const pasted = operatorValue.trim();
    if (!pasted.startsWith("vopcap_") || pasted.length > 512) {
      setErr("That is not an operator seat token. Mint one with `vant guest seat --name dashboard`; it starts with vopcap_.");
      return;
    }
    setErr(null);
    setNote(null);
    setBusy("operator");
    try {
      const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: pasted, seat: "operator" }),
        signal: timeoutSignal(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        bound?: boolean;
        operator?: boolean;
        error?: string;
        detail?: string;
      };
      if (res.ok && data.bound && data.operator) {
        actions.setToken(property, null);
        actions.markBound(property, true);
        setNote(
          "Operator seat saved on the server for this admin session. The browser holds no copy. It is short-lived and can be released below.",
        );
        setOperatorValue("");
        return;
      }
      setErr(data.detail ?? data.error ?? "The server did not allow the operator seat.");
    } catch {
      setErr("The server is not reachable. The operator seat was not turned on.");
    } finally {
      setBusy(null);
    }
  };

  const releaseSeat = async () => {
    setErr(null);
    setNote(null);
    setBusy("release");
    try {
      const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, {
        method: "DELETE",
        signal: timeoutSignal(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
      if (res.ok) {
        actions.clearSeat(property);
        setNote("Pod seat released. Neither this tab nor the server session holds it now.");
      } else {
        setErr(data.detail ?? data.error ?? "The server did not release the seat.");
      }
    } catch {
      setErr("The server is not reachable. The seat was not released.");
    } finally {
      setBusy(null);
    }
  };

  const clearCarried = () => {
    actions.setToken(property, null);
    setNote(
      bound
        ? "Old tab token cleared. The seat saved on the server stays active."
        : "Old tab token cleared.",
    );
  };

  return (
    <div className="text-sm" data-testid="pod-seat-card">
      <Help text="The active seat decides what the pod door allows. A guest seat follows guest rules, an operator seat adds admin actions, and a tab-only token clears when the tab closes.">
        <p className="text-ink-soft" data-testid="pod-seat-status">
        {operatorActive ? (
          <>
            <span className="font-medium text-ink">Active seat: operator</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>, saved on the
            server for this admin session. Admin actions use this short-lived seat.
            You can release it below.
          </>
        ) : guestBound ? (
          <>
            <span className="font-medium text-ink">Active seat: guest</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>, saved on the
            server for this session. Guest rules apply; admin actions stay blocked.
          </>
        ) : carried ? (
          <>
            <span className="font-medium text-ink">Tab-only guest token</span> in this
            tab for pod <span className="font-mono text-ink">{property}</span>. It is kept
            in this tab's session storage, clears when the tab closes, and is not saved on the server.
          </>
        ) : (
          <>
            <span className="font-medium text-ink">No pod access set</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>.
          </>
        )}
        </p>
      </Help>

      {carried && (bound || operatorActive) ? (
        <div className="mt-3 rounded-md border border-line bg-paper p-3 text-xs text-ink-soft">
          <p>
            This tab also has a saved guest token. Clear it so this session uses the
            seat on the server instead of the old tab token.
          </p>
          <Help text="Removes the old tab-only token from this tab. Any seat saved on the server stays active.">
            <button
              type="button"
              data-testid="clear-tab-token-button"
              onClick={clearCarried}
              className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Clear saved tab token
            </button>
          </Help>
        </div>
      ) : carried ? (
        <div className="mt-3">
          <Help text="Removes the tab-only guest token from this tab. It cannot be shown again after it is cleared.">
            <button
              type="button"
              data-testid="clear-tab-token-button"
              onClick={clearCarried}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Clear saved tab token
            </button>
          </Help>
        </div>
      ) : null}

      {bound || carried ? (
        <div className="mt-3">
          <Help text="Releases this pod seat on the server and in this tab. The page drops back to the sign-in or token setup state.">
            <button
              type="button"
              data-testid="seat-release-button"
              disabled={busy !== null}
              onClick={() => void releaseSeat()}
              className="rounded-md border border-line px-3 py-1.5 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-50"
            >
              {busy === "release" ? "Releasing…" : "Release seat"}
            </button>
          </Help>
        </div>
      ) : null}

      <form onSubmit={bindGuest} className="mt-4 flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <FieldLabel
            htmlFor="pod-seat-guest-token"
            className="text-xs font-medium text-ink-soft"
            label={<span>Guest token</span>}
            help="Paste a guest token that starts with vguest_. The pod decides what the guest role can read or write. With an account session, the server stores it; without one, it stays in this tab."
          />
          <input
            id="pod-seat-guest-token"
            data-testid="guest-token-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={guestValue}
            onChange={(e) => setGuestValue(e.target.value)}
            placeholder="vguest_..."
            className="mt-1 block w-64 max-w-full rounded-md border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent"
          />
        </div>
        <Help text="Saves the guest token for this property. A server session stores it on the server; otherwise it stays in this tab until it closes.">
          <button
            type="submit"
            data-testid="guest-bind-button"
            disabled={busy !== null}
            className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {busy === "guest" ? "Binding…" : "Bind guest seat"}
          </button>
        </Help>
      </form>
      <p className="mt-2 text-xs text-ink-soft">
        Create a guest token on the pod with <span className="font-mono">vant guest issue --name &lt;seat&gt;</span>.
        Guest tokens stay guest-only. Using one replaces an operator seat.
      </p>

      {isAdmin ? (
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            Operator seat (admin access)
          </p>
          <div className="mt-2 rounded-md border border-err/40 bg-err/5 p-3 text-xs text-ink">
            <span className="font-medium text-err">Warning:</span> This turns on an
            operator seat for pod <span className="font-mono">{property}</span> for this
            admin session. It allows admin actions such as guest access, pairing
            vouchers, and the security report. The token is short-lived and limited.
            Create it on the pod with <span className="font-mono">vant guest seat --name dashboard</span>.
            The server stores it; the browser holds no copy. You can release it below
            at any time.
          </div>
          <form onSubmit={bindOperator} className="mt-3 flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <FieldLabel
                htmlFor="pod-seat-operator-token"
                className="text-xs font-medium text-ink-soft"
                label={<span>Operator token</span>}
                help="Paste a short-lived operator seat token that starts with vopcap_. Mint one on the pod host with vant guest seat --name dashboard. Only an admin account can bind it."
              />
              <input
                id="pod-seat-operator-token"
                data-testid="operator-token-input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={operatorValue}
                onChange={(e) => setOperatorValue(e.target.value)}
                placeholder="vopcap_..."
                className="mt-1 block w-64 max-w-full rounded-md border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent"
              />
            </div>
            <Help text="Verifies the operator token against the pod and saves the seat on the server for this admin session. A refused token, viewer account, or stale seat is not saved.">
              <button
                type="submit"
                data-testid="operator-bind-button"
                disabled={busy !== null}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "operator" ? "Binding…" : "Bind operator seat"}
              </button>
            </Help>
          </form>
        </div>
      ) : null}

      {note ? <p role="status" className="mt-3 text-xs text-moss">{note}</p> : null}
      {err ? <p role="alert" className="mt-3 text-xs text-err">{err}</p> : null}
    </div>
  );
}

/**
 * (wave 19.28) The admin's lander editor: two textareas (html + md),
 * save + reset, served by /api/lander. The GET is public, the write and
 * reset are admin-gated at the route; this card only ever fetches with
 * the session the admin already has. Typed refusals render verbatim.
 */
function LanderCard() {
  const [html, setHtml] = useState<string | null>(null);
  const [md, setMd] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    fetch("/api/lander", { signal: timeoutSignal() })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | { custom?: { html?: string; md?: string } | null }
          | null;
        if (!alive || !data?.custom) return;
        setHtml(data.custom.html ?? "");
        setMd(data.custom.md ?? "");
      })
      .catch(() => undefined) // undeployed functions: the untouched state is the honest UI
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async () => {
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      const res = await fetch("/api/lander", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html: html ?? "", md: md ?? "" }),
        signal: timeoutSignal(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; detail?: string };
      if (res.ok && data.ok) {
        setNote("Saved. The signed-out page now shows this content. Sign out to see it.");
      } else {
        setErr(data.error ?? data.detail ?? "The server did not save this.");
      }
    } catch {
      setErr("The server is not reachable right now.");
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      const res = await fetch("/api/lander", { method: "DELETE", signal: timeoutSignal(15_000) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
      if (res.ok) {
        setHtml(null);
        setMd(null);
        setConfirmReset(false);
        setNote("Reset. The built-in page is back.");
      } else {
        setErr(data.error ?? data.detail ?? "The server did not reset this.");
      }
    } catch {
      setErr("The server is not reachable right now.");
    } finally {
      setBusy(false);
    }
  };

  const pristine = html === null && md === null;
  return (
    <div className="space-y-2" data-testid="lander-card">
      <Help text="HTML for the signed-out page. It appears above the markdown block and is cleaned when you save. Scripts, frames, and event attributes are removed.">
        <textarea
          aria-label="Lander HTML"
        className="h-24 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
          placeholder="<p>Your own opening line</p>"
          value={html ?? ""}
          onChange={(e) => {
            setHtml(e.target.value);
            setConfirmReset(false);
          }}
        />
      </Help>
      <Help text="Markdown for the signed-out page. It appears below the HTML block. Each block holds up to 12,000 characters.">
        <textarea
          aria-label="Lander markdown"
          className="h-24 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
          placeholder={"## Your own heading\n\nYour own words in markdown - **bold**, `code`, [links](https://...), lists"}
          value={md ?? ""}
          onChange={(e) => {
            setMd(e.target.value);
            setConfirmReset(false);
          }}
        />
      </Help>
      <p className="text-xs text-ink-soft">
        The HTML block appears first, then the Markdown block below it. Each
        block can hold up to 12,000 characters. HTML is cleaned when you save.
      </p>
      <div className="flex flex-wrap gap-2">
        <Help text="Saves both blocks as the signed-out page content. The server cleans the HTML and refuses content over the block limit.">
          <button
            type="button"
            disabled={busy}
            onClick={() => void save()}
            className="whitespace-nowrap rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            Save page content
          </button>
        </Help>
        {confirmReset ? null : (
          <Help text="Opens a confirmation before removing your custom page content. The built-in page returns after you confirm.">
            <button
              type="button"
              disabled={busy || pristine}
              onClick={() => setConfirmReset(true)}
              className="whitespace-nowrap rounded-md border border-line px-3 py-1.5 text-sm text-ink-soft hover:bg-ink/5 disabled:opacity-50"
            >
              Use built-in page
            </button>
          </Help>
        )}
      </div>
      {confirmReset ? (
        <div
          className="rounded-md border border-err/40 bg-err/5 p-3 text-xs text-ink"
          data-testid="lander-reset-confirm"
        >
          <p role="alert">
            <Help text="Confirming deletes the saved custom HTML and markdown and restores the built-in signed-out page. This cannot be undone.">
              <span>This removes your custom page content and restores the built-in page. This cannot be undone.</span>
            </Help>
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Help text="Removes the saved custom page content now and restores the built-in page.">
              <button
                type="button"
                disabled={busy}
                onClick={() => void reset()}
                data-testid="lander-reset-confirm-button"
                className="rounded border border-err/50 bg-err/10 px-2 py-1 text-xs text-err hover:bg-err/20 disabled:opacity-50"
              >
                Confirm built-in page
              </button>
            </Help>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmReset(false)}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              Keep custom page
            </button>
          </div>
        </div>
      ) : null}
      {note ? <p className="text-xs text-moss">{note}</p> : null}
      {err ? <p className="text-xs text-err">{err}</p> : null}
    </div>
  );
}

/**
 * Dashboard-wide display setting (Round 176): Show private models. The saved
 * value lives in the dashboard's KV and applies to the Files page's private
 * model paths. Saving needs an admin account with an active operator seat;
 * the server enforces the seat gate too.
 */
function DashboardDisplayCard() {
  const property = useApp((s) => s.property);
  const operatorSeat = useOperatorSeat();
  const [showPrivateModels, setShowPrivateModels] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    loadDashboardSettings(property).then((settings) => {
      if (alive) setShowPrivateModels(settings.showPrivateModels);
    });
    return () => {
      alive = false;
    };
  }, [property]);

  const change = async (next: boolean) => {
    if (!operatorSeat || busy) return;
    setErr(null);
    setNote(null);
    const previous = showPrivateModels;
    setShowPrivateModels(next);
    setBusy(true);
    try {
      const saved = await saveDashboardSettings(property, { showPrivateModels: next });
      setShowPrivateModels(saved.showPrivateModels);
      setNote(
        saved.showPrivateModels
          ? "Saved. The dashboard may show private models."
          : "Saved. Private models are hidden on the dashboard.",
      );
    } catch (e) {
      setShowPrivateModels(previous);
      setErr(e instanceof Error ? e.message : "The server did not save this dashboard setting.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="text-sm" data-testid="dashboard-display-card">
      <Help text="Controls whether the Files page lists private model paths. The pod door still requires an operator seat for every storage and tmp call.">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            data-testid="show-private-models-toggle"
            checked={showPrivateModels}
            disabled={!operatorSeat || busy}
            onChange={(event) => void change(event.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium text-ink">Show private models</span> on the dashboard
            Files page
          </span>
        </label>
      </Help>
      <p className="mt-2 text-xs text-ink-soft">
        Off hides private model paths and entries on the Files page. On lets an operator-seat
        user browse models/private. The pod door still requires an operator seat for every
        storage and tmp call.
      </p>
      {!operatorSeat ? (
        <p className="mt-2 text-xs text-ink-soft" data-testid="dashboard-display-seat-note">
          Bind an operator seat for this pod to change this setting.
        </p>
      ) : null}
      {note ? <p className="mt-2 text-xs text-moss">{note}</p> : null}
      {err ? (
        <p role="alert" className="mt-2 text-xs text-err" data-testid="dashboard-display-error">
          {err}
        </p>
      ) : null}
    </div>
  );
}

function Section({ title, help, children }: { title: string; help?: string; children: React.ReactNode }) {
  return (
    <div className="mt-6 rounded-lg border border-line bg-surface p-4">
      <p className="mb-2 flex items-baseline gap-1 text-xs font-semibold uppercase tracking-wider text-ink-soft">
        {title}
        {help ? <Help text={help} /> : null}
      </p>
      {children}
    </div>
  );
}
