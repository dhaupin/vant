/** Types for edge-control.cjs (vant#605). Keep in step with the source. */

export declare const LIMITS: {
    readonly maxInFlight: number;
    readonly maxQueue: number;
    readonly retryAfterSec: number;
};

export declare const STREAM_LIMITS: {
    readonly maxStreams: number;
    readonly retryAfterSec: number;
};

export declare const RATE_LIMITS: {
    readonly perMinuteDefault: number;
    readonly bucketCap: number;
};

export declare const CODE_QUEUE_FULL: string;
export declare const CODE_EDGE_THROTTLED: string;

export type EdgeLimits = typeof LIMITS;
export type EdgeStreamLimits = typeof STREAM_LIMITS;
export type EdgeRateLimits = typeof RATE_LIMITS;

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

export interface EdgeStreamRefusal {
    ok: false;
    code: string;
    inFlight: number;
    retryAfter: number;
}

export interface EdgeRateRefusal {
    ok: false;
    code: string;
    retryAfterSeconds: number;
}

export interface EdgeStats {
    inFlight: number;
    queued: number;
    accepted: number;
    refused: number;
    completed: number;
    limits: EdgeLimits;
    streamsInFlight: number;
    streamsAccepted: number;
    streamsRefused: number;
    streamsCompleted: number;
    streamLimits: EdgeStreamLimits;
    rateChecked: number;
    rateRefused: number;
    rateBuckets: number;
    rateLimits: EdgeRateLimits;
}

export declare function acquire(limits?: EdgeLimits): EdgeSlot | Promise<EdgeSlot> | EdgeRefusal;
export declare function acquireStream(limits?: EdgeStreamLimits): EdgeSlot | EdgeStreamRefusal;
export declare function checkRequestBudget(
    env: Record<string, unknown> | undefined,
    ip: string,
    nowMs?: number,
): EdgeRateRefusal | null;
export declare function setRateClock(fn: (() => number) | null): void;
export declare function stats(): EdgeStats;
export declare function reset(): void;
export declare function hmacHex(secret: string, message: string): Promise<string>;
