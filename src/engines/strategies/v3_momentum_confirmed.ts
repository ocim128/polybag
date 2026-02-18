/**
 * v3_momentum_confirmed Strategy — Challenger
 *
 * Trades ONLY when multiple momentum signals agree with the fair-value edge:
 *   1. RSI slope direction must match trade side
 *   2. MACD histogram sign must match trade side
 *   3. Order book combined imbalance must lean toward trade side
 *
 * Additional differences vs v1/v2:
 *   - Stricter gamma protection: no entries in last 4 minutes (vs 3 min)
 *   - No lag-arb entries (momentum strategy avoids speed-edge plays)
 *   - Conservative sizing: quarter-Kelly, capped at 1.5% bankroll
 *   - Friction threshold >= v1 (4%)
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
import { computeRsi, slopeLast } from "../../indicators/rsi.js";
import { computeMacd } from "../../indicators/macd.js";
import { clamp } from "../../utils.js";

// ─── Strategy Constants ────────────────────────────────────────────────

const FRICTION_THRESHOLD = 0.04; // 4% — same as v1 (conservative)
const KELLY_MULTIPLIER = 0.25; // quarter-Kelly
const MAX_KELLY_FRACTION = 0.015; // 1.5% max (tighter than v1's 2%)
const GAMMA_ZONE_MINUTES = 4; // stricter: 4 min (vs 3 min in v1/v2)

// RSI / MACD config (same defaults as main loop)
const RSI_PERIOD = 14;
const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;

// Imbalance thresholds for confluence
const IMBALANCE_BULLISH_THRESHOLD = 0.50; // >0.50 = bullish lean
const IMBALANCE_BEARISH_THRESHOLD = 0.50; // <0.50 = bearish lean

export class V3MomentumConfirmedStrategy extends Strategy {
    constructor() {
        super({
            id: "v3_momentum_confirmed",
            name: "V3 Momentum Confirmed (Challenger)",
            description: "Trades only when RSI slope, MACD histogram, and book imbalance all confirm the fair-value edge direction. Stricter gamma (4 min), no lag-arb, quarter-Kelly at 1.5% max."
        });
    }

    evaluate(snapshot: any): StrategyResult {
        const { currentPrice, strikePrice, minutesLeft, candles1m, marketUp, marketDown, orderbook, prevOrderbook, binanceTicks, polyBookState, bankroll = 1000 } = snapshot;

        // --- Step 1: Adaptive volatility ---
        const vol = adaptiveVolatility(candles1m);

        // --- Step 2: Fair-value probability ---
        const fair = fairValueProbability(currentPrice, strikePrice, vol.sigma, minutesLeft);

        // --- Step 3: Friction-adjusted mispricing ---
        const mispricing = frictionAdjustedMispricing(fair.fairUp, marketUp, marketDown, orderbook);
        const tradeable = mispricing.netEdge >= FRICTION_THRESHOLD;

        // --- Step 4: Lag-Arb (compute but never act on it) ---
        const lagArb = detectStaleBook(binanceTicks, polyBookState);

        // --- Step 5: Toxic flow ---
        const upToxic = detectToxicFlow(orderbook?.up, prevOrderbook?.up);
        const downToxic = detectToxicFlow(orderbook?.down, prevOrderbook?.down);
        const isToxic = upToxic.toxic || downToxic.toxic;
        const toxicReason = upToxic.reason || downToxic.reason;

        // --- Step 6: Book imbalance ---
        const bookImbalance = computeBookImbalance(orderbook?.up, orderbook?.down);

        // --- Step 7: Momentum signals from candles ---
        const closes = Array.isArray(candles1m) ? candles1m.map((c: any) => c.close) : [];

        // RSI slope (last 3 points)
        const rsiSeries: number[] = [];
        for (let i = 0; i < closes.length; i++) {
            const sub = closes.slice(0, i + 1);
            const r = computeRsi(sub, RSI_PERIOD);
            if (r !== null)
                rsiSeries.push(r);
        }
        const rsiSlope = slopeLast(rsiSeries, 3);

        // MACD histogram
        const macd = computeMacd(closes, MACD_FAST, MACD_SLOW, MACD_SIGNAL);
        const macdHist = macd?.hist ?? null;

        // --- Step 8: Confluence check ---
        const tradeSide = mispricing.side;
        const ci = bookImbalance.combinedImbalance;

        let rsiConfirms = false;
        let macdConfirms = false;
        let imbalanceConfirms = false;

        if (tradeSide === "UP") {
            rsiConfirms = rsiSlope !== null && rsiSlope > 0;
            macdConfirms = macdHist !== null && macdHist > 0;
            imbalanceConfirms = ci !== null && ci > IMBALANCE_BULLISH_THRESHOLD;
        }
        else if (tradeSide === "DOWN") {
            rsiConfirms = rsiSlope !== null && rsiSlope < 0;
            macdConfirms = macdHist !== null && macdHist < 0;
            imbalanceConfirms = ci !== null && ci < IMBALANCE_BEARISH_THRESHOLD;
        }

        const allConfirm = rsiConfirms && macdConfirms && imbalanceConfirms;

        // --- Step 9: Position sizing (quarter-Kelly, lower cap) ---
        const modelProb = tradeSide === "UP" ? fair.fairUp : fair.fairDown;
        const sidePrice = tradeSide === "UP" ? marketUp : marketDown;

        let sizing: KellyResult = { kellyFraction: 0, betSize: 0, ev: 0 };

        if (Number.isFinite(modelProb) && modelProb > 0 && modelProb < 1 &&
            Number.isFinite(sidePrice) && sidePrice > 0 && sidePrice < 1 &&
            Number.isFinite(bankroll) && bankroll > 0) {
            const b = (1 - sidePrice) / sidePrice;
            const p = modelProb;
            const q = 1 - p;
            const rawKelly = (b * p - q) / b;

            if (rawKelly > 0) {
                const quarterKelly = rawKelly * KELLY_MULTIPLIER;
                const kellyFraction = clamp(quarterKelly, 0, MAX_KELLY_FRACTION);
                const betSize = Math.floor(bankroll * kellyFraction * 100) / 100;
                const ev = p * (1 - sidePrice) - q * sidePrice;
                sizing = { kellyFraction, betSize, ev };
            }
        }

        // --- Step 10: Divergence (same calc as v1/v2) ---
        const DIVERGENCE_FAIR_THRESHOLD = 0.60;
        const DIVERGENCE_FLOW_THRESHOLD_LOW = 0.30;
        const DIVERGENCE_FLOW_THRESHOLD_HIGH = 0.70;

        let isDivergent = false;
        let divergenceMathSays: "UP" | "DOWN" | null = null;
        let divergenceFlowSays: "UP" | "DOWN" | null = null;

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

        // --- Step 11: Gamma zone (STRICTER: 4 minutes) ---
        const highGammaRisk = minutesLeft <= GAMMA_ZONE_MINUTES && minutesLeft > 0.5;
        let adjustedFriction = mispricing.friction;
        let adjustedNetEdge = mispricing.netEdge;
        let adjustedTradeable = tradeable;

        if (highGammaRisk) {
            adjustedFriction = mispricing.friction * 2;
            adjustedNetEdge = mispricing.rawEdge - adjustedFriction;
            adjustedTradeable = adjustedNetEdge >= FRICTION_THRESHOLD;
        }

        // --- Step 12: Strike zone (same as v1) ---
        const STRIKE_ZONE_PCT = 0.0001;
        const STRIKE_ZONE_MINUTES = 5;
        const distToStrike = currentPrice > 0 && strikePrice > 0
            ? Math.abs(currentPrice - strikePrice) / strikePrice : Infinity;
        const inStrikeZone = distToStrike < STRIKE_ZONE_PCT && minutesLeft <= STRIKE_ZONE_MINUTES;

        // --- Step 13: Final verdict ---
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
        else if (highGammaRisk) {
            // v3: strict — NO entries in gamma zone at all
            action = "NO_TRADE";
            reason = `gamma_zone_blocked_${GAMMA_ZONE_MINUTES}min`;
        }
        else if (inStrikeZone) {
            action = "NO_TRADE";
            reason = "strike_zone_coinflip";
        }
        else if (!adjustedTradeable) {
            action = "NO_TRADE";
            reason = `net_edge_${(mispricing.netEdge * 100).toFixed(1)}pct_below_${(FRICTION_THRESHOLD * 100).toFixed(0)}pct_threshold`;
        }
        else if (!allConfirm) {
            // v3 unique: require all momentum indicators to confirm
            action = "NO_TRADE";
            reason = `momentum_not_confirmed:rsi=${rsiConfirms}|macd=${macdConfirms}|imb=${imbalanceConfirms}`;
        }
        else if (sizing.betSize <= 0) {
            action = "NO_TRADE";
            reason = "kelly_says_no_edge";
        }
        else {
            action = "ENTER";
            reason = `momentum_confirmed_edge_${(mispricing.netEdge * 100).toFixed(1)}pct`;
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
