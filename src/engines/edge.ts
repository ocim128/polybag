import { clamp } from "../utils.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface EdgeParams {
    modelUp: number;
    modelDown: number;
    marketYes: number | null;
    marketNo: number | null;
}

export interface EdgeResult {
    marketUp: number | null;
    marketDown: number | null;
    edgeUp: number | null;
    edgeDown: number | null;
}

export interface DecideParams {
    remainingMinutes: number;
    edgeUp: number | null;
    edgeDown: number | null;
    modelUp?: number | null;
    modelDown?: number | null;
}

export interface TradeDecision {
    action: "ENTER" | "NO_TRADE";
    side: "UP" | "DOWN" | null;
    phase: "EARLY" | "MID" | "LATE";
    strength?: "STRONG" | "GOOD" | "OPTIONAL";
    reason?: string;
    edge?: number;
}

// ─── Edge Calculation ────────────────────────────────────────────────

/**
 * Compute edge between model predictions and market prices.
 * @param params - Model and market inputs
 * @returns Edge calculation results
 */
export function computeEdge({ modelUp, modelDown, marketYes, marketNo }: EdgeParams): EdgeResult {
    if (marketYes === null || marketNo === null) {
        return { marketUp: null, marketDown: null, edgeUp: null, edgeDown: null };
    }

    const sum = marketYes + marketNo;
    const marketUp = sum > 0 ? marketYes / sum : null;
    const marketDown = sum > 0 ? marketNo / sum : null;

    const edgeUp = marketUp === null ? null : modelUp - marketUp;
    const edgeDown = marketDown === null ? null : modelDown - marketDown;

    return {
        marketUp: marketUp === null ? null : clamp(marketUp, 0, 1),
        marketDown: marketDown === null ? null : clamp(marketDown, 0, 1),
        edgeUp,
        edgeDown
    };
}

// ─── Trading Decision ────────────────────────────────────────────────

/**
 * Make trading decision based on edge and timing.
 * @param params - Decision inputs
 * @returns Trading decision
 */
export function decide({ remainingMinutes, edgeUp, edgeDown, modelUp = null, modelDown = null }: DecideParams): TradeDecision {
    const phase = remainingMinutes > 10 ? "EARLY" : remainingMinutes > 5 ? "MID" : "LATE";
    const threshold = phase === "EARLY" ? 0.05 : phase === "MID" ? 0.1 : 0.2;
    const minProb = phase === "EARLY" ? 0.55 : phase === "MID" ? 0.6 : 0.65;

    if (edgeUp === null || edgeDown === null) {
        return { action: "NO_TRADE", side: null, phase, reason: "missing_market_data" };
    }

    const bestSide = edgeUp > edgeDown ? "UP" : "DOWN";
    const bestEdge = bestSide === "UP" ? edgeUp : edgeDown;
    const bestModel = bestSide === "UP" ? modelUp : modelDown;

    if (bestEdge < threshold) {
        return { action: "NO_TRADE", side: null, phase, reason: `edge_below_${threshold}` };
    }

    if (bestModel !== null && bestModel < minProb) {
        return { action: "NO_TRADE", side: null, phase, reason: `prob_below_${minProb}` };
    }

    const strength = bestEdge >= 0.2 ? "STRONG" : bestEdge >= 0.1 ? "GOOD" : "OPTIONAL";
    return { action: "ENTER", side: bestSide, phase, strength, edge: bestEdge };
}
