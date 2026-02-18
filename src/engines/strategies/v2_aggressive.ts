/**
 * v2_aggressive Strategy — Challenger Example
 *
 * A more aggressive variant that:
 *   1. Uses a LOWER friction threshold (2% vs 4%)
 *   2. Uses HALF Kelly (50%) instead of Quarter Kelly (25%)
 *   3. Keeps everything else identical to v1_baseline
 *
 * Purpose: test whether a more aggressive entry/sizing approach captures
 * more edge in practice (at the cost of higher drawdown risk).
 */

import { Strategy, StrategyResult } from "../strategy_interface.js";
import {
    adaptiveVolatility,
    fairValueProbability,
    frictionAdjustedMispricing,
    detectStaleBook,
    detectToxicFlow,
    computeBookImbalance,
    ScorerInputs,
    KellyResult
} from "../stat_scorer.js";
import { clamp } from "../../utils.js";

// ─── Overrides vs v1_baseline ──────────────────────────────────────────
const FRICTION_THRESHOLD = 0.02; // 2% vs 4% in v1
const KELLY_MULTIPLIER = 0.5; // half-Kelly vs quarter-Kelly in v1
const MAX_KELLY_FRACTION = 0.04; // 4% max vs 2% in v1

export class V2AggressiveStrategy extends Strategy {
    constructor() {
        super({
            id: "v2_aggressive",
            name: "V2 Aggressive (Challenger)",
            description: "Lower friction threshold (2%), half-Kelly sizing, wider max exposure. Tests whether capturing more marginal edges is net-positive."
        });
    }

    evaluate(snapshot: any): StrategyResult {
        const { currentPrice, strikePrice, minutesLeft, candles1m, marketUp, marketDown, orderbook, prevOrderbook, binanceTicks, polyBookState, bankroll = 1000 } = snapshot;

        // --- Step 1: Adaptive volatility (same as v1) ---
        const vol = adaptiveVolatility(candles1m);
        // --- Step 2: Fair-value probability (same as v1) ---
        const fair = fairValueProbability(currentPrice, strikePrice, vol.sigma, minutesLeft);
        // --- Step 3: Friction (same engine, different threshold) ---
        const mispricing = frictionAdjustedMispricing(fair.fairUp, marketUp, marketDown, orderbook);

        // Override tradeable check with our lower threshold
        const tradeable = mispricing.netEdge >= FRICTION_THRESHOLD;

        // --- Step 4: Lag-Arb (same as v1) ---
        const lagArb = detectStaleBook(binanceTicks, polyBookState);

        // --- Step 5: Toxic flow (same as v1) ---
        const upToxic = detectToxicFlow(orderbook?.up, prevOrderbook?.up);
        const downToxic = detectToxicFlow(orderbook?.down, prevOrderbook?.down);
        const isToxic = upToxic.toxic || downToxic.toxic;
        const toxicReason = upToxic.reason || downToxic.reason;

        // --- Step 6: Position sizing (more aggressive Kelly) ---
        const tradeSide = mispricing.side;
        const modelProb = tradeSide === "UP" ? fair.fairUp : fair.fairDown;
        const sidePrice = (tradeSide === "UP" ? marketUp : marketDown) || 0;

        // Custom Kelly with half-Kelly and higher max
        let sizing: KellyResult = { kellyFraction: 0, betSize: 0, ev: 0 };

        if (Number.isFinite(modelProb) && modelProb > 0 && modelProb < 1 &&
            Number.isFinite(sidePrice) && sidePrice > 0 && sidePrice < 1 &&
            Number.isFinite(bankroll) && bankroll > 0) {
            const b = (1 - sidePrice) / sidePrice;
            const p = modelProb;
            const q = 1 - p;
            const rawKelly = (b * p - q) / b;

            if (rawKelly > 0) {
                const halfKelly = rawKelly * KELLY_MULTIPLIER;
                const kellyFraction = clamp(halfKelly, 0, MAX_KELLY_FRACTION);
                const betSize = Math.floor(bankroll * kellyFraction * 100) / 100;
                const ev = p * (1 - sidePrice) - q * sidePrice;
                sizing = { kellyFraction, betSize, ev };
            }
        }

        // --- Book imbalance (same as v1) ---
        const bookImbalance = computeBookImbalance(orderbook?.up, orderbook?.down);

        // --- Divergence (same as v1) ---
        const DIVERGENCE_FAIR_THRESHOLD = 0.60;
        const DIVERGENCE_FLOW_THRESHOLD_LOW = 0.30;
        const DIVERGENCE_FLOW_THRESHOLD_HIGH = 0.70;

        let isDivergent = false;
        let divergenceMathSays: "UP" | "DOWN" | null = null;
        let divergenceFlowSays: "UP" | "DOWN" | null = null;

        const ci = bookImbalance.combinedImbalance;
        if (fair.fairUp > DIVERGENCE_FAIR_THRESHOLD && ci !== null && ci < DIVERGENCE_FLOW_THRESHOLD_LOW) {
            isDivergent = true;
            divergenceMathSays = "UP";
            divergenceFlowSays = "DOWN";
        }
        else if (fair.fairUp < (1 - DIVERGENCE_FAIR_THRESHOLD) && ci !== null && ci > DIVERGENCE_FLOW_THRESHOLD_HIGH) {
            isDivergent = true;
            divergenceMathSays = "DOWN";
            divergenceFlowSays = "UP";
        }

        // --- Gamma zone (same as v1) ---
        const GAMMA_ZONE_MINUTES = 3;
        const highGammaRisk = minutesLeft <= GAMMA_ZONE_MINUTES && minutesLeft > 0.5;
        let adjustedFriction = mispricing.friction;
        let adjustedNetEdge = mispricing.netEdge;
        let adjustedTradeable = tradeable;

        if (highGammaRisk) {
            adjustedFriction = mispricing.friction * 2;
            adjustedNetEdge = mispricing.rawEdge - adjustedFriction;
            adjustedTradeable = adjustedNetEdge >= FRICTION_THRESHOLD;
        }

        // --- Strike zone (same as v1) ---
        const STRIKE_ZONE_PCT = 0.0001;
        const STRIKE_ZONE_MINUTES = 5;
        const distToStrike = currentPrice > 0 && strikePrice > 0
            ? Math.abs(currentPrice - strikePrice) / strikePrice : Infinity;
        const inStrikeZone = distToStrike < STRIKE_ZONE_PCT && minutesLeft <= STRIKE_ZONE_MINUTES;

        // --- Final verdict ---
        let action: "ENTER" | "NO_TRADE" | "PAUSE" | "LAG_ARB_ENTRY" = "NO_TRADE";
        let reason = "";

        if (isToxic) {
            action = "PAUSE";
            reason = `toxic_flow:${toxicReason}`;
        }
        else if (minutesLeft < 0.5) {
            action = "NO_TRADE";
            reason = "too_close_to_settlement";
        }
        else if (inStrikeZone) {
            action = "NO_TRADE";
            reason = "strike_zone_coinflip";
        }
        else if (!adjustedTradeable && !lagArb.isStale) {
            action = "NO_TRADE";
            reason = `net_edge_${(mispricing.netEdge * 100).toFixed(1)}pct_below_${(FRICTION_THRESHOLD * 100).toFixed(0)}pct_threshold`;
        }
        else if (lagArb.isStale) {
            action = "LAG_ARB_ENTRY";
            reason = `stale_book:binance_${(lagArb.binanceMovePct * 100).toFixed(2)}pct`;
        }
        else if (sizing.betSize <= 0) {
            action = "NO_TRADE";
            reason = "kelly_says_no_edge";
        }
        else {
            action = "ENTER";
            reason = `net_edge_${(mispricing.netEdge * 100).toFixed(1)}pct`;
        }

        return {
            action,
            side: tradeSide,
            reason,
            volatility: vol,
            fairValue: fair,
            mispricing,
            lagArb,
            strikeZone: { inStrikeZone, distToStrikePct: distToStrike },
            bookImbalance,
            divergence: { isDivergent, mathSays: divergenceMathSays, flowSays: divergenceFlowSays },
            gammaZone: { highGammaRisk, adjustedFriction, adjustedNetEdge, adjustedTradeable },
            toxic: { isToxic, upToxic, downToxic },
            sizing,
            inputs: {
                currentPrice, strikePrice, minutesLeft,
                marketUp, marketDown,
                volRegime: vol.regime,
                sigma: vol.sigma
            }
        };
    }
}
