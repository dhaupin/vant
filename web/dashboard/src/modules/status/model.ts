import { ApiError } from "../../api";

/**
 * Pure helpers for the Status page: failure classification and the safety
 * report shape. The pod owns the report; this module only drops what it
 * cannot trust and never invents a count.
 */

export type CardKind =
  | { s: "checking" }
  | { s: "up"; detail: string }
  | { s: "offline" }
  | { s: "refused"; status?: number; why: string };

export type PipelineGroup = { scanned: number; gated: number; unwired: string[] };

export type PipelineReport = {
  v: number;
  scanned: number;
  modules: Array<{ name: string; wired: string[]; role?: string }>;
  entryPoints?: Partial<PipelineGroup>;
  helpers?: Partial<PipelineGroup>;
  unwired: string[];
  exempt: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Same rule for every probe card: unreachable and refused read differently. */
export function probeFailure(err: unknown): CardKind {
  if (err instanceof ApiError && err.kind !== "network") {
    return { s: "refused", status: err.status, why: err.message };
  }
  return { s: "offline" };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readPartialGroup(raw: unknown): Partial<PipelineGroup> | undefined {
  if (!isRecord(raw)) return undefined;
  const group: Partial<PipelineGroup> = {};
  if (typeof raw.scanned === "number") group.scanned = raw.scanned;
  if (typeof raw.gated === "number") group.gated = raw.gated;
  if (Array.isArray(raw.unwired)) group.unwired = strings(raw.unwired);
  return group;
}

/**
 * Validate the safety report and fill optional collections with empty arrays.
 * A report without `scanned` or `unwired` is refused; missing optional lists
 * never crash the card.
 */
export function normalizePipelineReport(raw: unknown): PipelineReport | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.scanned !== "number" || !Array.isArray(raw.unwired)) return null;
  const modules: PipelineReport["modules"] = [];
  if (Array.isArray(raw.modules)) {
    for (const item of raw.modules) {
      if (!isRecord(item) || typeof item.name !== "string") continue;
      modules.push({
        name: item.name,
        wired: strings(item.wired),
        ...(typeof item.role === "string" ? { role: item.role } : {}),
      });
    }
  }
  return {
    v: typeof raw.v === "number" ? raw.v : 0,
    scanned: raw.scanned,
    modules,
    entryPoints: readPartialGroup(raw.entryPoints),
    helpers: readPartialGroup(raw.helpers),
    unwired: strings(raw.unwired),
    exempt: strings(raw.exempt),
  };
}

export function readStatusGroup(
  raw: Partial<PipelineGroup> | undefined,
  fallback: PipelineGroup,
): PipelineGroup {
  if (!raw) return fallback;
  return {
    scanned: typeof raw.scanned === "number" ? raw.scanned : fallback.scanned,
    gated: typeof raw.gated === "number" ? raw.gated : fallback.gated,
    unwired: Array.isArray(raw.unwired) ? raw.unwired : fallback.unwired,
  };
}

export function pipelineGroups(r: PipelineReport): {
  entryPoints: PipelineGroup;
  helpers: PipelineGroup;
} {
  const summarize = (role: "entry" | "helper"): PipelineGroup => {
    const rows = (Array.isArray(r.modules) ? r.modules : []).filter(
      (m) => (m.role === "entry" ? "entry" : "helper") === role,
    );
    const unwired = rows
      .filter((m) => !Array.isArray(m.wired) || m.wired.length === 0)
      .map((m) => m.name);
    return { scanned: rows.length, gated: rows.length - unwired.length, unwired };
  };
  return {
    entryPoints: readStatusGroup(r.entryPoints, summarize("entry")),
    helpers: readStatusGroup(r.helpers, summarize("helper")),
  };
}
