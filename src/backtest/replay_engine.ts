/**
 * Replay Engine
 *
 * Minute-by-minute replay of a single Polymarket BTC 15m market through
 * multiple strategies with strict no-lookahead guarantees.
 */

import { createProbabilityProxy } from "../data/market_probability_proxy.js";
import { MetaController, StrategyCandidate, MetaDecision } from "../engines/meta_controller.js";
import { Strategy, StrategyResult } from "../engines/strategy_interface.js";
import { StrategyContext } from "../engines/strategy_runner.js";
import { BacktestMarket } from "../data/historical_loader.js";
import { RegimeBreakdown, StrategyTrade } from "../engines/strategy_report.js";

const WARMUP_CANDLES = 60;

export interface ReplayOptions {
    market: BacktestMarket;
    candles1m: any[];
    strategies: Strategy[];
    bankrolls: Record<string, number>;
    seed?: number;
    maxBetPct?: number | null;
    proxyConfig?: { mode?: string; historicalPrices?: any };
    metaEnable?: boolean;
    metaController?: MetaController | null;
    marketIndex?: number;
}

export interface ReplayResult {
    results: Map<string, StrategyState>;
    marketSummary: MarketSummary;
}

export interface StrategyState {
    strategyId: string;
    bankroll: number;
    initialBankroll: number;
    peakBankroll: number;
    openTrades: OpenTrade[];
    settledTrades: SettledTrade[];
    stats: {
        totalTrades: number;
        wins: number;
        losses: number;
        totalPnl: number;
        totalFriction: number;
        regimeBreakdown: Record<string, RegimeBreakdown>;
        timeLeftBreakdown: Record<string, RegimeBreakdown>;
    };
}

export interface OpenTrade {
    marketSlug: string;
    side: "UP" | "DOWN";
    entryPrice: number;
    betSize: number;
    entryMinute: number;
    entryTimeMs: number;
    minutesLeft: number;
    regime: string;
    phase: string;
    action: string;
    rawEdge: number;
    netEdge: number;
    executedFrictionPct: number;
    executedFrictionUsd: number;
    frictionDetail: string;
    probabilitySource: string;
    [key: string]: any;
}

export interface SettledTrade extends OpenTrade {
    outcome: "WIN" | "LOSS";
    resolvedOutcome: string;
    grossPnl: number;
    netPnl: number;
    frictionPaid: number;
    bankrollAfter: number;
}

export interface MarketSummary {
    slug: string;
    startTimeMs: number;
    endTimeMs: number;
    strikePrice: number | null;
    resolvedOutcome: "UP" | "DOWN" | null;
    totalCandles: number;
    totalTicks: number;
    dataQuality: "exact" | "approx" | "hybrid";
    probabilitySource: "historical" | "proxy" | "mixed";
    orderbookSource: "historical" | "proxy" | "mixed";
    probabilityProxyTickFraction: number;
    orderbookProxyTickFraction: number;
    historicalProbabilityTickCount: number;
    proxyProbabilityTickCount: number;
    historicalOrderbookTickCount: number;
    proxyOrderbookTickCount: number;
    dataQualityNotes: string[];
}

function computeExecutedFriction(side: "UP" | "DOWN", orderbook: any): { frictionPct: number; frictionDetail: string } {
    const book = side === "UP" ? orderbook.up : orderbook.down;
    if (!book || !book.bestBid || !book.bestAsk) {
        return { frictionPct: 0.02, frictionDetail: "fallback_no_book" };
    }

    const mid = (book.bestBid + book.bestAsk) / 2;
    if (mid <= 0) {
        return { frictionPct: 0.02, frictionDetail: "fallback_zero_mid" };
    }

    const halfSpread = book.spread / 2;
    const spreadFriction = halfSpread / mid;
    const liquidity = Math.min(book.bidLiquidity || 100, book.askLiquidity || 100);
    const impactAdj = liquidity < 100 ? 0.005 : 0; // Very basic impact model

    const frictionPct = Math.max(0.005, Math.min(0.10, spreadFriction + impactAdj));

    return {
        frictionPct: round4(frictionPct),
        frictionDetail: `spread_${round4(spreadFriction)}_impact_${round4(impactAdj)}`
    };
}

export function replayMarket({ market, candles1m, strategies, bankrolls, seed = 42, maxBetPct = null, proxyConfig = {}, metaEnable = false, metaController = null, marketIndex = 0 }: ReplayOptions): ReplayResult {
    const { startTimeMs, endTimeMs, strikePrice, outcome, slug } = market;

    if (!candles1m || candles1m.length === 0) {
        throw new Error(`[REPLAY] No candles for market ${slug}`);
    }
    if (!strikePrice || !outcome) {
        throw new Error(`[REPLAY] Missing strikePrice or outcome for market ${slug}`);
    }

    const states = new Map<string, StrategyState>();
    for (const strat of strategies) {
        const initial = bankrolls[strat.id] ?? 1000;
        states.set(strat.id, createStrategyState(strat.id, initial));
    }

    const proxy = createProbabilityProxy({
        seed,
        mode: (proxyConfig.mode as "historical_market" | "approx_proxy") || "approx_proxy",
        historicalPrices: proxyConfig.historicalPrices || null
    });

    const sortedCandles = [...candles1m].sort((a, b) => a.openTime - b.openTime);
    const warmupStart = startTimeMs - WARMUP_CANDLES * 60_000;
    const totalMinutes = Math.round((endTimeMs - startTimeMs) / 60_000); // 1-minute steps
    const dataQualityNotes: string[] = [];

    let totalTickCount = 0;
    let probHistTicks = 0;
    let probProxyTicks = 0;
    let bookHistTicks = 0;
    let bookProxyTicks = 0;

    const _metaController = metaController || new MetaController({ enabled: metaEnable });

    for (let minuteIdx = 0; minuteIdx <= totalMinutes; minuteIdx++) {
        const tickTimeMs = startTimeMs + minuteIdx * 60_000;
        const minutesLeft = Math.max(0, (endTimeMs - tickTimeMs) / 60_000);

        // Strict No-Lookahead Window
        const visibleCandles = sortedCandles.filter((c) => c.closeTime <= tickTimeMs && c.openTime >= warmupStart);
        if (visibleCandles.length < 5) continue;

        const currentPrice = visibleCandles[visibleCandles.length - 1].close;
        if (!currentPrice || !Number.isFinite(currentPrice)) continue;

        totalTickCount++;

        // Get Proxy/Historical Snapshot
        const proxySnap = proxy.getSnapshot({
            currentPrice,
            strikePrice,
            minutesLeft,
            candles1m: visibleCandles,
            tickTimeMs
        });

        // Track precise data sources line-by-line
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

        // Prepare context for strategies
        const recentCandles = visibleCandles.slice(-30); // small buffer for lag checks
        const binanceTicks = recentCandles.map((c) => ({
            price: c.close,
            ts: c.closeTime
        }));

        const snapshot: StrategyContext = {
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
            marketSlug: slug,
            bankroll: 0 // Will be set per strategy
        };

        // 1. Gather all candidates
        const candidates: StrategyCandidate[] = [];
        const scoreResultsMap = new Map<string, StrategyResult>();

        for (const strat of strategies) {
            const state = states.get(strat.id);
            if (!state) continue;

            const hasOpen = state.openTrades.some((t) => t.marketSlug === slug);
            if (hasOpen) continue; // Simplification: 1 trade per market per strategy

            snapshot.bankroll = state.bankroll;

            try {
                // IMPORTANT: deep copy snapshot to prevent data leak between strats if they mutate it?
                // For perf, we trust strategies not to mutate READ-ONLY context inputs.
                const stratSnapshot = { ...snapshot, bankroll: state.bankroll };

                const result = strat.evaluate(stratSnapshot);
                scoreResultsMap.set(strat.id, result);

                const candidateResult = {
                    action: result.action,
                    reason: result.reason,
                    mispricing: { netEdge: result.mispricing.netEdge },
                    sizing: { betSize: result.sizing.betSize },
                    side: result.side
                };

                candidates.push({
                    strategyId: strat.id,
                    result: candidateResult as any, // Cast to match MetaCandidate structure
                    bankroll: state.bankroll,
                    bankrollHistory: [state.peakBankroll, state.bankroll]
                });
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                dataQualityNotes.push(`[${strat.id}] Error at minute ${minuteIdx}: ${message}`);
            }
        }

        // 2. Meta-Controller Decision
        const metaDecisions = _metaController.processCandidates(candidates, {
            marketSlug: slug,
            minutesLeft,
            heartbeatLatencyMs: 0, // No latency in backtest
            marketIndex
        });

        // 3. Execution
        for (const cand of candidates) {
            const decision = metaDecisions.get(cand.strategyId);
            if (!decision) continue;

            // If blocked/paused, skip
            if (decision.action === "META_BLOCK" || decision.action === "NO_TRADE" || decision.action === "PAUSE") {
                continue;
            }

            const result = scoreResultsMap.get(cand.strategyId);
            if (!result) continue;

            // If approved, execute (virtual)
            const typedResult = result;
            const action = result.action;

            if (action === "ENTER" || action === "LAG_ARB_ENTRY") {
                const strat = strategies.find(s => s.id === cand.strategyId);
                if (!strat) continue;

                const state = states.get(strat.id);
                if (!state) continue;

                const side = result.side;
                const sizing = result.sizing;
                let betSize = sizing?.betSize || 0;

                // Basic clamping
                betSize = Math.min(betSize, state.bankroll);

                // Max Bet Pct override
                if (maxBetPct != null && Number.isFinite(maxBetPct) && maxBetPct > 0) {
                    betSize = Math.min(betSize, state.bankroll * (maxBetPct / 100));
                }

                if (betSize <= 0) continue;

                const entryPrice = side === "UP" ? proxySnap.marketUp : proxySnap.marketDown;
                const volatility = result.volatility;
                const regime = volatility.regime || "STABLE";
                const phase = minutesLeft > 10 ? "EARLY" : minutesLeft > 5 ? "MID" : "LATE";

                // Friction simulation
                if (!side) continue;
                const { frictionPct, frictionDetail: detail } = computeExecutedFriction(side, proxySnap.orderbook);
                const frictionDetail = detail;
                const executedFrictionUsd = round4(frictionPct * betSize);

                const mispricing = result.mispricing;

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
                    action,
                    rawEdge: mispricing?.rawEdge || 0,
                    netEdge: mispricing?.netEdge || 0,
                    executedFrictionPct: frictionPct,
                    executedFrictionUsd,
                    frictionDetail,
                    probabilitySource: proxySnap._meta.probabilitySource
                });

                state.bankroll -= betSize;
                state.stats.totalTrades++;
            }
        }
    }

    // Settlement at end of market
    for (const strat of strategies) {
        const state = states.get(strat.id);
        if (!state) continue;

        for (const trade of state.openTrades) {
            const won = trade.side === outcome;
            const shares = trade.entryPrice > 0 ? trade.betSize / trade.entryPrice : 0;
            const frictionLoss = trade.executedFrictionUsd;

            let grossPnl;
            if (won) {
                grossPnl = shares * (1 - trade.entryPrice);
            } else {
                grossPnl = 0; // Lost bet size
            }

            // Update bankroll
            if (won) {
                state.bankroll += trade.betSize + grossPnl - frictionLoss;
            } else {
                state.bankroll -= frictionLoss; // Bet size already deducted at entry
            }

            const netPnl = won ? grossPnl - frictionLoss : -trade.betSize - frictionLoss;

            state.stats.totalPnl += netPnl;
            state.stats.totalFriction += frictionLoss;

            if (won) {
                state.stats.wins++;
            } else {
                state.stats.losses++;
            }

            // Breakdown stats
            const rb = state.stats.regimeBreakdown[trade.regime] || state.stats.regimeBreakdown.STABLE;
            rb.trades++;
            rb.pnl += netPnl;
            if (won) rb.wins++; else rb.losses++;

            const tb = state.stats.timeLeftBreakdown[trade.phase] || state.stats.timeLeftBreakdown.LATE;
            tb.trades++;
            tb.pnl += netPnl;
            if (won) tb.wins++; else tb.losses++;

            state.peakBankroll = Math.max(state.peakBankroll, state.bankroll);

            state.settledTrades.push({
                ...trade,
                outcome: won ? "WIN" : "LOSS",
                resolvedOutcome: outcome,
                grossPnl: round2(grossPnl),
                netPnl: round2(netPnl),
                frictionPaid: round2(frictionLoss),
                bankrollAfter: round2(state.bankroll)
            });
        }
        state.openTrades = [];
    }

    // Generate Market Summary
    const total = Math.max(1, totalTickCount);
    const probProxyFrac = round4(probProxyTicks / total);
    const bookProxyFrac = round4(bookProxyTicks / total);

    const quality = (probProxyFrac === 0 && bookProxyFrac === 0) ? "exact"
        : (probProxyFrac === 1 && bookProxyFrac === 1) ? "approx"
            : "hybrid";

    const getSourceLabel = (hist: number, proxy: number) => {
        if (hist > 0 && proxy === 0) return "historical";
        if (hist === 0 && proxy > 0) return "proxy";
        return "mixed";
    };

    const marketSummary: MarketSummary = {
        slug,
        startTimeMs,
        endTimeMs,
        strikePrice,
        resolvedOutcome: outcome as "UP" | "DOWN", // Cast safe here as we checked mismatch earlier
        totalCandles: candles1m.length,
        totalTicks: totalTickCount,
        dataQuality: quality,
        probabilitySource: getSourceLabel(probHistTicks, probProxyTicks) as any,
        orderbookSource: getSourceLabel(bookHistTicks, bookProxyTicks) as any,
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

function createStrategyState(strategyId: string, bankroll: number): StrategyState {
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
            regimeBreakdown: {
                SPIKE: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                STABLE: { trades: 0, pnl: 0, wins: 0, losses: 0 }
            },
            timeLeftBreakdown: {
                EARLY: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                MID: { trades: 0, pnl: 0, wins: 0, losses: 0 },
                LATE: { trades: 0, pnl: 0, wins: 0, losses: 0 }
            }
        }
    };
}

function round2(x: number) {
    return Math.round(x * 100) / 100;
}

function round4(x: number) {
    return Math.round(x * 10000) / 10000;
}
