/**
 * Combined Strategy Performance Report
 *
 * Ranks all strategies by:
 *   - net PnL
 *   - ROI
 *   - max drawdown
 *   - Sharpe-like return/vol metric
 *   - trade count
 *   - regime/time-left breakdown
 *
 * Output: logs/strategy_report.json
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../utils.js";

const LOGS_DIR = "./logs";
const REPORT_PATH = path.join(LOGS_DIR, "strategy_report.json");

// ─── Interfaces ──────────────────────────────────────────────────────

export interface StrategyTrade {
    settled?: boolean;
    outcome?: "WIN" | "LOSS";
    pnlAfterFriction?: number;
    volRegime?: string;
    minutesLeft?: number;
    isLagArb?: boolean;
    [key: string]: any;
}

export interface StrategyDb {
    strategyId: string;
    initialBankroll: number;
    bankroll: number;
    trades: StrategyTrade[];
    stats?: {
        totalPnl: number;
        totalFriction?: number;
        [key: string]: any;
    };
    [key: string]: any;
}

export interface RegimeBreakdown {
    trades: number;
    wins: number;
    losses: number;
    pnl: number;
}

export interface Breakdown {
    count: number;
    wins: number;
    pnl: number;
}

export interface StrategyMetrics {
    strategyId: string;
    totalTrades: number;
    openTrades: number;
    wins: number;
    losses: number;
    winRate: number;
    netPnl: number;
    roi: number;
    maxDrawdown: number;
    sharpe: number;
    currentBankroll: number;
    initialBankroll: number;
    totalFrictionPaid: number;
    byRegime: Record<string, RegimeBreakdown>;
    byTimeLeft: Record<string, RegimeBreakdown>;
    lagArbBreakdown: Breakdown;
    normalBreakdown: Breakdown;
    rank?: number;
}

export interface CombinedReport {
    generatedAt: string;
    strategyCount: number;
    ranking: StrategyMetrics[];
    rankByRoi: string[];
    rankByMaxDrawdown: string[];
    rankBySharpe: string[];
    rankByTradeCount: string[];
    comparison: any[];
}

// ─── Compute Strategy Metrics ──────────────────────────────────────────

/**
 * Compute comprehensive metrics for a single strategy's trade history.
 * @param db - Strategy's shadow DB
 * @returns Metrics object
 */
export function computeStrategyMetrics(db: StrategyDb): StrategyMetrics {
    const trades = db.trades || [];
    const settled = trades.filter((t: StrategyTrade) => t.settled);
    const open = trades.filter((t: StrategyTrade) => !t.settled);

    // ─── Basic stats ───
    const totalTrades = settled.length;
    const wins = settled.filter((t: StrategyTrade) => t.outcome === "WIN").length;
    const losses = settled.filter((t: StrategyTrade) => t.outcome === "LOSS").length;
    const winRate = totalTrades > 0 ? wins / totalTrades : 0;
    const netPnl = db.stats?.totalPnl ?? 0;
    const roi = db.initialBankroll > 0
        ? (db.bankroll - db.initialBankroll) / db.initialBankroll
        : 0;

    // ─── Max drawdown ───
    let peak = db.initialBankroll;
    let maxDrawdown = 0;
    let runningBankroll = db.initialBankroll;

    for (const trade of settled) {
        runningBankroll += trade.pnlAfterFriction || 0;
        if (runningBankroll > peak)
            peak = runningBankroll;
        const dd = peak > 0 ? (peak - runningBankroll) / peak : 0;
        if (dd > maxDrawdown)
            maxDrawdown = dd;
    }

    // ─── Sharpe-like metric: mean return / stdev of returns ───
    const returns = settled.map((t: StrategyTrade) => t.pnlAfterFriction || 0);
    let sharpe = 0;

    if (returns.length >= 2) {
        const mean = returns.reduce((a: number, b: number) => a + b, 0) / returns.length;
        const variance = returns.reduce((a: number, b: number) => a + (b - mean) ** 2, 0) / returns.length;
        const stdev = Math.sqrt(variance);
        sharpe = stdev > 0 ? mean / stdev : 0;
    }

    // ─── Regime breakdown ───
    const byRegime: Record<string, RegimeBreakdown> = {};

    for (const trade of settled) {
        const regime = trade.volRegime || "UNKNOWN";
        if (!byRegime[regime]) {
            byRegime[regime] = { trades: 0, wins: 0, losses: 0, pnl: 0 };
        }
        byRegime[regime].trades++;
        if (trade.outcome === "WIN")
            byRegime[regime].wins++;
        else
            byRegime[regime].losses++;
        byRegime[regime].pnl += trade.pnlAfterFriction || 0;
    }

    // ─── Time-left breakdown ───
    const byTimeLeft: Record<string, RegimeBreakdown> = {
        "early_10_15m": { trades: 0, wins: 0, losses: 0, pnl: 0 },
        "mid_5_10m": { trades: 0, wins: 0, losses: 0, pnl: 0 },
        "late_0_5m": { trades: 0, wins: 0, losses: 0, pnl: 0 }
    };

    for (const trade of settled) {
        const ml = trade.minutesLeft ?? 15;
        const bucket = ml > 10 ? "early_10_15m" : ml > 5 ? "mid_5_10m" : "late_0_5m";
        byTimeLeft[bucket].trades++;
        if (trade.outcome === "WIN")
            byTimeLeft[bucket].wins++;
        else
            byTimeLeft[bucket].losses++;
        byTimeLeft[bucket].pnl += trade.pnlAfterFriction || 0;
    }

    // ─── Lag-arb vs normal breakdown ───
    const lagArbTrades = settled.filter((t: StrategyTrade) => t.isLagArb);
    const normalTrades = settled.filter((t: StrategyTrade) => !t.isLagArb);

    return {
        strategyId: db.strategyId,
        totalTrades,
        openTrades: open.length,
        wins,
        losses,
        winRate: Number((winRate * 100).toFixed(1)),
        netPnl: Number(netPnl.toFixed(2)),
        roi: Number((roi * 100).toFixed(2)),
        maxDrawdown: Number((maxDrawdown * 100).toFixed(2)),
        sharpe: Number(sharpe.toFixed(3)),
        currentBankroll: db.bankroll,
        initialBankroll: db.initialBankroll,
        totalFrictionPaid: db.stats?.totalFriction ?? 0,
        byRegime,
        byTimeLeft,
        lagArbBreakdown: {
            count: lagArbTrades.length,
            wins: lagArbTrades.filter((t: StrategyTrade) => t.outcome === "WIN").length,
            pnl: Number(lagArbTrades.reduce((s: number, t: StrategyTrade) => s + (t.pnlAfterFriction || 0), 0).toFixed(2))
        },
        normalBreakdown: {
            count: normalTrades.length,
            wins: normalTrades.filter((t: StrategyTrade) => t.outcome === "WIN").length,
            pnl: Number(normalTrades.reduce((s: number, t: StrategyTrade) => s + (t.pnlAfterFriction || 0), 0).toFixed(2))
        }
    };
}

// ─── Combined Report ───────────────────────────────────────────────────

/**
 * Generate a combined performance report ranking all strategies.
 * @param strategyDbs - Map of strategy ID to DB
 * @returns Combined report
 */
export function generateCombinedReport(strategyDbs: Map<string, StrategyDb>): CombinedReport {
    const strategies: StrategyMetrics[] = [];
    for (const [, db] of strategyDbs) {
        strategies.push(computeStrategyMetrics(db));
    }

    // Sort by net PnL descending (primary ranking)
    strategies.sort((a, b) => b.netPnl - a.netPnl);

    // Add rank
    strategies.forEach((s, i) => { s.rank = i + 1; });

    // Rankings by different metrics
    const byRoi = [...strategies].sort((a, b) => b.roi - a.roi).map((s) => s.strategyId);
    const byDrawdown = [...strategies].sort((a, b) => a.maxDrawdown - b.maxDrawdown).map((s) => s.strategyId);
    const bySharpe = [...strategies].sort((a, b) => b.sharpe - a.sharpe).map((s) => s.strategyId);
    const byTradeCount = [...strategies].sort((a, b) => b.totalTrades - a.totalTrades).map((s) => s.strategyId);

    const report: CombinedReport = {
        generatedAt: new Date().toISOString(),
        strategyCount: strategies.length,
        // Primary ranking (by PnL)
        ranking: strategies,
        // Alternative rankings
        rankByRoi: byRoi,
        rankByMaxDrawdown: byDrawdown,
        rankBySharpe: bySharpe,
        rankByTradeCount: byTradeCount,
        // Quick comparison table
        comparison: strategies.map((s, i) => ({
            rank: (s.rank ?? i + 1),
            strategy: s.strategyId,
            pnl: `$${s.netPnl}`,
            roi: `${s.roi}%`,
            maxDD: `${s.maxDrawdown}%`,
            sharpe: s.sharpe,
            trades: s.totalTrades,
            winRate: `${s.winRate}%`
        }))
    };

    ensureDir(LOGS_DIR);
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
    return report;
}

/**
 * Format a compact terminal-friendly report string.
 * @param report - Output of generateCombinedReport
 * @returns Formatted string
 */
export function formatReportForTerminal(report: CombinedReport | null): string {
    if (!report || !report.ranking || report.ranking.length === 0) {
        return "No strategy data available.";
    }

    const lines: string[] = [];
    lines.push("╔═══════════════════════════════════════════════════════════════╗");
    lines.push("║          STRATEGY PERFORMANCE LEADERBOARD                    ║");
    lines.push("╠════╤══════════════════╤══════════╤══════╤═══════╤═════╤══════╣");
    lines.push("║ #  │ Strategy         │ Net PnL  │ ROI  │ MaxDD │ Shp │ W/L  ║");
    lines.push("╠════╪══════════════════╪══════════╪══════╪═══════╪═════╪══════╣");

    for (let i = 0; i < report.ranking.length; i++) {
        const s = report.ranking[i];
        const rank = String(s.rank ?? i + 1).padStart(2);
        const name = s.strategyId.padEnd(16).slice(0, 16);
        const pnl = `$${s.netPnl >= 0 ? "+" : ""}${s.netPnl.toFixed(2)}`.padStart(8);
        const roi = `${s.roi >= 0 ? "+" : ""}${s.roi.toFixed(1)}%`.padStart(6);
        const dd = `${s.maxDrawdown.toFixed(1)}%`.padStart(6);
        const sharpe = s.sharpe.toFixed(2).padStart(5);
        const wl = `${s.wins}/${s.losses}`.padStart(5);

        lines.push(`║ ${rank} │ ${name} │ ${pnl} │ ${roi}│ ${dd}│${sharpe}│${wl} ║`);
    }

    lines.push("╚════╧══════════════════╧══════════╧══════╧═══════╧═════╧══════╝");
    return lines.join("\n");
}
