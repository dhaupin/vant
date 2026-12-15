import { useEffect, useState } from "react";
import { actions, useApp, useAppRaw } from "../../state";
import { Help } from "../../frame/Tooltip";
import { ConfirmationModal } from "./confirm";
import { readRelayPosture } from "./relay-posture";
import { DOOR_DENIED_COPY, DOOR_DOWN_COPY, classifyDoorFailure } from "./door-probe";
import { relayCaps, E2E_LAW, ApiError, type RelayCaps as ApiRelayCaps } from "../../api";
import { exportProfile, importProfile, PROFILE_FILENAME } from "../../lib/profile";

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

/** the usage side (prd-relay.md 6.1): the USER'S own reach choice -
 *  persisted, theirs alone. LIVE since the P6b rung: with an e2e key
 *  bound (the /pairing redeem's one-time delivery) door calls ride the
 *  SEALED lane; without one, ON names intent and traffic stays on the
 *  direct pod bridge (stated plainly, never fake-routed). */
function RelayUsage() {
  const on = useApp((s) => s.relayUsage);
  const boundKey = useApp((s) => s.channelKeys[s.property] ?? null);
  return (
    <div className="text-sm">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => actions.setRelayUsage(e.target.checked)}
          className="mt-0.5"
        />
        <span>
          Reach this pod <span className="font-medium text-ink">through the relay chain</span> when
          available (off = direct connection)
        </span>
      </label>
      <p className="mt-2 text-ink-soft">
        {on
          ? "Saved to your profile. " +
            (boundKey
              ? "An e2e key is bound, so calls are sealed to the pod's channel key and use the edge relay. If a sealed call fails, it uses the direct pod bridge instead. Chain shows the route record."
              : "No e2e key is bound yet. Bind one at Pairing to seal calls. Until then, calls use the direct pod bridge.")
          : "Direct connection. Turn on to send sealed calls through the relay lane when one is available."}
      </p>
    </div>
  );
}

/**
 * The corrected-arc setting (pass 233): this dashboard RUNS WITH a
 * /web/relay endpoint. The user enters the relay's origin; the card
 * verifies it LIVE against that relay's PUBLIC capabilities page
 * (cross-origin readable by contract - caps are secrets-free) and
 * states the honest today-truth: verification is live NOW; execution
 * THROUGH the relay goes live with the pairing-time e2e rung
 * (prd-relay.md 5/6.1) - the card never fake-routes.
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

  const verify = () => {
    const ep = draft.trim().replace(/\/+$/, "");
    if (!ep) {
      actions.setPodEndpoint("");
      setState({ kind: "bad", why: "Cleared. Connections go through this deployment's edge bridge." });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(ep);
    } catch {
      setState({ kind: "bad", why: "Enter a full URL with a scheme and host." });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      setState({ kind: "bad", why: "Use http:// or https:// for the pod address." });
      return;
    }
    const origin = parsed.origin;
    setState({ kind: "checking" });
    fetch(origin + "/health")
      .then((r) => (r.ok ? r.json().then((j: { status?: unknown }) => j) : undefined))
      .then(async (health) => {
        if (!health || health.status !== "ok") {
          setState({ kind: "bad", why: "This address answered, but not as a Vant pod (no ok /health). Not saved." });
          return;
        }
        try {
          const t = await fetch(origin + "/mcp/tools");
          const j = (await t.json().catch(() => ({}))) as { tools?: unknown[] };
          const n = Array.isArray(j.tools) ? j.tools.length : 0;
          actions.setPodEndpoint(origin);
          setState({ kind: "ok", origin, tools: n });
        } catch {
          setState({ kind: "bad", why: "The pod /health answered, but /mcp/tools did not. This browser cannot reach the pod's API." });
        }
      })
      .catch(async () => {
        // One bare "Failed to fetch" covers two different causes. Ask which
        // one this is before naming it (door refused the origin vs no answer).
        const failure = await classifyDoorFailure(origin);
        setState({ kind: "bad", why: failure === "denied" ? DOOR_DENIED_COPY : DOOR_DOWN_COPY });
      });
  };

  return (
    <div className="text-sm">
      <label className="block">
        <span className="text-ink-soft">Pod address:</span>
        <div className="mt-1 flex gap-2">
          <input
            type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") verify(); }}
            placeholder="http://localhost:3457"
            className="w-full rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <button
            onClick={verify}
            className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Check and save
          </button>
        </div>
      </label>
      <p className="mt-2 text-ink-soft">
        {state.kind === "checking" && <span>Checking the pod's /health and /mcp/tools...</span>}
        {state.kind === "idle" && saved && (
          <span>
            Saved <span className="font-mono text-ink">{saved}</span>. Calls and live events use this
            pod directly. Not checked this visit; use Check and save to check again.
          </span>
        )}
        {state.kind === "idle" && !saved && (
          <span>No endpoint saved. This dashboard uses the deployment's edge bridge.</span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Verified. The pod at <span className="font-mono text-ink">{state.origin}</span> answers
            with {state.tools} tool{state.tools === 1 ? "" : "s"}. Calls now go there directly;
            Chain shows this route. A keyed pod (mcp.requireKey) may refuse this browser across
            origins; the pod's own rules apply.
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
      setState({ kind: "bad", why: "Cleared. Connections stay direct until you save a relay." });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(ep);
    } catch {
      setState({ kind: "bad", why: "Enter a full URL with a scheme and host." });
      return;
    }
    if (parsed.protocol !== "https:") {
      setState({ kind: "bad", why: "Use https:// for a public relay." });
      return;
    }
    setState({ kind: "checking" });
    fetch(parsed.origin + "/api/r/capabilities")
      .then((r) => {
        if (r.status === 404) {
          setState({ kind: "bad", why: "This address answered, but it is not a relay (no /api/r route)." });
          return undefined;
        }
        if (r.ok) return r.json().then((c: RelayCaps) => c);
        setState({ kind: "bad", why: `The relay answered with HTTP ${r.status}.` });
        return undefined;
      })
      .then((caps) => {
        if (!caps) return;
        if (caps.relay !== "r/2" || caps.e2e !== "envelope-required") {
          setState({ kind: "bad", why: "Unsupported relay. This dashboard needs relay r/2 with envelope-required encryption." });
          return;
        }
        actions.setRelayEndpoint(parsed.origin);
        setState({ kind: "ok", caps });
      })
      .catch(() => setState({ kind: "bad", why: "No answer from this relay. Check the URL or try again later." }));
  };

  return (
    <div className="text-sm">
      <label className="block">
        <span className="text-ink-soft">Relay address (web/relay origin):</span>
        <div className="mt-1 flex gap-2">
          <input
            type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="https://relay.example.com"
            className="w-full rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <button
            onClick={verify}
            className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Check and save
          </button>
        </div>
      </label>
      <p className="mt-2 text-ink-soft">
        {state.kind === "checking" && <span>Reading the relay's public capabilities...</span>}
        {state.kind === "idle" && saved && <span>Saved relay <span className="font-mono text-ink">{saved}</span>. Not checked this visit; use Check and save to check it again.</span>}
        {state.kind === "idle" && !saved && <span>No relay saved. This dashboard reaches its pod directly.</span>}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Verified: <span className="font-mono text-ink">{state.caps.flavor}</span>, relay{" "}
            <span className="font-mono text-ink">{state.caps.relay}</span>, gated (HMAC route secret), gate ready{" "}
            <span className="text-ink">{String(state.caps.gateReady)}</span>, stream {state.caps.events}
          </span>
        )}
      </p>
      <p className="mt-2 text-ink-soft">
        Relays carry encrypted data only. A paired profile's e2e key binds at
        Pairing and passes through the dashboard edge. This endpoint is a relay
        hop, not a key holder.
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

  const add = async () => {
    const origin = draft.trim().replace(/\/+$/, "");
    if (!origin) {
      setState({ kind: "bad", why: "Enter a relay address." });
      return;
    }
    if (!/^https:\/\//.test(origin)) {
      setState({ kind: "bad", why: "Use an HTTPS address. Relay hops cannot use HTTP." });
      return;
    }
    setState({ kind: "checking" });
    try {
      const caps: ApiRelayCaps = await relayCaps(origin);
      actions.addHop({ origin: origin.replace(/\/+$/, ""), flavor: caps.flavor, e2e: caps.e2e ?? E2E_LAW });
      setState({ kind: "added", origin: origin.replace(/\/+$/, ""), flavor: caps.flavor, e2e: caps.e2e ?? E2E_LAW });
      setDraft("");
    } catch (e) {
      const why = e instanceof ApiError ? e.message : "No answer from this address.";
      setState({ kind: "bad", why });
    }
  };

  return (
    <div className="text-sm">
      <label className="block">
        <span className="text-ink-soft">Add a relay hop (an HTTPS address with r/2 envelope-required support):</span>
        <div className="mt-1 flex gap-2">
          <input
            type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void add(); }}
            placeholder="https://relay.example.com"
            className="w-full rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
          <button
            onClick={() => void add()}
            disabled={state.kind === "checking" || !draft.trim()}
            className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.kind === "checking" ? "Checking…" : "Check and add"}
          </button>
        </div>
      </label>
      <p className="mt-2 text-xs text-ink-soft">
        {state.kind === "added" && (
          <span className="text-moss">
            ✓ Added from its capabilities: {state.flavor}, e2e {state.e2e}.
            {state.e2e !== E2E_LAW ? " Warning: not envelope-required, so calls through it will be refused." : ""}
          </span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "checking" && <span>Checking the relay's public capabilities…</span>}
        {state.kind === "idle" && <span>Hop order matters for CLI and agent routes. This browser's sealed calls go from browser to dashboard edge to pod; saved hops carry encrypted data upstream and never hold your e2e key.</span>}
      </p>
      <div className="mt-3 space-y-2">
        {chain.length === 0 ? (
          <p className="text-xs text-ink-soft">No hops yet. Traffic uses the direct pod bridge only.</p>
        ) : (
          chain.map((hop, i) => (
            <div key={hop.id} className="flex flex-wrap items-center gap-2 rounded border border-line bg-paper px-2 py-1">
              <span className="font-mono text-xs text-ink">{i + 1}.</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{hop.origin}</span>
              <span className="text-[10px] text-ink-soft">{hop.flavor}</span>
              <span
                className={
                  "rounded border px-1.5 py-0.5 text-[10px] " +
                  (hop.e2e === E2E_LAW
                    ? "border-moss/40 bg-moss/10 text-moss"
                    : "border-err/40 bg-err/5 text-err")
                }
              >
                e2e {hop.e2e}
              </span>
              <button
                onClick={() => actions.moveHop(hop.id, -1)}
                disabled={i === 0}
                className="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-ink/5 disabled:opacity-30"
                aria-label="move hop earlier"
              >
                ↑
              </button>
              <button
                onClick={() => actions.moveHop(hop.id, 1)}
                disabled={i === chain.length - 1}
                className="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-ink/5 disabled:opacity-30"
                aria-label="move hop later"
              >
                ↓
              </button>
              <button
                onClick={() => actions.removeHop(hop.id)}
                className="rounded border border-err/30 px-1.5 py-0.5 text-[10px] text-err hover:bg-err/5"
              >
                remove
              </button>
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
      setNote(`Exported ${out.filename}: ${carrying.length} identit${carrying.length === 1 ? "y" : "ies"}, ${Object.keys(app.channelKeys).length} key(s), ${app.chain.length} hop(s)${app.podEndpoint ? ", and your pod endpoint" : ""}. The file opens with this passphrase only. No plaintext leaves this tab.`);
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
      setNote(`Imported: ${tok} identit${tok === 1 ? "y" : "ies"}, ${key} key(s), and ${hop} hop(s) added${p.podEndpoint && !app.podEndpoint ? ", plus your pod endpoint" : ""}. Existing entries stay unchanged.`);
      setImpPass("");
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Import failed.");
    }
  };

  return (
    <div className="text-sm">
      <p className="text-xs text-ink-soft">
        Includes: {carrying.length || 0} pod identit{carrying.length === 1 ? "y" : "ies"}{" "}
        {carrying.length ? <span className="font-mono text-ink">({carrying.join(", ")})</span> : null}, {" "}
        {Object.keys(app.channelKeys).length} e2e key(s), {app.chain.length} chain hop(s), reach {app.relayUsage ? "on" : "direct"}.
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="block">
          <span className="text-[10px] uppercase tracking-wider text-ink-soft">passphrase (8+)</span>
          <input
            type="password"
            value={expPass}
            onChange={(e) => setExpPass(e.target.value)}
            className="block w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs"
          />
        </label>
        <button
          onClick={() => void doExport()}
          disabled={expPass.length < 8}
          className="rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          export {PROFILE_FILENAME}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <input
          type="file"
          accept=".enc,.txt"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            f.text().then((data) => void doImport(data));
          }}
          className="w-40 text-xs"
        />
        <label className="block">
          <span className="text-[10px] uppercase tracking-wider text-ink-soft">passphrase</span>
          <input
            type="password"
            value={impPass}
            onChange={(e) => setImpPass(e.target.value)}
            className="block w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs"
          />
        </label>
      </div>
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
  return (
    <div className="mt-3 rounded-md border border-line bg-surface p-2">
      <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">This device (encrypted local copy)</p>
      <p className="mt-1 text-xs text-ink-soft">
        {device?.sealed ? (
          <span>
            Stored: {device.tokens} identit{device.tokens === 1 ? "y" : "ies"}, {device.keys} key(s), {device.hops} hop(s). Encrypted with this device's key. Pages can use it but cannot export the key.
          </span>
        ) : (
          <span>Nothing stored on this device yet.</span>
        )}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          onClick={async () => {
            setBusy(true);
            try {
              await actions.storeDeviceProfile();
              onNote("Stored on this device. The profile now survives tab resets.");
            } catch (e) {
              onNote(e instanceof Error ? e.message : "Could not save to this device.");
            } finally { setBusy(false); }
          }}
          disabled={busy}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                  >
          Store on this device
        </button>
        <button
          onClick={async () => {
            setBusy(true);
            try {
              const landed = await actions.restoreDeviceProfile();
              onNote(landed ? "Restored from this device. Only empty seats were filled." : "Nothing new to restore. This tab already holds the saved copy.");
            } catch (e) {
              onNote(e instanceof Error ? e.message : "Could not read from this device.");
            } finally { setBusy(false); }
          }}
          disabled={busy}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          Restore now
        </button>
        <button
          onClick={async () => {
            setBusy(true);
            try {
              await actions.forgetDeviceProfile();
              onNote("Removed the stored copy and its key from this device.");
            } catch (e) {
              onNote(e instanceof Error ? e.message : "Could not clear this device.");
            } finally { setBusy(false); }
          }}
          disabled={busy}
          className="rounded border border-err/30 px-2 py-1 text-xs text-err hover:bg-err/5 disabled:opacity-50"
        >
          Forget this device
        </button>
        <button
          onClick={async () => {
            setBusy(true);
            try {
              await actions.bindPrfKey();
              onNote("Passkey bound. Use Try passkey unlock to open the profile.");
            } catch (e) {
              onNote(e instanceof Error ? e.message : "Could not bind the passkey.");
            } finally { setBusy(false); }
          }}
          disabled={busy}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          Bind a passkey (PRF)
        </button>
        <button
          onClick={async () => {
            setBusy(true);
            try {
              const landed = await actions.restorePrfProfile();
              onNote(landed
                ? "Unlocked with the passkey. Only empty seats were filled."
                : "No passkey is bound on this device yet. Bind one first.");
            } catch (e) {
              onNote(e instanceof Error ? e.message : "Passkey unlock failed.");
            } finally { setBusy(false); }
          }}
          disabled={busy}
          className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-50"
        >
          Try passkey unlock (PRF)
        </button>
      </div>
      <p className="mt-1 text-[10px] text-ink-soft">
        Unlock with either the passphrase file above or a passkey bound here.
        The encryption key comes from the passkey's PRF output and stays in
        the authenticator.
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
        No e2e channel key is bound to this property yet — bind once at{" "}
        <a href="/pairing" className="font-mono text-accent underline">
          /pairing
        </a>{" "}
        (the redeem reply shows the key once). Until then, calls use the direct pod bridge.
      </p>
    );
  }
  return (
    <div className="text-sm">
      <p>
        Bound: <span className="font-mono text-ink">{bound.slice(0, 4)}…{bound.slice(-2)}</span>{" "}
        <span className="text-ink-soft">({bound.length} chars, held in this tab only; never shown again or handed out)</span>
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        Unbind removes this profile's copy from memory and session storage. It
        does <span className="font-medium text-ink">not</span> rotate the pod's
        channel key — rotation stays operator-side. To bind again, redeem a new
        voucher at <span className="font-mono">/pairing</span> to get the pod's
        current key.
      </p>
      <div className="mt-2 flex gap-2">
        {confirming ? (
          <>
            <button
              onClick={() => { actions.unbindChannelKey(property); setConfirming(false); }}
              className="rounded border border-err/50 bg-err/10 px-2 py-1 text-xs text-err hover:bg-err/20"
            >
              unbind for real
            </button>
            <button
              onClick={() => setConfirming(false)}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              keep it
            </button>
          </>
        ) : (
          <button
            onClick={() => setConfirming(true)}
            className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5"
          >
            unbind this key
          </button>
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
    return <p className="text-sm text-ink-soft">Checking this deployment's relay settings...</p>;
  }
  if (state.kind === "down") {
    return <p className="text-sm text-ink-soft">The edge is unreachable, so relay settings cannot be read now.</p>;
  }
  if (state.kind === "off") {
    return (
      <div className="text-sm text-ink-soft">
        <p>
          This deployment is <span className="font-medium text-ink">not a relay</span> (no /api/r
          route). To enable it, the operator sets two Pages settings variables:
        </p>
        <ul className="mt-2 list-disc pl-5">
          <li><span className="font-mono">VANT_RELAY_ENABLED=1</span> - enable the protected /api/r route</li>
          <li><span className="font-mono">VANT_RELAY_GATE_KEY=&lt;256-bit hex&gt;</span> - the hop gate secret (create one with <span className="font-mono">vant relay gate</span>)</li>
        </ul>
        <p className="mt-2">
          Without the key, the route refuses every hop. Relays carry encrypted
          data only and refuse plaintext.
        </p>
      </div>
    );
  }
  const c = state.caps;
  return (
    <div className="text-sm">
      <button
        onClick={read}
        className="mb-2 rounded-md border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5"
      >
        Check again
      </button>
      <p>
        This deployment <span className="font-medium text-accent">acts as a relay</span> ({c.flavor},
        relay <span className="font-mono">{c.relay}</span>). The setting lives in
        Pages settings. This page only reports it.
      </p>
      <ul className="mt-2 list-disc pl-5 text-ink-soft">
        <li>gated: <span className="text-ink">{String(c.gated)}</span> (the gate is the route HMAC secret: <span className="font-mono">X-Signature-256</span>)</li>
        <li>gate ready: <span className="text-ink">{String(c.gateReady)}</span>{c.gateReady ? "" : " - no key set; hops refuse until VANT_RELAY_GATE_KEY is set in Pages settings"}</li>
        <li>e2e mode: <span className="font-mono">{c.e2e}</span> - encrypted hops only</li>
        <li>hop events/stream: {c.events}</li>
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

  return (
    <div>
      <h1 className="text-lg font-semibold">Settings</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Set how this dashboard connects, remembers your profile, and shows the interface.
      </p>

      {/* One clear Pod seat card: active seat kind, property, release and
          the admin-only short-lived operator seat live in ONE place. */}
      <Section title="Pod seat (your identity)">
        <PodSeatCard />
      </Section>

      <Section title="Pod endpoint (direct connection)">
        <Help text="Enter your pod's address to connect this browser directly to it instead of through the deployment's edge bridge.">
          <PodEndpointCard />
        </Help>
      </Section>

      <Section title="Theme">
        <Help text="Choose light, dark, or follow your system theme.">
          <div className="flex gap-2">
            {(["light", "dark", "system"] as const).map((t) => (
              <button
                key={t}
                onClick={() => actions.setTheme(t)}
                className={`rounded-md border px-3 py-1.5 text-sm ${
                  app.theme === t ? "border-accent bg-accent/10 font-medium" : "border-line hover:bg-ink/5"
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </Help>
      </Section>

      <Section title="Help markers">
        <Help text="Show ? markers on controls with extra context. Turning them off does not change behavior.">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={app.help}
              onChange={(e) => actions.toggleHelp(e.target.checked)}
            />
            Show help markers
          </label>
        </Help>
      </Section>

      <Section title="Relay use (your reach)">
        <RelayUsage />
      </Section>

      <Section title="e2e channel key (this profile)">
        <Help text="The pairing key. It was shown once during redeem; this card never shows it again.">
          <E2eKeyCard />
        </Help>
      </Section>

      <Section title="Profile backup (export / import)">
        <Help text="Save or restore your profile in one encrypted file. Your passphrase is never sent anywhere; a wrong passphrase fails with a message.">
          <SovereignProfileCard />
        </Help>
      </Section>

      <Section title="Relay chain (your hops, in order)">
        <Help text="Chain hops are manual. A hop is added only after its public capabilities check succeeds.">
          <ChainEditor />
        </Help>
      </Section>

      <Section title="Use a relay (web/relay endpoint)">
        <RelayEndpoint />
      </Section>

      <Section title="Act as a relay (piggyback)">
        <RelayPosture />
      </Section>

      {/* (wave 19.28, owner) the OSS lander setting: the admin's own HTML
          and/or markdown becomes the signed-out landing page. Admin-only
          read+write by the route's gate (the ONE admin gate); the built-in
          gloss stays the default until the admin writes something. */}
      {app.account?.role === "admin" ? (
        <Section title="Signed-out page content (lander)">
          <Help text="Your text and markup become the signed-out landing page. HTML is cleaned at save (no script, iframe, or on* attributes). Markdown is parsed after HTML and shown below it.">
            <LanderCard />
          </Help>
        </Section>
      ) : null}

      <Section title="Session and properties">
        <p className="text-sm text-ink-soft">
          Current property: <span className="font-mono text-ink">{app.property}</span>.
          Add more with <span className="font-mono">VANT_PROPERTY_&lt;ID&gt;_*</span> in
          Pages settings.
        </p>
        <ConfirmationModal />
      </Section>
    </div>
  );
}

/**
 * One clear Pod seat card (admin-aware): shows the active seat kind for the
 * current property, whether it is server-bound or a memory-only tab token,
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
        });
        const data = (await res.json().catch(() => ({}))) as {
          bound?: boolean;
          error?: string;
          detail?: string;
        };
        if (res.ok && data.bound) {
          actions.setToken(property, null);
          actions.markBound(property);
          setNote("Guest seat bound server-side to your session - the browser holds no copy.");
          setGuestValue("");
          return;
        }
        const why = data.detail ?? data.error;
        setNote(
          `The server refused the bind${why ? ` (${why})` : ""}. The token stays memory-only in this tab.`,
        );
      } else {
        setNote("No email session on this tab. The token stays memory-only and is not stored or logged.");
      }
      actions.setToken(property, pasted);
    } catch {
      setNote("The server is not reachable. The token stays memory-only in this tab.");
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
          "Operator seat bound to this admin session on the server. The browser holds no copy. This seat is short-lived and can be released below.",
        );
        setOperatorValue("");
        return;
      }
      setErr(data.detail ?? data.error ?? "The server refused the operator seat bind.");
    } catch {
      setErr("The server is not reachable. The operator seat was not bound.");
    } finally {
      setBusy(null);
    }
  };

  const releaseSeat = async () => {
    setErr(null);
    setNote(null);
    setBusy("release");
    try {
      const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, { method: "DELETE" });
      const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
      if (res.ok) {
        actions.clearSeat(property);
        setNote("Pod seat released. This tab and the server session no longer hold it.");
      } else {
        setErr(data.detail ?? data.error ?? "The server refused to release the seat.");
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
        ? "Saved tab token cleared. The server-bound seat stays active."
        : "Saved tab token cleared.",
    );
  };

  return (
    <div className="text-sm" data-testid="pod-seat-card">
      <p className="text-ink-soft" data-testid="pod-seat-status">
        {operatorActive ? (
          <>
            <span className="font-medium text-ink">Active seat: operator</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>, bound to this
            admin session on the server. Admin pod tools use this short-lived seat.
            You can release it below.
          </>
        ) : guestBound ? (
          <>
            <span className="font-medium text-ink">Active seat: guest</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>, bound to this
            session on the server. Guest rules apply; admin pod tools stay refused.
          </>
        ) : carried ? (
          <>
            <span className="font-medium text-ink">Memory-only guest token</span> in this
            tab for pod <span className="font-mono text-ink">{property}</span>. It is
            cleared when the tab closes and is not stored on the server.
          </>
        ) : (
          <>
            <span className="font-medium text-ink">No pod seat bound</span> for pod{" "}
            <span className="font-mono text-ink">{property}</span>.
          </>
        )}
      </p>

      {carried && (bound || operatorActive) ? (
        <div className="mt-3 rounded-md border border-line bg-paper p-3 text-xs text-ink-soft">
          <p>
            This tab also has a saved guest token. Clear it so this session uses the
            server-bound seat without an old tab token.
          </p>
          <button
            type="button"
            data-testid="clear-tab-token-button"
            onClick={clearCarried}
            className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Clear saved tab token
          </button>
        </div>
      ) : carried ? (
        <div className="mt-3">
          <button
            type="button"
            data-testid="clear-tab-token-button"
            onClick={clearCarried}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Clear saved tab token
          </button>
        </div>
      ) : null}

      {bound || carried ? (
        <div className="mt-3">
          <button
            type="button"
            data-testid="seat-release-button"
            disabled={busy !== null}
            onClick={() => void releaseSeat()}
            className="rounded-md border border-line px-3 py-1.5 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-50"
          >
            {busy === "release" ? "Releasing…" : "Release seat"}
          </button>
        </div>
      ) : null}

      <form onSubmit={bindGuest} className="mt-4 flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="pod-seat-guest-token" className="text-xs font-medium text-ink-soft">
            Guest seat
          </label>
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
        <button
          type="submit"
          data-testid="guest-bind-button"
          disabled={busy !== null}
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy === "guest" ? "Binding…" : "Bind guest seat"}
        </button>
      </form>
      <p className="mt-2 text-xs text-ink-soft">
        Create a guest token on the pod with <span className="font-mono">vant guest issue</span>.
        Guest tokens stay guest-only. Binding one replaces any operator seat.
      </p>

      {isAdmin ? (
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            Operator seat (admin pod tools)
          </p>
          <div className="mt-2 rounded-md border border-err/40 bg-err/5 p-3 text-xs text-ink">
            <span className="font-medium text-err">Warning:</span> This binds an operator
            seat for pod <span className="font-mono">{property}</span> to this admin
            session. It grants pod admin tools (guest roster, pairing vouchers,
            security report). The token is short-lived and limited, created on the pod
            with <span className="font-mono">vant guest seat --name dashboard</span>. The
            server stores it; the browser holds no copy. You can release it below at
            any time.
          </div>
          <form onSubmit={bindOperator} className="mt-3 flex flex-wrap items-end gap-2">
            <input
              data-testid="operator-token-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={operatorValue}
              onChange={(e) => setOperatorValue(e.target.value)}
              placeholder="vopcap_..."
              className="block w-64 max-w-full rounded-md border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent"
            />
            <button
              type="submit"
              data-testid="operator-bind-button"
              disabled={busy !== null}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy === "operator" ? "Binding…" : "Bind operator seat"}
            </button>
          </form>
        </div>
      ) : null}

      {note ? <p className="mt-3 text-xs text-moss">{note}</p> : null}
      {err ? <p className="mt-3 text-xs text-err">{err}</p> : null}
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

  useEffect(() => {
    let alive = true;
    setBusy(true);
    fetch("/api/lander")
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
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; detail?: string };
      if (res.ok && data.ok) {
        setNote("Saved. The signed-out page now uses this content. Sign out to view it.");
      } else {
        setErr(data.error ?? data.detail ?? "The save was refused.");
      }
    } catch {
      setErr("The server is not reachable (not deployed or offline).");
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      const res = await fetch("/api/lander", { method: "DELETE" });
      if (res.ok) {
        setHtml(null);
        setMd(null);
        setNote("Reset. The built-in page is back.");
      } else {
        setErr("The reset was refused.");
      }
    } catch {
      setErr("The server is not reachable (not deployed or offline).");
    } finally {
      setBusy(false);
    }
  };

  const pristine = html === null && md === null;
  return (
    <div className="space-y-2" data-testid="lander-card">
      <textarea
        aria-label="Lander HTML"
        className="h-24 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
        placeholder="<p>Your own opening line(s), raw html</p>"
        value={html ?? ""}
        onChange={(e) => setHtml(e.target.value)}
      />
      <textarea
        aria-label="Lander markdown"
        className="h-24 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
        placeholder={"## Your own heading\n\nYour own words in markdown — **bold**, `code`, [links](https://…), lists"}
        value={md ?? ""}
        onChange={(e) => setMd(e.target.value)}
      />
      <p className="text-xs text-ink-soft">
        The HTML block appears first, then the Markdown block below it. Limit:
        12,000 characters each. HTML is cleaned at save.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          Save lander
        </button>
        <button
          type="button"
          disabled={busy || pristine}
          onClick={() => void reset()}
          className="rounded-md border border-line px-3 py-1.5 text-sm text-ink-soft hover:bg-ink/5 disabled:opacity-50"
        >
          Reset to built-in
        </button>
      </div>
      {note ? <p className="text-xs text-moss">{note}</p> : null}
      {err ? <p className="text-xs text-err">{err}</p> : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-6 rounded-lg border border-line bg-surface p-4">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-soft">{title}</p>
      {children}
    </div>
  );
}
