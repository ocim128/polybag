/**
 * Report Generator
 *
 * Produces output files for a backtest run:
 *   - run_config.json   â€“ CLI args, timestamps, metadata
 *   - report.json       â€“ full metrics per strategy + data quality section
 *   - leaderboard.csv   â€“ strategy comparison table
 *   - trades_<id>.csv   â€“ per-strategy trade log
 */

import fs from "node:fs";
import path from "node:path";
import { computeMaxDrawdown, formatNumber } from "../utils.js";
import { BacktestMarket } from "../data/historical_loader.js";
import { StrategyMetrics, RegimeBreakdown, StrategyTrade } from "../engines/strategy_report.js";

const LOGS_BASE = "./logs/backtest";

export interface DataQualitySummary {
    overallQuality: "exact" | "hybrid" | "approx";
    marketsExact: number;
    marketsHybrid: number;
    marketsApprox: number;
    totalMarkets?: number;
    totalTicks: number;
    historicalProbabilityTickCount: number;
    proxyProbabilityTickCount: number;
    historicalOrderbookTickCount: number;
    proxyOrderbookTickCount: number;
    probabilityProxyTickFraction: number;
    orderbookProxyTickFraction: number;
    warning: string | null;
}

export interface MarketSummary {
    slug: string;
    resolvedOutcome: "UP" | "DOWN" | null;
    strikePrice: number | null;
    dataQuality: "exact" | "hybrid" | "approx";
    probabilitySource: "historical" | "proxy" | "mixed";
    orderbookSource: "historical" | "proxy" | "mixed";

    totalTicks: number;
    historicalProbabilityTickCount: number;
    proxyProbabilityTickCount: number;
    historicalOrderbookTickCount: number;
    proxyOrderbookTickCount: number;

    probabilityProxyTickFraction: number;
    orderbookProxyTickFraction: number;

    dataQualityNotes: string[];

    // Optional timing
    startTimeMs?: number;
    endTimeMs?: number;
}

export interface AggregatedState {
    initialBankroll: number;
    bankroll: number;
    settledTrades: StrategyTrade[]; // Trade objects
    stats: {
        totalPnl: number;
        totalFriction: number;
        regimeBreakdown: Record<string, RegimeBreakdown>;
        timeLeftBreakdown: Record<string, RegimeBreakdown>;
    };
}

/** Generate a unique run ID */
function generateRunId(): string {
    const now = new Date();
    const ts = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const rand = Math.random().toString(36).slice(2, 6);
    return `${ts}_${rand}`;
}

/** Compute data quality summary */
export function computeDataQuality(marketSummaries: MarketSummary[]): DataQualitySummary {
    if (!marketSummaries || marketSummaries.length === 0) {
        return {
            overallQuality: "approx",
            marketsExact: 0,
            marketsHybrid: 0,
            marketsApprox: 0,
            totalTicks: 0,
            historicalProbabilityTickCount: 0,
            proxyProbabilityTickCount: 0,
            historicalOrderbookTickCount: 0,
            proxyOrderbookTickCount: 0,
            probabilityProxyTickFraction: 1,
            orderbookProxyTickFraction: 1,
            warning: "No markets replayed."
        };
    }

    let marketsExact = 0, marketsHybrid = 0, marketsApprox = 0;
    let totalTicks = 0;
    let probHistTicks = 0, probProxyTicks = 0;
    let bookHistTicks = 0, bookProxyTicks = 0;

    for (const ms of marketSummaries) {
        if (ms.dataQuality === "exact") marketsExact++;
        else if (ms.dataQuality === "hybrid") marketsHybrid++;
        else marketsApprox++;

        totalTicks += ms.totalTicks || 0;
        probHistTicks += ms.historicalProbabilityTickCount || 0;
        probProxyTicks += ms.proxyProbabilityTickCount || 0;
        bookHistTicks += ms.historicalOrderbookTickCount || 0;
        bookProxyTicks += ms.proxyOrderbookTickCount || 0;
    }

    const probProxyFrac = totalTicks > 0 ? round4(probProxyTicks / totalTicks) : 1;
    const bookProxyFrac = totalTicks > 0 ? round4(bookProxyTicks / totalTicks) : 1;

    let overallQuality: "exact" | "hybrid" | "approx";
    if (marketsApprox === marketSummaries.length) overallQuality = "approx";
    else if (marketsExact === marketSummaries.length) overallQuality = "exact";
    else overallQuality = "hybrid";

    let warning: string | null = null;
    if (overallQuality === "approx") {
        warning = "âš  ALL market probabilities in this run are approximated using an independent proxy model. " +
            "Results may not reflect real market conditions. Orderbooks are synthetic. " +
            "Treat PnL and win rates as DIRECTIONAL ESTIMATES only.";
    } else if (bookProxyFrac > 0) {
        warning = `âš  Orderbooks are synthetic (${round2(bookProxyFrac * 100)}% proxy). ` +
            "Execution friction is estimated. Results are HYBRID quality.";
    } else if (overallQuality === "hybrid") {
        warning = `âš  Mixed data sources. ${marketsApprox} markets approx, ${marketsHybrid} hybrid.`;
    }

    return {
        overallQuality,
        marketsExact,
        marketsHybrid,
        marketsApprox,
        totalMarkets: marketSummaries.length,
        totalTicks,
        historicalProbabilityTickCount: probHistTicks,
        proxyProbabilityTickCount: probProxyTicks,
        historicalOrderbookTickCount: bookHistTicks,
        proxyOrderbookTickCount: bookProxyTicks,
        probabilityProxyTickFraction: probProxyFrac,
        orderbookProxyTickFraction: bookProxyFrac,
        warning
    };
}

interface MarketRange {
    firstMarketSlug: string | null;
    lastMarketSlug: string | null;
    firstMarketStartMs: number | null;
    firstMarketEndMs: number | null;
    lastMarketStartMs: number | null;
    lastMarketEndMs: number | null;
    firstMarketStartUtc: string | null;
    firstMarketEndUtc: string | null;
    lastMarketStartUtc: string | null;
    lastMarketEndUtc: string | null;
}

/** Compute market range metadata */
function computeMarketRange(marketSummaries: MarketSummary[]): MarketRange {
    if (!marketSummaries || marketSummaries.length === 0) {
        return {
            firstMarketSlug: null,
            lastMarketSlug: null,
            firstMarketStartMs: null,
            firstMarketEndMs: null,
            lastMarketStartMs: null,
            lastMarketEndMs: null,
            firstMarketStartUtc: null,
            firstMarketEndUtc: null,
            lastMarketStartUtc: null,
            lastMarketEndUtc: null
        };
    }

    const first = marketSummaries[0];
    const last = marketSummaries[marketSummaries.length - 1];

    return {
        firstMarketSlug: first.slug,
        lastMarketSlug: last.slug,
        firstMarketStartMs: first.startTimeMs ?? null,
        firstMarketEndMs: first.endTimeMs ?? null,
        lastMarketStartMs: last.startTimeMs ?? null,
        lastMarketEndMs: last.endTimeMs ?? null,
        firstMarketStartUtc: first.startTimeMs ? new Date(first.startTimeMs).toISOString() : null,
        firstMarketEndUtc: first.endTimeMs ? new Date(first.endTimeMs).toISOString() : null,
        lastMarketStartUtc: last.startTimeMs ? new Date(last.startTimeMs).toISOString() : null,
        lastMarketEndUtc: last.endTimeMs ? new Date(last.endTimeMs).toISOString() : null
    };
}

/** Compute all metrics for a strategy's aggregated state */
export function computeMetrics(state: AggregatedState, trades: StrategyTrade[]): any {
    const wins = trades.filter((t: StrategyTrade) => t.outcome === "WIN");
    const losses = trades.filter((t: StrategyTrade) => t.outcome === "LOSS");

    const totalPnl = round2(state.stats.totalPnl ?? 0);
    const roi = state.initialBankroll > 0
        ? round2((state.bankroll - state.initialBankroll) / state.initialBankroll * 100)
        : 0;

    const winRate = trades.length > 0
        ? round2(wins.length / trades.length * 100)
        : 0;

    const tradeCount = trades.length;

    const bankrollSeries = [state.initialBankroll];
    for (const t of trades) {
        bankrollSeries.push(t.bankrollAfter ?? state.bankroll);
    }

    const maxDrawdown = round2(computeMaxDrawdown(bankrollSeries) * 100);

    const pnls = trades.map((t: StrategyTrade) => t.netPnl ?? 0);
    const meanPnl = pnls.length > 0 ? pnls.reduce((s: number, x: number) => s + x, 0) / pnls.length : 0;
    const variance = pnls.length > 1
        ? pnls.reduce((s: number, x: number) => s + (x - meanPnl) ** 2, 0) / (pnls.length - 1)
        : 0;
    const stdPnl = Math.sqrt(variance);
    const sharpeLike = stdPnl > 0 ? round2((meanPnl / stdPnl) * Math.sqrt(96)) : 0;

    // Using any for reduce accumulator to avoid TS issues with mixed types, or strict number
    const grossProfit = wins.reduce((s: number, t: StrategyTrade) => s + Math.max(0, t.netPnl ?? 0), 0);
    const grossLoss = Math.abs(losses.reduce((s: number, t: StrategyTrade) => s + Math.min(0, t.netPnl ?? 0), 0));
    const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? "Inf" : 0; // Using "Inf" string is legacy behavior

    const avgPnlPerTrade = trades.length > 0 ? round2(totalPnl / trades.length) : 0;
    const frictionPaid = round2(state.stats.totalFriction ?? 0);

    return {
        totalPnl,
        roi,
        winRate,
        tradeCount,
        maxDrawdown,
        sharpeLike,
        profitFactor,
        avgPnlPerTrade,
        frictionPaid,
        finalBankroll: round2(state.bankroll),
        regimeBreakdown: state.stats.regimeBreakdown,
        timeLeftBreakdown: state.stats.timeLeftBreakdown
    };
}

export interface ReportConfig {
    config: any;
    aggregatedStates: Map<string, AggregatedState>;
    marketSummaries: MarketSummary[];
}

export interface ReportResult {
    runId: string;
    outputDir: string;
    files: string[];
}

/** Generate all output files for a backtest run */
export function generateReport({ config, aggregatedStates, marketSummaries }: ReportConfig): ReportResult {
    const runId = generateRunId();
    const outputDir = path.join(LOGS_BASE, runId);
    fs.mkdirSync(outputDir, { recursive: true });

    const files: string[] = [];
    const marketRange = computeMarketRange(marketSummaries);

    // 1. run_config.json
    const configPath = path.join(outputDir, "run_config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        runId,
        generatedAt: new Date().toISOString(),
        ...config,
        marketRange
    }, null, 2), "utf8");
    files.push(configPath);

    // 2. Per-strategy metrics
    const strategyMetrics: Record<string, any> = {};
    const leaderboardRows: any[] = [];

    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const metrics = computeMetrics(state, trades);
        strategyMetrics[stratId] = metrics;
        leaderboardRows.push({
            strategy: stratId,
            ...metrics
        });
    }

    leaderboardRows.sort((a, b) => b.roi - a.roi);

    // 3. Data quality section
    const dataQuality = computeDataQuality(marketSummaries);

    // 4. report.json
    const reportPath = path.join(outputDir, "report.json");
    fs.writeFileSync(reportPath, JSON.stringify({
        runId,
        generatedAt: new Date().toISOString(),
        config: {
            ...config,
            marketRange
        },
        comparability: {
            marketRange,
            totalMarkets: marketSummaries.length,
            dataQuality,
            notes: [
                `Backtest window: ${marketRange.firstMarketStartUtc} â†’ ${marketRange.lastMarketEndUtc}`,
                `Markets replayed: ${marketSummaries.length}`,
                `First market: ${marketRange.firstMarketSlug}`,
                `Last market: ${marketRange.lastMarketSlug}`,
                `Orderbook proxy fraction: ${(dataQuality.orderbookProxyTickFraction * 100).toFixed(1)}%`,
                `Friction model: executed-side (aligned with backtest replay_engine.js)`
            ]
        },
        dataQuality,
        totalMarkets: marketSummaries.length,
        marketSummaries: marketSummaries.map((ms) => ({
            slug: ms.slug,
            resolvedOutcome: ms.resolvedOutcome,
            strikePrice: ms.strikePrice,
            totalTicks: ms.totalTicks,
            dataQuality: ms.dataQuality,
            probabilitySource: ms.probabilitySource,
            orderbookSource: ms.orderbookSource,
            probabilityProxyTickFraction: ms.probabilityProxyTickFraction,
            orderbookProxyTickFraction: ms.orderbookProxyTickFraction,
            historicalProbabilityTickCount: ms.historicalProbabilityTickCount,
            proxyProbabilityTickCount: ms.proxyProbabilityTickCount,
            historicalOrderbookTickCount: ms.historicalOrderbookTickCount,
            proxyOrderbookTickCount: ms.proxyOrderbookTickCount,
            dataQualityNotes: ms.dataQualityNotes
        })),
        strategies: strategyMetrics
    }, null, 2), "utf8");
    files.push(reportPath);

    // 5. leaderboard.csv
    const leaderboardPath = path.join(outputDir, "leaderboard.csv");
    const csvHeader = "strategy,totalPnl,roi,winRate,tradeCount,maxDrawdown,sharpeLike,profitFactor,avgPnlPerTrade,frictionPaid";
    const csvRows = leaderboardRows.map((r: any) =>
        `${r.strategy},${r.totalPnl},${r.roi},${r.winRate},${r.tradeCount},${r.maxDrawdown},${r.sharpeLike},${r.profitFactor},${r.avgPnlPerTrade},${r.frictionPaid}`
    );
    fs.writeFileSync(leaderboardPath, [csvHeader, ...csvRows].join("\n"), "utf8");
    files.push(leaderboardPath);

    // 6. Per-strategy trade CSVs
    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const tradePath = path.join(outputDir, `trades_${stratId}.csv`);
        const tradeHeader = "market,entryMinute,side,entryPrice,betSize,outcome,resolvedOutcome,grossPnl,netPnl,frictionPaid,executedFrictionPct,bankrollAfter,regime,phase,minutesLeft,probabilitySource";

        const tradeRows = trades.map((t: any) =>
            `${t.marketSlug},${t.entryMinute},${t.side},${t.entryPrice},${t.betSize},${t.outcome},${t.resolvedOutcome},${t.grossPnl},${t.netPnl},${t.frictionPaid},${t.executedFrictionPct ?? ""},${t.bankrollAfter},${t.regime},${t.phase},${t.minutesLeft},${t.probabilitySource || "proxy"}`
        );

        fs.writeFileSync(tradePath, [tradeHeader, ...tradeRows].join("\n"), "utf8");
        files.push(tradePath);
    }

    return { runId, outputDir, files };
}

/** Print formatted leaderboard to console */
export function printLeaderboard(aggregatedStates: Map<string, AggregatedState>, marketSummaries: MarketSummary[]) {
    const rows: any[] = [];
    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const metrics = computeMetrics(state, trades);
        rows.push({ strategy: stratId, ...metrics });
    }

    rows.sort((a, b) => b.roi - a.roi);

    if (marketSummaries) {
        const dq = computeDataQuality(marketSummaries);
        if (dq.warning) {
            console.log("\n" + "âš ".repeat(1) + " " + dq.warning);
        }
    }

    console.log("\n" + "â•".repeat(100));
    console.log("  BACKTEST LEADERBOARD");
    console.log("â”€".repeat(100));

    console.log(
        pad("Strategy", 30) +
        pad("PnL ($)", 10) +
        pad("ROI (%)", 10) +
        pad("Win%", 8) +
        pad("Trades", 8) +
        pad("MaxDD%", 8) +
        pad("Sharpe", 8) +
        pad("PF", 8) +
        pad("Avg PnL", 10)
    );
    console.log("â”€".repeat(100));

    for (const r of rows) {
        const pnlColor = r.totalPnl >= 0 ? "\x1b[32m" : "\x1b[31m";
        console.log(
            pad(r.strategy, 30) +
            pnlColor + pad(r.totalPnl.toFixed(2), 10) + "\x1b[0m" +
            pad(r.roi.toFixed(2), 10) +
            pad(r.winRate.toFixed(1), 8) +
            pad(String(r.tradeCount), 8) +
            pad(r.maxDrawdown.toFixed(1), 8) +
            pad(String(r.sharpeLike), 8) +
            pad(String(r.profitFactor), 8) +
            pad(r.avgPnlPerTrade.toFixed(2), 10)
        );
    }
    console.log("â•".repeat(100));
}

function pad(s: string, n: number): string {
    return String(s).padEnd(n);
}

function round2(x: number): number {
    return Math.round(x * 100) / 100;
}

function round4(x: number): number {
    return Math.round(x * 10000) / 10000;
}
