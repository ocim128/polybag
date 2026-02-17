/**
 * Report Generator
 *
 * Produces output files for a backtest run:
 *   - run_config.json   – CLI args, timestamps, metadata
 *   - report.json       – full metrics per strategy + data quality section
 *   - leaderboard.csv   – strategy comparison table
 *   - trades_<id>.csv   – per-strategy trade log
 *
 * Data quality section includes:
 *   - Overall run quality (exact / hybrid / approx)
 *   - Per-market quality breakdown
 *   - Fraction of ticks/markets using proxy probabilities
 *   - Warning banner when quality is not exact
 */

import fs from "node:fs";
import path from "node:path";
import { computeMaxDrawdown } from "../utils.js";

const LOGS_BASE = "./logs/backtest";

/**
 * Generate a unique run ID.
 * @returns {string}
 */
function generateRunId() {
    const now = new Date();
    const ts = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const rand = Math.random().toString(36).slice(2, 6);
    return `${ts}_${rand}`;
}

/**
 * Compute data quality summary from market summaries.
 * @param {Array} marketSummaries
 * @returns {object}
 */
/**
 * Compute data quality summary from market summaries.
 * @param {Array} marketSummaries
 * @returns {object}
 */
export function computeDataQuality(marketSummaries) {
    if (!marketSummaries || marketSummaries.length === 0) {
        return {
            overallQuality: "approx",
            marketsExact: 0,
            marketsHybrid: 0,
            marketsApprox: 0,
            totalTicks: 0,
            proxyTicks: 0,
            historicalTicks: 0,
            proxyTickFraction: 1,
            warning: "No markets replayed."
        };
    }

    let marketsExact = 0, marketsHybrid = 0, marketsApprox = 0;

    // Aggregated tick counts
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

    let overallQuality;
    if (marketsApprox === marketSummaries.length) overallQuality = "approx";
    else if (marketsExact === marketSummaries.length) overallQuality = "exact";
    else overallQuality = "hybrid";

    let warning = null;
    if (overallQuality === "approx") {
        warning = "⚠ ALL market probabilities in this run are approximated using an independent proxy model. " +
            "Results may not reflect real market conditions. Orderbooks are synthetic. " +
            "Treat PnL and win rates as DIRECTIONAL ESTIMATES only.";
    } else if (bookProxyFrac > 0) {
        // Even if probabilities are historical, synthetic orderbooks degrade quality to hybrid
        warning = `⚠ Orderbooks are synthetic (${round2(bookProxyFrac * 100)}% proxy). ` +
            "Execution friction is estimated. Results are HYBRID quality.";
    } else if (overallQuality === "hybrid") {
        warning = `⚠ Mixed data sources. ${marketsApprox} markets approx, ${marketsHybrid} hybrid.`;
    }

    return {
        overallQuality,
        marketsExact,
        marketsHybrid,
        marketsApprox,
        totalMarkets: marketSummaries.length,
        totalTicks,

        // Detailed aggregated counts
        historicalProbabilityTickCount: probHistTicks,
        proxyProbabilityTickCount: probProxyTicks,
        historicalOrderbookTickCount: bookHistTicks,
        proxyOrderbookTickCount: bookProxyTicks,

        probabilityProxyTickFraction: probProxyFrac,
        orderbookProxyTickFraction: bookProxyFrac,

        warning
    };
}

/**
 * Generate all output files for a backtest run.
 *
 * @param {object} opts
 * @param {object}   opts.config          – CLI args and run config
 * @param {Map}      opts.aggregatedStates – strategyId → aggregated state across all markets
 * @param {Array}    opts.marketSummaries  – per-market summary objects
 * @returns {{ runId: string, outputDir: string, files: string[] }}
 */
/**
 * Compute market range metadata for comparability.
 * @param {Array} marketSummaries 
 * @returns {object}
 */
function computeMarketRange(marketSummaries) {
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

    // Market summaries are already sorted chronologically by the loader
    const first = marketSummaries[0];
    const last = marketSummaries[marketSummaries.length - 1];

    return {
        firstMarketSlug: first.slug,
        lastMarketSlug: last.slug,
        firstMarketStartMs: first.startTimeMs,
        firstMarketEndMs: first.endTimeMs,
        lastMarketStartMs: last.startTimeMs,
        lastMarketEndMs: last.endTimeMs,
        firstMarketStartUtc: first.startTimeMs ? new Date(first.startTimeMs).toISOString() : null,
        firstMarketEndUtc: first.endTimeMs ? new Date(first.endTimeMs).toISOString() : null,
        lastMarketStartUtc: last.startTimeMs ? new Date(last.startTimeMs).toISOString() : null,
        lastMarketEndUtc: last.endTimeMs ? new Date(last.endTimeMs).toISOString() : null
    };
}

export function generateReport({ config, aggregatedStates, marketSummaries }) {
    const runId = generateRunId();
    const outputDir = path.join(LOGS_BASE, runId);
    fs.mkdirSync(outputDir, { recursive: true });

    const files = [];

    // Compute market range metadata for comparability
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
    const strategyMetrics = {};
    const leaderboardRows = [];

    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const metrics = computeMetrics(state, trades);
        strategyMetrics[stratId] = metrics;

        leaderboardRows.push({
            strategy: stratId,
            ...metrics
        });
    }

    // Sort leaderboard by ROI descending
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
            // Explicit comparability notes
            notes: [
                `Backtest window: ${marketRange.firstMarketStartUtc} → ${marketRange.lastMarketEndUtc}`,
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
    const csvRows = leaderboardRows.map((r) =>
        `${r.strategy},${r.totalPnl},${r.roi},${r.winRate},${r.tradeCount},${r.maxDrawdown},${r.sharpeLike},${r.profitFactor},${r.avgPnlPerTrade},${r.frictionPaid}`
    );
    fs.writeFileSync(leaderboardPath, [csvHeader, ...csvRows].join("\n"), "utf8");
    files.push(leaderboardPath);

    // 6. Per-strategy trade CSVs
    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const tradePath = path.join(outputDir, `trades_${stratId}.csv`);
        const tradeHeader = "market,entryMinute,side,entryPrice,betSize,outcome,resolvedOutcome,grossPnl,netPnl,frictionPaid,executedFrictionPct,bankrollAfter,regime,phase,minutesLeft,probabilitySource";
        const tradeRows = trades.map((t) =>
            `${t.marketSlug},${t.entryMinute},${t.side},${t.entryPrice},${t.betSize},${t.outcome},${t.resolvedOutcome},${t.grossPnl},${t.netPnl},${t.frictionPaid},${t.executedFrictionPct || ""},${t.bankrollAfter},${t.regime},${t.phase},${t.minutesLeft},${t.probabilitySource || "proxy"}`
        );
        fs.writeFileSync(tradePath, [tradeHeader, ...tradeRows].join("\n"), "utf8");
        files.push(tradePath);
    }

    return { runId, outputDir, files };
}

/**
 * Compute all metrics for a strategy's aggregated state.
 */
export function computeMetrics(state, trades) {
    const wins = trades.filter((t) => t.outcome === "WIN");
    const losses = trades.filter((t) => t.outcome === "LOSS");

    const totalPnl = round2(state.stats.totalPnl);
    const roi = state.initialBankroll > 0
        ? round2((state.bankroll - state.initialBankroll) / state.initialBankroll * 100)
        : 0;
    const winRate = trades.length > 0
        ? round2(wins.length / trades.length * 100)
        : 0;
    const tradeCount = trades.length;

    // Max drawdown from bankroll series
    const bankrollSeries = [state.initialBankroll];
    for (const t of trades) {
        bankrollSeries.push(t.bankrollAfter);
    }
    const maxDrawdown = round2(computeMaxDrawdown(bankrollSeries) * 100);

    // Sharpe-like: mean(per-trade PnL) / std(per-trade PnL) * sqrt(trades_per_day_est)
    const pnls = trades.map((t) => t.netPnl);
    const meanPnl = pnls.length > 0 ? pnls.reduce((s, x) => s + x, 0) / pnls.length : 0;
    const variance = pnls.length > 1
        ? pnls.reduce((s, x) => s + (x - meanPnl) ** 2, 0) / (pnls.length - 1)
        : 0;
    const stdPnl = Math.sqrt(variance);
    // Assume ~96 markets/day (15m intervals, 24h)
    const sharpeLike = stdPnl > 0 ? round2((meanPnl / stdPnl) * Math.sqrt(96)) : 0;

    // Profit factor
    const grossProfit = wins.reduce((s, t) => s + Math.max(0, t.netPnl), 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + Math.min(0, t.netPnl), 0));
    const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? Infinity : 0;

    // Avg PnL per trade
    const avgPnlPerTrade = trades.length > 0 ? round2(totalPnl / trades.length) : 0;

    // Total friction
    const frictionPaid = round2(state.stats.totalFriction);

    return {
        totalPnl,
        roi,
        winRate,
        tradeCount,
        maxDrawdown,
        sharpeLike,
        profitFactor: profitFactor === Infinity ? "Inf" : profitFactor,
        avgPnlPerTrade,
        frictionPaid,
        finalBankroll: round2(state.bankroll),
        regimeBreakdown: state.stats.regimeBreakdown,
        timeLeftBreakdown: state.stats.timeLeftBreakdown
    };
}

/**
 * Print a formatted leaderboard to console.
 */
export function printLeaderboard(aggregatedStates, marketSummaries) {
    const rows = [];
    for (const [stratId, state] of aggregatedStates) {
        const trades = state.settledTrades || [];
        const metrics = computeMetrics(state, trades);
        rows.push({ strategy: stratId, ...metrics });
    }
    rows.sort((a, b) => b.roi - a.roi);

    // Data quality banner
    if (marketSummaries) {
        const dq = computeDataQuality(marketSummaries);
        if (dq.warning) {
            console.log("\n" + "⚠".repeat(1) + " " + dq.warning);
        }
    }

    console.log("\n" + "═".repeat(100));
    console.log("  BACKTEST LEADERBOARD");
    console.log("─".repeat(100));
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
    console.log("─".repeat(100));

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
    console.log("═".repeat(100));
}

function pad(s, n) {
    return String(s).padEnd(n);
}

function round2(x) {
    return Math.round(x * 100) / 100;
}

function round4(x) {
    return Math.round(x * 10000) / 10000;
}
