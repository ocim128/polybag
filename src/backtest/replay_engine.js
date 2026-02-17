/**
 * Replay Engine
 *
 * Minute-by-minute replay of a single Polymarket BTC 15m market through
 * multiple strategies with strict no-lookahead guarantees.
 *
 * At each tick T:
 *   - Only candle data with closeTime <= T is visible
 *   - Market probability comes from proxy (not fair value model)
 *   - Settlement uses resolved market outcome, not price leaked during replay
 *
 * Each strategy maintains fully independent state:
 *   bankroll, openTrades, settledTrades, peakBankroll, stats
 *
 * Fixes vs v1:
 *   - Executed friction is derived from the ENTERED SIDE's orderbook
 *     spread/liquidity at entry tick, NOT from result.mispricing.friction
 *   - No hard bankroll cap unless configured via maxBetPct
 *   - Probability proxy is created externally (supports historical mode)
 *   - Data quality metadata tracks probability source per tick
 */

import { createProbabilityProxy } from "../data/market_probability_proxy.js";
import { MetaController } from "../engines/meta_controller.js";

// ─── Constants ─────────────────────────────────────────────────────────

const WARMUP_CANDLES = 60; // 60 minutes of warmup before market start

// ─── Per-Strategy State ────────────────────────────────────────────────

function createStrategyState(strategyId, bankroll) {
    return {
        strategyId,
        bankroll,
        initialBankroll: bankroll,
        peakBankroll: bankroll,
        openTrades: [],
        settledTrades: [],
        stats: {
            totalTrades: 0,
            wins: 0,
            losses: 0,
            totalPnl: 0,
            totalFriction: 0,
            regimeBreakdown: { SPIKE: { trades: 0, pnl: 0 }, STABLE: { trades: 0, pnl: 0 } },
            timeLeftBreakdown: { EARLY: { trades: 0, pnl: 0 }, MID: { trades: 0, pnl: 0 }, LATE: { trades: 0, pnl: 0 } }
        }
    };
}

// ─── Executed Friction ─────────────────────────────────────────────────

/**
 * Compute execution friction for the actual entered side from the orderbook.
 *
 * Friction = half-spread / mid-price (as a percentage of the bet).
 * This is side-specific: the UP side and DOWN side have different spreads.
 *
 * @param {string} side – "UP" or "DOWN"
 * @param {object} orderbook – { up: { bestBid, bestAsk, spread, ... }, down: ... }
 * @returns {{ frictionPct: number, frictionDetail: string }}
 */
function computeExecutedFriction(side, orderbook) {
    const book = side === "UP" ? orderbook.up : orderbook.down;
    if (!book || !book.bestBid || !book.bestAsk) {
        return { frictionPct: 0.02, frictionDetail: "fallback_no_book" };
    }

    const mid = (book.bestBid + book.bestAsk) / 2;
    if (mid <= 0) {
        return { frictionPct: 0.02, frictionDetail: "fallback_zero_mid" };
    }

    // Half-spread as fraction of mid-price
    const halfSpread = book.spread / 2;
    const spreadFriction = halfSpread / mid;

    // Additional impact estimate based on liquidity thinness
    const liquidity = Math.min(book.bidLiquidity || 100, book.askLiquidity || 100);
    const impactAdj = liquidity < 100 ? 0.005 : 0; // thin book penalty

    const frictionPct = Math.max(0.005, Math.min(0.10, spreadFriction + impactAdj));

    return {
        frictionPct: round4(frictionPct),
        frictionDetail: `spread_${round4(spreadFriction)}_impact_${round4(impactAdj)}`
    };
}

// ─── Replay a Single Market ────────────────────────────────────────────

/**
 * Replay a single market through all given strategies.
 *
 * @param {object} opts
 * @param {object}   opts.market       – parsed market from historical_loader
 * @param {Array}    opts.candles1m    – ALL 1m candles (warmup + market window)
 * @param {Array}    opts.strategies   – Strategy instances
 * @param {object}   opts.bankrolls    – { strategyId: number } initial bankrolls
 * @param {number}   [opts.seed]       – RNG seed for probability proxy
 * @param {number|null} [opts.maxBetPct] – optional max bet as % of bankroll (null = disabled)
 * @param {object}   [opts.proxyConfig] – { mode, historicalPrices } passed to createProbabilityProxy
 * @param {boolean}  [opts.metaEnable]  – enabled flag (used if metaController not provided)
 * @param {object}   [opts.metaController] – optional external MetaController instance (preserves state)
 * @param {number}   [opts.marketIndex] – optional index of market in sequence (for cooldowns)
 * @returns {{ results: Map<string, object>, marketSummary: object }}
 */
export function replayMarket({ market, candles1m, strategies, bankrolls, seed = 42, maxBetPct = null, proxyConfig = {}, metaEnable = false, metaController = null, marketIndex = 0 }) {
    const { startTimeMs, endTimeMs, strikePrice, outcome, slug } = market;

    if (!candles1m || candles1m.length === 0) {
        throw new Error(`[REPLAY] No candles for market ${slug}`);
    }
    if (!strikePrice || !outcome) {
        throw new Error(`[REPLAY] Missing strikePrice or outcome for market ${slug}`);
    }

    // Initialize per-strategy state
    const states = new Map();
    for (const strat of strategies) {
        const initial = bankrolls[strat.id] ?? 1000;
        states.set(strat.id, createStrategyState(strat.id, initial));
    }

    // Create probability proxy with seed + config
    const proxy = createProbabilityProxy({
        seed,
        mode: proxyConfig.mode || "approx_proxy",
        historicalPrices: proxyConfig.historicalPrices || null
    });

    // Sort candles by openTime
    const sortedCandles = [...candles1m].sort((a, b) => a.openTime - b.openTime);

    // Find the warmup window: candles before market start
    const warmupStart = startTimeMs - WARMUP_CANDLES * 60_000;

    // Determine replay ticks: one per minute from market start to end
    const totalMinutes = Math.round((endTimeMs - startTimeMs) / 60_000);
    const dataQualityNotes = [];
    let totalTickCount = 0;

    // Quality counters
    let probHistTicks = 0;
    let probProxyTicks = 0;
    let bookHistTicks = 0;
    let bookProxyTicks = 0;

    // Initialize MetaController if enabled
    // Prioritize passed instance, else create new if enabled
    const _metaController = metaController || new MetaController({ enabled: metaEnable });

    for (let minuteIdx = 0; minuteIdx <= totalMinutes; minuteIdx++) {
        const tickTimeMs = startTimeMs + minuteIdx * 60_000;
        const minutesLeft = Math.max(0, (endTimeMs - tickTimeMs) / 60_000);

        // ─── NO-LOOKAHEAD: Only candles with closeTime <= tickTimeMs ───
        const visibleCandles = sortedCandles.filter(
            (c) => c.closeTime <= tickTimeMs && c.openTime >= warmupStart
        );

        if (visibleCandles.length < 5) continue; // Not enough data yet

        // Current price = close of the most recent visible candle
        const currentPrice = visibleCandles[visibleCandles.length - 1].close;
        if (!currentPrice || !Number.isFinite(currentPrice)) continue;

        totalTickCount++;

        // Build probability proxy snapshot
        const proxySnap = proxy.getSnapshot({
            currentPrice,
            strikePrice,
            minutesLeft,
            candles1m: visibleCandles,
            tickTimeMs
        });

        // Track data quality per tick
        if (proxySnap._meta.probabilitySource === "historical") {
            probHistTicks++;
        } else {
            probProxyTicks++;
        }

        if (proxySnap._meta.orderbookSource === "historical") {
            bookHistTicks++;
        } else {
            bookProxyTicks++;
        }

        // Synthesize binanceTicks from recent candles (for lag detection)
        const recentCandles = visibleCandles.slice(-30);
        const binanceTicks = recentCandles.map((c) => ({
            price: c.close,
            ts: c.closeTime
        }));

        // Build the full snapshot (same shape as live evaluate())
        const snapshot = {
            currentPrice,
            strikePrice,
            minutesLeft,
            candles1m: visibleCandles,
            marketUp: proxySnap.marketUp,
            marketDown: proxySnap.marketDown,
            orderbook: proxySnap.orderbook,
            prevOrderbook: proxySnap.prevOrderbook,
            binanceTicks,
            polyBookState: proxySnap.polyBookState,
            bankroll: 0 // set per-strategy below
        };

        // ─── Run each strategy ─────────────────────────────────────────

        // 1. Collect candidates
        const candidates = [];

        for (const strat of strategies) {
            const state = states.get(strat.id);

            // Skip if already has open trade in this market
            // (If strategy thinks it's open, it won't signal anyway, but good optimisation)
            const hasOpen = state.openTrades.some((t) => t.marketSlug === slug);
            if (hasOpen) continue;

            // Set per-strategy bankroll
            snapshot.bankroll = state.bankroll;

            try {
                // We must use a copy of snapshot just in case strategy mutates it (unlikely but safe)
                const stratSnapshot = { ...snapshot, bankroll: state.bankroll };
                const result = strat.evaluate(stratSnapshot);

                candidates.push({
                    strategyId: strat.id,
                    result,
                    bankroll: state.bankroll,
                    // If we had history, we'd pass it. For now current bankroll is proxy for history check if needed
                    // (MetaController uses bankrollHistory for drawdown, we'll pass single point if no history)
                    bankrollHistory: [state.peakBankroll, state.bankroll] // Minimal history: peak and current
                });
            } catch (err) {
                dataQualityNotes.push(`[${strat.id}] Error at minute ${minuteIdx}: ${err.message}`);
            }
        }

        // 2. Process via MetaController
        // We need to pass a context. Heartbeat latency is 0 in replay (assumed perfect or simulated).
        // If we wanted to simulate heartbeat lag, we'd need data for it.
        const metaDecisions = _metaController.processCandidates(candidates, {
            marketSlug: slug,
            minutesLeft,
            heartbeatLatencyMs: 0, // Perfect heartbeat in replay
            marketIndex
        });

        // 3. Execute decisions
        for (const cand of candidates) {
            const decision = metaDecisions.get(cand.strategyId);
            if (!decision) continue; // Should effectively always exist if candidate existed

            // If action is META_BLOCK, we skip
            if (decision.action === "META_BLOCK" || decision.action === "NO_TRADE" || decision.action === "PAUSE") {
                // Optionally log blocked trades to `dataQualityNotes` or a separate stat?
                // User requirement: "Output report should include: blocked-trade count by reason"
                // We'll need to track this. 
                // Let's attach a 'blocked' counter to strategy stats or return it separately.
                // For now, let's add it to dataQualityNotes as a debug info? No, that will spam.
                // We should add a `metaStats` to the result object.
                continue;
            }

            // Ensure original is present or use a safe fallback
            const result = decision.original || { action: "NO_TRADE", reason: "meta_decision_missing_original" };
            // Note: If MetaController modifies sizing (e.g. risk cap), we should use `decision.result` if available,
            // but currently `processCandidates` returns {action, reason, original}.
            // If we implement sizing cap by modifying result, we need to return modified result in decision.
            // As per current implementation in MetaController, it effectively blocks or accepts. 
            // So we use original result.

            if (result.action === "ENTER" || result.action === "LAG_ARB_ENTRY") {
                const strat = strategies.find(s => s.id === cand.strategyId);
                const state = states.get(strat.id);

                const side = result.side;
                let betSize = result.sizing?.betSize || 0;

                // ── Bankroll constraint: strategy output bounded by bankroll ──
                betSize = Math.min(betSize, state.bankroll);

                // ── Optional maxBetPct cap (only if configured) ──
                if (maxBetPct != null && Number.isFinite(maxBetPct) && maxBetPct > 0) {
                    betSize = Math.min(betSize, state.bankroll * (maxBetPct / 100));
                }

                // ── Sanity: no negative or zero bets ──
                if (betSize <= 0) continue;

                const entryPrice = side === "UP" ? proxySnap.marketUp : proxySnap.marketDown;
                const regime = result.volatility?.regime || "STABLE";
                const phase = minutesLeft > 10 ? "EARLY" : minutesLeft > 5 ? "MID" : "LATE";

                // ── Compute executed friction from the ENTERED SIDE's orderbook ──
                const { frictionPct, frictionDetail } = computeExecutedFriction(side, proxySnap.orderbook);
                const executedFrictionUsd = round4(frictionPct * betSize);

                state.openTrades.push({
                    marketSlug: slug,
                    side,
                    entryPrice,
                    betSize,
                    entryMinute: minuteIdx,
                    entryTimeMs: tickTimeMs,
                    minutesLeft,
                    regime,
                    phase,
                    action: result.action,
                    rawEdge: result.mispricing?.rawEdge || 0,
                    netEdge: result.mispricing?.netEdge || 0,
                    executedFrictionPct: frictionPct,
                    executedFrictionUsd,
                    frictionDetail,
                    probabilitySource: proxySnap._meta.probabilitySource
                });

                // Deduct bet from bankroll immediately
                state.bankroll -= betSize;
                state.stats.totalTrades++;
            }
        }
    }

    // ─── Settlement: Use resolved outcome, NOT future price ────────────
    for (const strat of strategies) {
        const state = states.get(strat.id);

        for (const trade of state.openTrades) {
            const won = trade.side === outcome;
            const shares = trade.entryPrice > 0 ? trade.betSize / trade.entryPrice : 0;
            // Use EXECUTED friction (side-specific), not strategy-reported friction
            const frictionLoss = trade.executedFrictionUsd;

            let grossPnl, netPnl;
            if (won) {
                grossPnl = shares * (1 - trade.entryPrice); // payout = $1/share - entry
                netPnl = grossPnl - frictionLoss;
                state.stats.wins++;
            } else {
                grossPnl = 0; // lose entire bet (already deducted)
                netPnl = -frictionLoss; // additional friction on top of lost bet
                state.stats.losses++;
            }

            // Return bet + pnl to bankroll
            if (won) {
                state.bankroll += trade.betSize + grossPnl - frictionLoss;
            } else {
                state.bankroll -= frictionLoss; // additional friction
            }

            state.stats.totalPnl += (won ? grossPnl - frictionLoss : -trade.betSize - frictionLoss);
            state.stats.totalFriction += frictionLoss;

            // Regime breakdown (must match totalPnl formula)
            const rb = state.stats.regimeBreakdown[trade.regime] || state.stats.regimeBreakdown.STABLE;
            rb.trades++;
            rb.pnl += (won ? grossPnl - frictionLoss : -trade.betSize - frictionLoss);

            // Time-left breakdown (must match totalPnl formula)
            const tb = state.stats.timeLeftBreakdown[trade.phase] || state.stats.timeLeftBreakdown.LATE;
            tb.trades++;
            tb.pnl += (won ? grossPnl - frictionLoss : -trade.betSize - frictionLoss);

            // Track peak bankroll for drawdown
            state.peakBankroll = Math.max(state.peakBankroll, state.bankroll);

            state.settledTrades.push({
                ...trade,
                outcome: won ? "WIN" : "LOSS",
                resolvedOutcome: outcome,
                grossPnl: round2(grossPnl),
                netPnl: round2(won ? netPnl : -trade.betSize - frictionLoss),
                frictionPaid: round2(frictionLoss),
                bankrollAfter: round2(state.bankroll)
            });
        }

        state.openTrades = [];
    }

    // ─── Data quality summary ──────────────────────────────────────────
    const total = Math.max(1, totalTickCount);
    const probProxyFrac = round4(probProxyTicks / total);
    const bookProxyFrac = round4(bookProxyTicks / total);

    // Classification rules:
    // exact  = 0% proxy prob AND 0% proxy book
    // approx = 100% proxy prob AND 100% proxy book
    // hybrid = anything else
    const quality = (probProxyFrac === 0 && bookProxyFrac === 0) ? "exact"
        : (probProxyFrac === 1 && bookProxyFrac === 1) ? "approx"
            : "hybrid";

    // Source labels
    const getSourceLabel = (hist, proxy) => {
        if (hist > 0 && proxy === 0) return "historical";
        if (hist === 0 && proxy > 0) return "proxy";
        return "mixed";
    };

    const marketSummary = {
        slug,
        startTimeMs,
        endTimeMs,
        strikePrice,
        resolvedOutcome: outcome,
        totalCandles: candles1m.length,
        totalTicks: totalTickCount,

        // Detailed quality metrics
        dataQuality: quality,
        probabilitySource: getSourceLabel(probHistTicks, probProxyTicks), // realized source
        orderbookSource: getSourceLabel(bookHistTicks, bookProxyTicks),   // realized source

        probabilityProxyTickFraction: probProxyFrac,
        orderbookProxyTickFraction: bookProxyFrac,

        historicalProbabilityTickCount: probHistTicks,
        proxyProbabilityTickCount: probProxyTicks,
        historicalOrderbookTickCount: bookHistTicks,
        proxyOrderbookTickCount: bookProxyTicks,

        dataQualityNotes
    };

    return { results: states, marketSummary };
}

function round2(x) {
    return Math.round(x * 100) / 100;
}

function round4(x) {
    return Math.round(x * 10000) / 10000;
}
