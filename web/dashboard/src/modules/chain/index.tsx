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
import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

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
  "Relays carry encrypted text only (r/2 " + E2E_LAW + " caps). " +
  "Your profile's secure channel (linked at /pairing) stays sealed through " +
  "this site's relay. Other relays forward encrypted text " +
  "but never hold your key.";

/** The honest e2e-lane line for a profile with a bound channel key. */
export const E2E_LANE =
  "When your profile has an encryption key (linked on the Pairing page), pod calls are sealed with the pod's key and sent through this site's relay. " +
  "If that fails, they fall back to a direct pod call. " +
  "The route record below shows which path answered.";

export type CapsState =
  | { s: "stub" }
  | { s: "unreachable" }
  | { s: "off" } // 404: not a relay — a record, not a crash
  | { s: "refused"; why: string } // answered, but the relay was refused or unreadable — never "not a relay"
  | { s: "on"; caps: RelayCaps };

/** Classify a failed caps read. Only a 404 is "not a relay"; a network
 *  failure is "unreachable"; any other answer (HTTP error, unreadable caps,
 *  an unsupported relay version, encryption not required) is a REFUSAL that
 *  keeps the reason — a 500 must never read as "this server is not a relay". */
export function capsFailure(e: unknown): CapsState {
  if (e instanceof ApiError) {
    if (e.status === 404) return { s: "off" };
    if (e.kind === "network") return { s: "unreachable" };
    return { s: "refused", why: e.message };
  }
  return { s: "unreachable" };
}

/** The public caps read of a relay origin (state-machine, not a dead promise). */
export function HopRow({
  label,
  note,
  state,
  active,
  direct,
}: {
  label: string;
  note?: string;
  state: CapsState;
  active?: boolean;
  direct?: boolean;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-all font-mono">{label}</span>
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
      {state.s === "stub" ? <p className="mt-1 text-xs text-ink-soft">Checking what this hop supports…</p> : null}
      {state.s === "unreachable" ? (
        <p className="mt-1 text-xs text-err">This server answered nothing. It may be down, or the address may be wrong.</p>
      ) : null}
      {state.s === "off" ? (
        <p className="mt-1 text-xs text-ink-soft">
          Not a relay. This server does not run a relay endpoint, so it is not part of this chain.
        </p>
      ) : null}
      {state.s === "refused" ? (
        <p className="mt-1 text-xs text-err" data-testid="hop-refused">
          {state.why}
        </p>
      ) : null}
      {state.s === "on" ? (
        <>
          <p className="mt-1 text-xs text-ink-soft">
            {state.caps.gateReady === undefined
              ? direct
                ? "Direct connection to the pod. No relay signature gate is needed."
                : "This hop did not report its signature gate status. Check it again from Settings to see if its gate is ready."
              : state.caps.gateReady
                ? "This relay requires encryption and is ready for signed requests."
                : "This relay requires encryption, but its shared secret is not set yet. Calls through it wait until the key is set."}
          </p>
          <p className="mt-1 font-mono text-[10px] text-ink-soft">
            Supports <span className="text-ink">{state.caps.relay}</span> ·{" "}
            {state.caps.flavor} · {state.caps.e2e} ·{" "}
            {state.caps.gateReady === undefined ? (
              direct ? <>gate n/a (direct pod link)</> : <>gate status not reported</>
            ) : (
              <>
                gate ready <span className="text-ink">{String(state.caps.gateReady)}</span>
              </>
            )}
          </p>
        </>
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
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const token = useApp((s) => s.tokens[s.property] ?? "");
  const seatReady = bound || !!token;

  const probe = useCallback(() => {
    if (!seatReady) {
      setReply(null);
      setWhy("No pod seat is active for this dashboard. Bind an operator seat or a guest seat in Settings, then test the connection.");
      return;
    }
    setStub(true);
    setWhy(null);
    setReply(null);
    bridgeLost()
      .then((r: BridgeReply) => setReply(r))
      .catch((e: ApiError) => setWhy(e.message))
      .finally(() => setStub(false));
  }, [seatReady]);

  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm">
      <Help text="Sends one small relay.lost signal through the active pod seat and shows the pod's reply. A refusal keeps its typed code; nothing is hidden.">
        <button
          type="button"
          onClick={probe}
          disabled={stub || !seatReady}
          className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-40"
        >
          {stub ? "Testing…" : "Test the connection"}
        </button>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Sends a small test signal through the pod to check the connection.
      </p>
      {!seatReady ? (
        <p className="mt-1 text-xs text-ink-soft" data-testid="probe-no-seat">
          No pod seat is active for this dashboard. Bind an operator seat or a guest seat in{" "}
          <AppLink to="/settings">Settings</AppLink>, then test the connection.
        </p>
      ) : null}
      {stub ? <p className="mt-1 text-xs text-ink-soft">Sending test…</p> : null}
      {why ? <Refusal error={{ message: why }} /> : null}
      {reply ? (
        <div className="mt-2">
          {reply.ok ? (
            <p className="text-xs">
              Connected — the pod answered through the link
              {reply.ms !== undefined ? ` in ${reply.ms} ms` : ""}.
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
          <details className="mt-2 text-xs text-ink-soft">
            <summary className="cursor-pointer">
              <Help text="Shows the complete bridge reply as JSON, including fields this card does not summarize.">Show raw answer from the pod</Help>
            </summary>
            <pre className="mt-1 overflow-x-auto rounded border border-line bg-ink/5 p-2 text-[11px]">
              {JSON.stringify(reply, null, 2)}
            </pre>
          </details>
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
          <Help text="Sealed calls use the channel key bound when you redeem a pairing voucher on the Pairing page. Without that key this lane stays off.">No encryption key is set.</Help> Pair once at <span className="font-mono">/pairing</span>; sealed calls need this key.
        </p>
      ) : (
        <Help text="Sends one sealed context_heartbeat call straight to the pod webhook address. The channel key signs the envelope, so no gate key is needed.">
          <button
            type="button"
            onClick={cruise}
            disabled={busy || !base}
            className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-40"
          >
            {busy ? "Sending…" : "Send sealed test call"}
          </button>
        </Help>
      )}
      {busy ? <p className="mt-1 text-xs text-ink-soft">Sealing the call and sending it to the pod&apos;s webhook…</p> : null}
      {why ? <Refusal error={{ message: why }} /> : null}
      {result !== null ? (
        <div className="mt-2">
          <p className="text-xs">The pod answered through its own webhook.</p>
          <details className="mt-1 text-xs text-ink-soft">
            <summary className="cursor-pointer">
              <Help text="Shows the opened door answer as JSON exactly as the pod returned it.">Show raw answer from the pod</Help>
            </summary>
            <pre className="mt-1 overflow-x-auto rounded border border-line bg-ink/5 p-2 text-[11px]">
              {JSON.stringify(result, null, 2)}
            </pre>
          </details>
        </div>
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
  const podEndpoint = useApp((s) => s.podEndpoint);
  const chain = useApp((s) => s.chain);
  const [self, setSelf] = useState<CapsState>({ s: "stub" });
  const [peer, setPeer] = useState<CapsState>({ s: "stub" });
  const [propCount, setPropCount] = useState<number | null>(null);
  const failover = typeof route === "string" && route.startsWith("failover");
  const relayActive = !podEndpoint && usage && !!boundKey && !failover;

  const readSelf = useCallback(() => {
    setSelf({ s: "stub" });
    relayCaps(window.location.origin)
      .then((caps) => setSelf({ s: "on", caps }))
      .catch((e: unknown) => setSelf(capsFailure(e)));
  }, []);

  const readPeer = useCallback(() => {
    if (!endpoint) {
      setPeer({ s: "off" });
      return;
    }
    setPeer({ s: "stub" });
    relayCaps(endpoint)
      .then((caps) => setPeer({ s: "on", caps }))
      .catch((e: unknown) => setPeer(capsFailure(e)));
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
      <h1 className="text-lg font-semibold">
        <Help text="Shows the route pod calls take from this dashboard, the active hop, and the public capabilities each hop reports. Change the route in Settings.">Chain</Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">
        See how calls travel from this dashboard to your pod: the route in use,
        which hop is active, and what each hop supports. Change the route in{" "}
        <AppLink to="/settings">Settings</AppLink>. This page only shows the
        route and runs checks.
      </p>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="The route chosen in Settings and the result of the last pod call in this browser session.">Your route</Help>
        </h2>
        <p className="mt-2 text-sm">
          How calls travel:{" "}
          <span className="text-ink">
            {podEndpoint
              ? "directly from this browser to the pod address you entered"
              : failover
                ? "through the relay chain, with the last call failing over to the direct pod link"
                : usage && boundKey
                  ? "through the relay chain"
                  : usage
                    ? "direct from this site (relay use is on, but no encryption key is bound yet)"
                    : "direct from this site"}
          </span>
        </p>
        <p className="mt-1 text-sm">
          Saved relay origin:{" "}
          {endpoint ? (
            <span className="break-all font-mono text-ink">{endpoint}</span>
          ) : (
            <span className="text-ink-soft">none saved</span>
          )}
        </p>
        <p className="mt-1 text-xs text-ink-soft">
          <Help text="A bound channel key lets pod calls travel sealed through the relay. The key is delivered once at pairing and stays in this browser.">Encryption key:</Help> {boundKey ? (
            <span className="text-moss">a key is bound to this profile. Pod calls are sealed.</span>
          ) :(
            <span>
              no key bound yet — pair once on the <AppLink to="/pairing">Pairing page</AppLink>; the key appears once
            </span>
          )}
        </p>
        <p className="mt-1 text-xs text-ink-soft">{E2E_LANE}</p>
        <div className="mt-2 rounded-lg border border-line bg-surface px-3 py-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            <Help text="Names the lane that answered the most recent pod call: edge bridge, sealed ride, direct door, or a failover story.">route record</Help>
          </p>
          <p className="mt-1 text-xs text-ink-soft">Where the last pod call went in this session.</p>
          <p className="mt-1 break-all font-mono text-xs text-ink">{route ?? "no pod call yet in this session"}</p>
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="Relay origins you added to your route in Settings. Each saved hop keeps the capabilities reported when it was added.">Saved hops ({chain.length})</Help>
        </h2>
        {chain.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">
            No saved hops yet. Add an https address in{" "}
            <AppLink to="/settings">Settings</AppLink> → Relay route. Saved hops
            keep the capabilities reported when you added them.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {chain.map((hop, i) => (
              <HopRow
                key={hop.id}
                label={String(i + 1) + ". " + hop.origin}
                note={"what this hop supports · " + hop.flavor + " · " + hop.e2e}
                state={{ s: "on", caps: { relay: "r/2", flavor: hop.flavor, e2e: hop.e2e } }}
              />
            ))}
          </div>
        )}
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="Lists the route hops: the saved relay record when set, this site's relay while it carries calls, then the direct pod link. The active badge marks the hop that currently carries calls.">Route hops{propCount !== null ? ` (${propCount} propert${propCount === 1 ? "y" : "ies"})` : ""}</Help>
        </h2>
        <div className="mt-2 space-y-2">
          {endpoint ? (
            <HopRow
              label="Saved relay origin (local record)"
              note={CORE_RUNG}
              state={peer}
              active={false}
            />
          ) : null}
          {relayActive ? (
            <HopRow
              label="This site's relay (/api/r/relay)"
              note={CORE_RUNG}
              state={self}
              active
            />
          ) : null}
          <HopRow
            label="Pod link (direct connection)"
            note="The local fallback. Every pod call goes here when a sealed call fails, and always when no key is bound."
            state={{ s: "on", caps: { relay: "r/2", flavor: "direct pod link", e2e: E2E_LAW } }}
            active={!relayActive}
            direct
          />
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="Reads this deployment's public relay capabilities so another chain can see whether this site can act as a relay hop.">This site as a relay</Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">For another chain that reaches this deployment.</p>
        <div className="mt-2 space-y-2">
          <HopRow label="This site's relay endpoint (/api/r)" state={self} />
        </div>
        <Help text="Reads the public capabilities page again. A 404 means this deployment does not run a relay endpoint.">
          <button
            type="button"
            onClick={readSelf}
            className="mt-2 rounded border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-ink/5"
          >
            Check again
          </button>
        </Help>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="Tests the sealed lane straight to the pod webhook. This is a diagnostic card; normal pod calls still follow your route.">Send a sealed test call</Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Sends a sealed call straight to the pod&apos;s webhook address. Your
          encryption key from Pairing signs the request, so no gate key is
          needed. Errors are shown as the pod sent them.
        </p>
        <FieldLabel
          className="mt-2 block max-w-md text-xs text-ink-soft"
          htmlFor="pod-webhook"
          label={<>Pod webhook address</>}
          help="The pod's webhook base address, for example http://127.0.0.1:3467. Plain http is allowed only for local network addresses; use https elsewhere."
        >
          <input
            id="pod-webhook"
            value={podWebhook}
            onChange={(e) => actions.setPodWebhook(e.target.value)}
            placeholder="http://127.0.0.1:3467"
            spellCheck={false}
            className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
        </FieldLabel>
        <div className="mt-2">
          <CruiseCard base={podWebhook} />
        </div>
      </section>

      <section className="mt-6">
        <h2 className="text-base font-semibold">
          <Help text="Runs one relay.lost test through the bridge to confirm the pod answers through your active seat.">Connection check</Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Runs one test through the pod. This and the route checks above are the
          only requests this page makes from your browser.
        </p>
        <div className="mt-2">
          <ProbeCard />
        </div>
      </section>
    </div>
  );
}
