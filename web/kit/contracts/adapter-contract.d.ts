/** Declaration for the vendored adapter contract (web/kit source twin, vant-adapters/1). */

export declare const CONTRACT_VERSION: string;
export declare const PACK_SCHEMA: string;
export declare const EXPORT_SCHEMA: string;
export declare const ADAPTER_ENDPOINTS: readonly string[];
export declare const READ_ONLY_TOOLS: readonly string[];
export declare const EGRESS: {
  readonly maxQueriesPerExport: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly retries: number;
};
export declare const CODES: {
  readonly PROPERTY_INVALID: string;
  readonly PROPERTY_UNCONFIGURED: string;
  readonly NO_TOKEN: string;
  readonly PACK_ID_INVALID: string;
  readonly PACK_UNKNOWN: string;
  readonly PACK_SHAPE: string;
  readonly TOOL_REFUSED: string;
  readonly UPSTREAM_REFUSED: string;
  readonly UPSTREAM_ERROR: string;
  readonly UPSTREAM_SHAPE: string;
  readonly RESPONSE_TOO_LARGE: string;
  readonly UNREACHABLE: string;
  readonly BREAKER: string;
};
export declare const ADAPTER: {
  readonly id: string;
  readonly version: string;
  readonly kind: string;
  readonly scopes: readonly string[];
  readonly endpoints: readonly string[];
  readonly tools: readonly string[];
  readonly egress: {
    readonly maxQueriesPerExport: number;
    readonly maxResponseBytes: number;
    readonly timeoutMs: number;
    readonly retries: number;
  };
  readonly audit: boolean;
};

export interface EvidenceQuery {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}
export interface EvidenceControl {
  id: string;
  title: string;
  objective: string;
  queries: EvidenceQuery[];
}
export interface CompliancePack {
  schema: string;
  id: string;
  title: string;
  description: string;
  standard: { id: string; name: string; scope: string };
  retentionDays: number;
  notice: string;
  controls: EvidenceControl[];
}
export type PackValidation =
  | { ok: true; pack: CompliancePack }
  | { ok: false; code: string; error: string };

export declare function validatePack(pack: unknown): PackValidation;
export declare function validatePackPair(packJson: unknown, evidence: unknown): PackValidation;
export declare function flattenQueries(pack: CompliancePack): Array<{ controlId: string; query: EvidenceQuery }>;
export declare function canonicalJson(value: unknown): string;
