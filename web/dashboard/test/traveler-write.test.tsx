import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdvanceTravelerCard,
  AdvanceTravelerGate,
  AdvanceVerdictView,
  buildCarryArgs,
  buildHopArgs,
  parseDetailText,
  requestCarry,
  requestHop,
} from "../src/modules/traveler/advance";

/**
 * The T3 WRITE half of the traveler surface, pinned:
 *
 *   V1 — form validation: blank/prefix ids, empty ops and non-object JSON
 *        detail refuse locally BEFORE any wire.
 *   H1 — a hop sends `traveler_hop` with only the typed fields, returns the
 *        new address and readdressed fact, and renders the success message.
 *   H2 — bad JSON detail is refused without calling the door, and the
 *        refusal view shows the reason.
 *   C1 — a carry sends `traveler_carry` with one station and renders the
 *        letter's new address on success; a refused stage is a refusal,
 *        never a success.
 *   R1 — typed door refusals (RPC code and operator denial) keep their code
 *        and message and render through the shared Refusal primitive.
 */

const ID = "a".repeat(64);
const NEW_ID = "b".repeat(64);
const THIRD_ID = "c".repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("traveler move — validation before the wire", () => {
  it("V1: parses detail as an optional JSON object only", () => {
    expect(parseDetailText("")).toEqual({ ok: true });
    expect(parseDetailText("   ")).toEqual({ ok: true });
    expect(parseDetailText('{"lot":"A-12"}')).toEqual({ ok: true, detail: { lot: "A-12" } });
    expect(parseDetailText("{bad").ok).toBe(false);
    expect(parseDetailText("[1,2]").ok).toBe(false);
    expect(parseDetailText("null").ok).toBe(false);
    expect(parseDetailText("42").ok).toBe(false);
  });

  it("V2: refuses a blank id, a prefix id, a missing op and bad detail before any send", () => {
    expect(buildHopArgs({ id: "", op: "station:press" }).ok).toBe(false);
    expect(buildHopArgs({ id: ID.slice(0, 12), op: "station:press" }).ok).toBe(false);
    expect(buildHopArgs({ id: ID, op: "   " })).toMatchObject({ ok: false });
    expect(buildHopArgs({ id: ID, op: "station:press", detailText: "{bad" })).toMatchObject({
      ok: false,
    });
    expect(
      buildHopArgs({
        id: ` ${ID} `,
        op: " station:press ",
        by: " press-2 ",
        detailText: '{"lot":"A-12"}',
      }),
    ).toEqual({
      ok: true,
      args: { id: ID, op: "station:press", by: "press-2", detail: { lot: "A-12" } },
    });

    expect(buildCarryArgs({ id: ID, op: "" }).ok).toBe(false);
    expect(
      buildCarryArgs({ id: ` ${ID} `, op: " station:bind ", by: " binder ", carrier: " stone " }),
    ).toEqual({
      ok: true,
      args: { id: ID, stations: [{ op: "station:bind", by: "binder", carrier: "stone" }] },
    });
  });
});

describe("traveler move — hop", () => {
  it("H1: sends traveler_hop with the typed args and shows the new address", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          result: { hopped: true, id: NEW_ID, fromId: ID, seq: 2, readdressed: true },
        }),
        { status: 200 },
      ),
    );

    const verdict = await requestHop({
      id: ID,
      op: "station:press",
      by: "press-2",
      detailText: '{"lot":"A-12"}',
    });

    expect(verdict.s).toBe("ok");
    if (verdict.s !== "ok") throw new Error("expected ok verdict");
    expect(verdict.tool).toBe("traveler_hop");
    expect(verdict.newId).toBe(NEW_ID);
    expect(verdict.message).toContain(NEW_ID);
    expect(verdict.message).toContain("address changed");
    expect(verdict.result).toEqual({
      hopped: true,
      id: NEW_ID,
      fromId: ID,
      seq: 2,
      readdressed: true,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toContain("/api/mcp/exec");
    const body = JSON.parse(String(init.body)) as { tool: string; args: Record<string, unknown> };
    expect(body.tool).toBe("traveler_hop");
    expect(body.args).toEqual({
      id: ID,
      op: "station:press",
      by: "press-2",
      detail: { lot: "A-12" },
    });

    const html = renderToString(
      <AdvanceVerdictView verdict={verdict} onReadHistory={() => {}} />,
    );
    expect(html).toContain("Hop recorded");
    expect(html).toContain(NEW_ID);
    expect(html).toContain("Read history");
    expect(html).toContain("Raw answer from the pod");
    expect(html).not.toContain("did not go through");
  });

  it("H2: invalid JSON detail is refused without calling the door, and the refusal is shown", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const verdict = await requestHop({
      id: ID,
      op: "station:press",
      detailText: "{not json",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(verdict.s).toBe("refused");
    if (verdict.s !== "refused") throw new Error("expected refused verdict");
    expect(verdict.why).toContain("JSON object");
    expect(verdict.why).toContain("Nothing was sent.");

    const html = renderToString(<AdvanceVerdictView verdict={verdict} />);
    expect(html).toContain("JSON object");
    expect(html).toContain("Nothing was sent.");
    expect(html).toContain("Message from the pod:");

    const nonObject = await requestHop({ id: ID, op: "station:press", detailText: "[1,2]" });
    expect(nonObject.s).toBe("refused");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("traveler move — carry", () => {
  it("C1: sends traveler_carry with one station and shows the letter's new address", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            built: 1,
            landed: 1,
            stages: [{ op: "station:bind", by: "binder" }],
            refused: null,
            walk: { ok: true, stations: 1, gaps: 0, rewrites: 0 },
            letter: { id: NEW_ID, seq: 2, assembly: {} },
          },
        }),
        { status: 200 },
      ),
    );

    const verdict = await requestCarry({
      id: ID,
      op: "station:bind",
      by: "binder",
      carrier: "stone",
    });

    expect(verdict.s).toBe("ok");
    if (verdict.s !== "ok") throw new Error("expected ok verdict");
    expect(verdict.tool).toBe("traveler_carry");
    expect(verdict.newId).toBe(NEW_ID);
    expect(verdict.message).toContain("Carry recorded");
    expect(verdict.message).toContain(NEW_ID);
    expect(verdict.message).toContain("1 of 1 station landed");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { tool: string; args: Record<string, unknown> };
    expect(body.tool).toBe("traveler_carry");
    expect(body.args).toEqual({
      id: ID,
      stations: [{ op: "station:bind", by: "binder", carrier: "stone" }],
    });

    const html = renderToString(<AdvanceVerdictView verdict={verdict} />);
    expect(html).toContain("Carry recorded");
    expect(html).toContain(NEW_ID);
    expect(html).not.toContain("did not go through");
  });

  it("C2: a refused carry stage is shown as a refusal, never as a success", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            ok: false,
            built: 0,
            landed: 0,
            stages: [],
            refused: "escrow denied at station:bind",
            walk: { ok: false, stations: 1, gaps: 0, rewrites: 0 },
            letter: null,
          },
        }),
        { status: 200 },
      ),
    );

    const verdict = await requestCarry({ id: ID, op: "station:bind" });
    expect(verdict.s).toBe("refused");
    if (verdict.s !== "refused") throw new Error("expected refused verdict");
    expect(verdict.why).toContain("The pod refused this carry");
    expect(verdict.why).toContain("escrow denied at station:bind");

    const html = renderToString(<AdvanceVerdictView verdict={verdict} />);
    expect(html).toContain("escrow denied at station:bind");
    expect(html).not.toContain("Carry recorded");
  });
});

describe("traveler move — typed refusals and card copy", () => {
  it("R1: a typed door refusal keeps its code and message and renders the refusal", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: "STORAGE_NOT_FOUND", message: "traveler not found in the pin ledger" },
        }),
        { status: 200 },
      ),
    );

    const verdict = await requestHop({ id: ID, op: "station:press" });
    expect(verdict.s).toBe("refused");
    if (verdict.s !== "refused") throw new Error("expected refused verdict");
    expect(verdict.code).toBe("STORAGE_NOT_FOUND");
    expect(verdict.why).toContain("STORAGE_NOT_FOUND");
    expect(verdict.why).toContain("traveler not found in the pin ledger");

    const html = renderToString(<AdvanceVerdictView verdict={verdict} />);
    expect(html).toContain("STORAGE_NOT_FOUND");
    expect(html).toContain("traveler not found in the pin ledger");
    expect(html).not.toContain("Hop recorded");
  });

  it("R2: an operator-seat denial keeps its typed code and renders as refused", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "E_OPERATOR_TOOL_DENIED",
            message: "operator seat is not allowed to call traveler_hop",
          },
        }),
        { status: 200 },
      ),
    );

    const verdict = await requestHop({ id: ID, op: "station:press" });
    expect(verdict.s).toBe("refused");
    if (verdict.s !== "refused") throw new Error("expected refused verdict");
    expect(verdict.code).toBe("E_OPERATOR_TOOL_DENIED");
    expect(verdict.why).toContain("E_OPERATOR_TOOL_DENIED");
    expect(verdict.why).toContain("operator seat is not allowed to call traveler_hop");

    const html = renderToString(<AdvanceVerdictView verdict={verdict} />);
    expect(html).toContain("E_OPERATOR_TOOL_DENIED");
    expect(html).not.toContain("Hop recorded");
  });

  it("C0: the move card names both actions, the exact-id rule, and the pin-ledger limit", () => {
    const html = renderToString(<AdvanceTravelerCard />);
    expect(html).toContain("Move a traveler");
    expect(html).toContain("Packet ID (64-character hex address)");
    expect(html).toContain("Hop packet");
    expect(html).toContain("Carry one station");
    expect(html).toContain("operator");
    expect(html).toContain("pin ledger");
    expect(html).toContain("List packets");
    expect(html).not.toContain("Carry recorded");
    expect(html).not.toContain("Hop recorded");
    // THIRD_ID documents that a second distinct address is a separate packet;
    // the SSR card starts blank and never invents an id.
    expect(html).not.toContain(THIRD_ID);
  });

  it("G1: a non-operator seat sees the operator-seat notice and no move controls", () => {
    const html = renderToString(<AdvanceTravelerGate operator={false} />);
    expect(html).toContain("traveler-move-gate");
    expect(html).toContain("Moving a traveler needs an operator seat");
    expect(html).not.toContain("Hop packet");
    expect(html).not.toContain("Carry one station");
  });

  it("G2: an operator seat renders the move card", () => {
    const html = renderToString(<AdvanceTravelerGate operator />);
    expect(html).toContain("Hop packet");
    expect(html).toContain("Carry one station");
    expect(html).not.toContain("traveler-move-gate");
  });
});
