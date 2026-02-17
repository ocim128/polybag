/**
 * v1_baseline Strategy — Champion
 *
 * Wraps the existing executionAwareScore() pipeline with ZERO logic changes.
 * This is the baseline champion that all challenger strategies are compared against.
 */

import { Strategy } from "../strategy_interface.js";
import { executionAwareScore } from "../stat_scorer.js";

export class V1BaselineStrategy extends Strategy {
    constructor() {
        super({
            id: "v1_baseline",
            name: "V1 Baseline (Champion)",
            description: "Original executionAwareScore pipeline — log-normal fair value, adaptive vol, friction-adjusted mispricing, Kelly sizing, lag-arb, toxic flow filter."
        });
    }

    /**
     * Evaluate a market snapshot using the original executionAwareScore pipeline.
     * No modifications — exact same inputs/outputs as before.
     *
     * @param {object} snapshot
     * @param {number} snapshot.currentPrice
     * @param {number} snapshot.strikePrice
     * @param {number} snapshot.minutesLeft
     * @param {Array}  snapshot.candles1m
     * @param {number} snapshot.marketUp
     * @param {number} snapshot.marketDown
     * @param {object} snapshot.orderbook
     * @param {object} snapshot.prevOrderbook
     * @param {Array}  snapshot.binanceTicks
     * @param {object} snapshot.polyBookState
     * @param {number} snapshot.bankroll
     * @returns {object} scoreResult
     */
    evaluate(snapshot) {
        return executionAwareScore({
            currentPrice: snapshot.currentPrice,
            strikePrice: snapshot.strikePrice,
            minutesLeft: snapshot.minutesLeft,
            candles1m: snapshot.candles1m,
            marketUp: snapshot.marketUp,
            marketDown: snapshot.marketDown,
            orderbook: snapshot.orderbook,
            prevOrderbook: snapshot.prevOrderbook,
            binanceTicks: snapshot.binanceTicks,
            polyBookState: snapshot.polyBookState,
            bankroll: snapshot.bankroll
        });
    }
}
