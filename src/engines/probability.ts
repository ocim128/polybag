import { clamp } from "../utils.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface ProbabilityInputs {
    price: number | null;
    vwap: number | null;
    vwapSlope: number | null;
    rsi: number | null;
    rsiSlope: number | null;
    macd: {
        macd: number;
        signal: number;
        hist: number;
        histDelta: number | null;
    } | null;
    heikenColor?: "green" | "red" | null;
    heikenCount?: number;
    failedVwapReclaim?: boolean;
}

export interface DirectionScore {
    upScore: number;
    downScore: number;
    rawUp: number;
}

export interface TimeAdjustedProbability {
    timeDecay: number;
    adjustedUp: number;
    adjustedDown: number;
}

// ─── Direction Scoring ───────────────────────────────────────────────

/**
 * Score direction bias based on technical indicators.
 * @param inputs - Technical indicator inputs
 * @returns Direction scores and raw probability
 */
export function scoreDirection(inputs: ProbabilityInputs): DirectionScore {
    const { price, vwap, vwapSlope, rsi, rsiSlope, macd, heikenColor, heikenCount, failedVwapReclaim } = inputs;
    let up = 1;
    let down = 1;

    if (price !== null && vwap !== null) {
        if (price > vwap)
            up += 2;
        if (price < vwap)
            down += 2;
    }

    if (vwapSlope !== null) {
        if (vwapSlope > 0)
            up += 2;
        if (vwapSlope < 0)
            down += 2;
    }

    if (rsi !== null && rsiSlope !== null) {
        if (rsi > 55 && rsiSlope > 0)
            up += 2;
        if (rsi < 45 && rsiSlope < 0)
            down += 2;
    }

    if (macd && macd.hist !== null && macd.histDelta !== null) {
        const expandingGreen = macd.hist > 0 && macd.histDelta > 0;
        const expandingRed = macd.hist < 0 && macd.histDelta < 0;

        if (expandingGreen)
            up += 2;
        if (expandingRed)
            down += 2;

        if (macd.macd > 0)
            up += 1;
        if (macd.macd < 0)
            down += 1;
    }

    if (heikenColor) {
        if (heikenColor === "green" && (heikenCount || 0) >= 2)
            up += 1;
        if (heikenColor === "red" && (heikenCount || 0) >= 2)
            down += 1;
    }

    if (failedVwapReclaim === true)
        down += 3;

    const rawUp = up / (up + down);
    return { upScore: up, downScore: down, rawUp };
}

// ─── Time Awareness ──────────────────────────────────────────────────

/**
 * Apply time decay to raw probability based on remaining window time.
 * @param rawUp - Raw up probability (0-1)
 * @param remainingMinutes - Minutes remaining in window
 * @param windowMinutes - Total window minutes
 * @returns Time-adjusted probabilities
 */
export function applyTimeAwareness(rawUp: number, remainingMinutes: number, windowMinutes: number): TimeAdjustedProbability {
    const timeDecay = clamp(remainingMinutes / windowMinutes, 0, 1);
    const adjustedUp = clamp(0.5 + (rawUp - 0.5) * timeDecay, 0, 1);
    return { timeDecay, adjustedUp, adjustedDown: 1 - adjustedUp };
}
