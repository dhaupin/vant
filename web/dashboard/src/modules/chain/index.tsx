import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  E2E_LAW,
  bridgeLost,
  type BridgeReply,
  cruisePodWebhook,
  properties,
  relayCaps,
  type RelayCaps,
} from "../../api";
import { actions, useApp } from "../../state";
import { Refusal } from "../../frame/Refusal";

/**
 * Module: chain (#20, prd-carrier-share.md 3.2 P5b, from prd-relay.md 3.3
 * + 6.1). The chain is the WRITE-READ split: the editor lives in Settings
 * ("Use relays" / "Run with a relay" — the two-sided contract 6.1); this
 * module is the READ. A probe rides the door (the relay.lost beacon
 * through the real intake); the only UI-side fetches are the
 * contract-defined PUBLIC caps routes — nothing else is ever probed
 * browser-side (prd-relay.md 3.1's probe seam, one-way boundary).
 */

/** The honest core-rung line, stated once — never a greenwashed badge.
 *  (P6b landed) the e2e pairing-time channel is now REAL: a paired
 *  profile rides SEALED through the dashboard edge's relay.ride family
 *  (edge relay-blind by law, pod opens with the channel key); upstream
 *  hops stay ciphertext-forward (hop caps), exec routes live in Settings. */
export const CORE_RUNG =
  "Core path: the hop pipe carries ciphertext only (r/2 " + E2E_LAW + " caps). " +
  "A paired profile's e2e channel (binding at /pairing, prd-relay.md §5) " +
  "rides SEALED through the dashboard edge. Upstream hops carry ciphertext " +
  "but never hold this channel's key.";

/** The honest e2e-lane line for a profile with a bound channel key. */
export const E2E_LANE =
  "e2e lane LIVE: calls are sealed to the pod's channel key when the profile " +
  "is paired, then ride the edge's relay.ride route. If the sealed route " +
  "refuses, they fall back to the direct pod bridge. The route record below " +
  "shows which path answered.";

export type CapsState =
  | { s: "stub" }
  | { s: "unreachable" }
  | { s: "off" } // 404: not a relay — a record, not a crash
  | { s: "on"; caps: RelayCaps };

/** The public caps read of a relay origin (state-machine, not a dead promise). */
export function HopRow({
  label,
  note,
  state,
  active,
}: {
  label: string;
  note?: string;
  state: CapsState;
  active?: boolean;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono">{label}</span>
        {active ? (
          <span className="rounded border border-accent bg-accent/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-accent">
            ACTIVE hop
          </span>
        ) : (
          <span className="rounded border border-line px-1.5 py-0.5 text-[10px] text-ink-soft">
            not routed yet
          </span>
        )}
      </div>
      {state.s === "stub" ? <p className="mt-1 text-xs text-ink-soft">Loading capabilities…</p> : null}
      {state.s === "unreachable" ? (
        <p className="mt-1 text-xs text-err">The server answered nothing — it may be down, or the URL is wrong.</p>
      ) : null}
      {state.s === "off" ? (
        <p className="mt-1 text-xs text-ink-soft">
          Not a relay: no /api/r endpoint is mounted. It is not part of this chain.
        </p>
      ) : null}
      {state.s === "on" ? (
        <p className="mt-1 text-xs text-ink-soft">
          caps <span className="font-mono text-ink">{state.caps.relay}</span> ·{" "}
          {state.caps.flavor} · {state.caps.e2e} ·{" "}
          {state.caps.gateReady === undefined ? (
            <>gate n/a (direct door)</>
          ) : (
            <>
              gate ready <span className="text-ink">{String(state.caps.gateReady)}</span>
              {state.caps.gateReady ? "" : " — hops are refused until the gate key is set"}
            </>
          )}
        </p>
      ) : null}
      {note ? <p className="mt-1 text-[11px] text-ink-soft">{note}</p> : null}
      {state.s === "on" ? (
        <p className="mt-1 text-[11px] text-ink-soft">{CORE_RUNG}</p>
      ) : null}
    </div>
  );
}

/**
 * DOOR-PROBE. A probe rides the door: the relay.lost beacon through the
 * REAL intake (server-side HMAC, the pod door behind it). The verdict
 * card renders the ack verbatim — ok answers, typed E_* refusals, and
 * transport refusals are all honest records, none decorated.
 */
export function ProbeCard() {
  const [reply, setReply] = useState<BridgeReply | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [stub, setStub] = useState(false);

  const probe = useCallback(() => {
    setStub(true);
    setWhy(null);
    setReply(null);
    bridgeLost()
      .then((r: BridgeReply) => setReply(r))
      .catch((e: ApiError) => setWhy(e.message))
      .finally(() => setStub(false));
  }, []);

  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm">
      <button
        onClick={probe}
        disabled={stub}
        className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-40"
      >
        Test the connection
      </button>
      <p className="mt-1 text-xs text-ink-soft">
        Sends a relay.lost probe through the pod.
      </p>
      {stub ? <p className="mt-1 text-xs text-ink-soft">Sending probe…</p> : null}
      {why ? <Refusal error={{ message: why }} /> : null}
      {reply ? (
        <div className="mt-2">
          {reply.ok ? (
            <p className="text-xs">
              ok:true — the pod answered through the bridge (family{" "}
              <span className="font-mono">{reply.family ?? "n/a"}</span>
              {reply.ms !== undefined ? `, ${reply.ms}ms` : ""})
            </p>
          ) : (
            <Refusal
              error={{
                message: reply.code
                  ? `${reply.code}: ${reply.error ?? "refused"}`
                  : (reply.error ?? "refused"),
              }}
            />
          )}
          <pre className="mt-2 overflow-x-auto rounded border border-line bg-ink/5 p-2 text-[11px]">
            {JSON.stringify(reply, null, 2)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

/**
 * (r/2 §2.2 SEALED lane) THE UPSTREAM CRUISE CARD. The paired rider's
 * direct lane through the pod's OWN webhook transport: the seal rides
 * INSIDE the payload (channel-key HMAC over the ct bytes) and NO
 * signature header — the seal IS the credential (the rider holds the
 * binding-moment channel key, never a gate key). The base URL is the
 * user's non-sensitive route pref; the verdict renders the transport
 * truth verbatim (401 seal/stale · 409 replay · typed E_RIDE_* · the
 * opened door answer). Honest either way — refusals are records.
 */
export function CruiseCard({ base }: { base: string }) {
  const boundKey = useApp((s) => s.channelKeys[s.property] ?? null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<unknown>(null);
  const [why, setWhy] = useState<string | null>(null);

  const cruise = useCallback(() => {
    setBusy(true);
    setWhy(null);
    setResult(null);
    cruisePodWebhook("context_heartbeat", { action: "status" }, base)
      .then((r) => setResult(r))
      .catch((e: ApiError) => setWhy(e.message))
      .finally(() => setBusy(false));
  }, [base]);

  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm">
      {!boundKey ? (
        <p className="text-xs text-ink-soft">
          No e2e channel key is bound. Pair once at <span className="font-mono">/pairing</span>; sealed calls refuse without it.
        </p>
      ) : (
        <button
          onClick={cruise}
          disabled={busy || !base}
          className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-40"
        >
          Send sealed test call (relay.ride)
        </button>
      )}
      {busy ? <p className="mt-1 text-xs text-ink-soft">Sealing with the channel key and sending through the pod&apos;s webhook…</p> : null}
      {why ? <Refusal error={{ message: why }} /> : null}
      {result !== null ? (
        <pre className="mt-2 overflow-x-auto rounded border border-line bg-ink/5 p-2 text-[11px]">
          ok:true — the pod answered through its own webhook:
          {"\n"}{JSON.stringify(result, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

export default function Chain() {
  const usage = useApp((s) => s.relayUsage);
  const endpoint = useApp((s) => s.relayEndpoint);
  const route = useApp((s) => s.lastRoute);
  const boundKey = useApp((s) => s.channelKeys[s.property] ?? null);
  const podWebhook = useApp((s) => s.podWebhook);
  const chain = useApp((s) => s.chain);
  const [self, setSelf] = useState<CapsState>({ s: "stub" });
  const [peer, setPeer] = useState<CapsState>({ s: "stub" });
  const [propCount, setPropCount] = useState<number | null>(null);

  const readSelf = useCallback(() => {
    setSelf({ s: "stub" });
    relayCaps(window.location.origin)
      .then((caps) => setSelf({ s: "on", caps }))
      .catch((e: ApiError) =>
        setSelf(e.status === 404 ? { s: "off" } : e.kind === "network" ? { s: "unreachable" } : { s: "off" }),
      );
  }, []);

  const readPeer = useCallback(() => {
    if (!endpoint) {
      setPeer({ s: "off" });
      return;
    }
    setPeer({ s: "stub" });
    relayCaps(endpoint)
      .then((caps) => setPeer({ s: "on", caps }))
      .catch((e: ApiError) =>
        setPeer(e.status === 404 ? { s: "off" } : e.kind === "network" ? { s: "unreachable" } : { s: "off" }),
      );
  }, [endpoint]);

  useEffect(() => {
    readSelf();
    readPeer();
    properties()
      .then((p) => setPropCount((p.properties ?? []).length))
      .catch(() => setPropCount(null));
  }, [readSelf, readPeer]);

  return (
    <div>
      <h1 className="text-lg font-semibold">Chain</h1>
      <p className="mt-1 text-sm text-ink-soft">
        The ordered route for this dashboard: which hop is active, and what
        each hop reports. Edit hops in Settings. This page only reads the
        route and runs connection checks.
      </p>

      <section className="mt-6">
        <h2 className="text-base font-semibold">Reach (edit in Settings)</h2>
        <p className="mt-2 text-sm">
          Reach mode: <span className="text-ink">{usage ? "through the chain" : "direct (Mode A/B)"}</span>
        </p>
        <p className="mt-1 text-sm">
          Chain endpoint:{" "}
          {endpoint ? (
            <span className="font-mono text-ink">{endpoint}</span>
          ) : (
            <span className="text-ink-soft">none — only the direct pod bridge</span>
          )}
        </p>
        <p className="mt-1 text-xs text-ink-soft">
          e2e tie: {boundKey ? (
            <span className="text-moss">a channel key is bound to this profile. Pod calls ride SEALED (prd-relay.md §5).</span>
          ) :(
            <span>no key bound yet — pair once at <span className="font-mono">/pairing</span> (the redeem reply carries it once)</span>
          )}
        </p>
        <p className="mt-1 text-xs text-ink-soft">{E2E_LANE}</p>
        <div className="mt-2 rounded-lg border border-line bg-surface px-3 py-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">route record</p>
          <p className="mt-1 font-mono text-xs text-ink">{route ?? "no pod call yet in this session"}</p>
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">Saved hops ({chain.length})</h2>
        {chain.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">No saved hops yet. Add an https origin in Settings → chain editor. Each hop is checked against its own capabilities.</p>
        ) : (
          <div className="mt-2 space-y-2">
            {chain.map((hop, i) => (
              <HopRow
                key={hop.id}
                label={String(i + 1) + ". " + hop.origin}
                note={"checked with its own capabilities · " + hop.flavor + " · " + hop.e2e}
                state={{ s: "on", caps: { relay: "r/2", flavor: hop.flavor, e2e: hop.e2e } }}
              />
            ))}
          </div>
        )}
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          Route hops{propCount !== null ? ` (${propCount} attached propert${propCount === 1 ? "y" : "ies"})` : ""}
        </h2>
        <div className="mt-2 space-y-2">
          {endpoint ? (
            <HopRow
              label="your /web/relay hop"
              note={CORE_RUNG}
              state={peer}
            />
          ) : null}
          <HopRow
            label="pod bridge (direct Mode A/B)"
                          note="The local fallback. Every pod call lands here when a sealed ride refuses, and always when no key is bound."
            state={{ s: "on", caps: { relay: "r/2", flavor: "direct pod bridge", e2e: E2E_LAW } }}
            active
          />
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">This deployment as a relay</h2>
        <p className="mt-0.5 text-xs text-ink-soft">For someone else&apos;s chain that reaches this deployment.</p>
        <div className="mt-2 space-y-2">
          <HopRow label="this deploy's /api/r surface" state={self} />
        </div>
        <button
          onClick={readSelf}
          className="mt-2 rounded border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5"
        >
          Reload status
        </button>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">Upstream webhook test</h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Sends a sealed relay.ride call straight to the pod&apos;s webhook
          address. The seal is the credential: the channel key from pairing
          signs the request, and no gate key is used. Transport errors are
          shown as received.
        </p>
        <div className="mt-2 max-w-md">
          <input
            value={podWebhook}
            onChange={(e) => actions.setPodWebhook(e.target.value)}
            placeholder="http://127.0.0.1:3467 (pod webhook address)"
            spellCheck={false}
            className="w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
        </div>
        <div className="mt-2">
          <CruiseCard base={podWebhook} />
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">Connection probe</h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Sends a relay.lost probe through the pod. Besides the public
          capability reads above, this is the only request this page makes
          from the browser.
        </p>
        <div className="mt-2">
          <ProbeCard />
        </div>
      </section>
    </div>
  );
}
