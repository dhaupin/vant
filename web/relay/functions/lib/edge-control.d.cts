/** Types for edge-control.cjs (vant#605). Keep in step with the source. */

export declare const LIMITS: {
    readonly maxInFlight: number;
    readonly maxQueue: number;
    readonly retryAfterSec: number;
};

export declare const CODE_QUEUE_FULL: string;

export type EdgeLimits = typeof LIMITS;

export interface EdgeSlot {
    ok: true;
    release(): void;
}

export interface EdgeRefusal {
    ok: false;
    code: string;
    inFlight: number;
    queued: number;
    retryAfter: number;
}

export interface EdgeStats {
    inFlight: number;
    queued: number;
    accepted: number;
    refused: number;
    completed: number;
    limits: EdgeLimits;
}

export declare function acquire(limits?: EdgeLimits): EdgeSlot | Promise<EdgeSlot> | EdgeRefusal;
export declare function stats(): EdgeStats;
export declare function reset(): void;
export declare function hmacHex(secret: string, message: string): Promise<string>;
