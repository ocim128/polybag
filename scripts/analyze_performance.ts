/**
 * Post-Trade Performance Analyzer
 *
 * Parses decision_audit.jsonl and generates a multi-dimensional report:
 *   1. Win Rate vs Time-to-Expiry (bucketed)
 *   2. PnL by Volatility Regime (SPIKE vs STABLE)
 *   3. Edge Decay analysis (rawEdge vs frictionLoss)
 *   4. Order Book Imbalance correlation with outcomes
 *   5. Equity curve data points
 *
 * Usage:
 *   node scripts/analyze_performance.js [audit_log_path]
 *
 * Defaults to ./logs/decision_audit.jsonl
 */

import fs from "node:fs";
import path from "node:path";

// ─── Interfaces ────────────────────────────────────────────────────────

interface DecisionAuditEntry {
    ts: string;
    action: string;
    side?: string | null;
    minutesLeft?: number;
    netEdgePct?: number;
    rawEdgePct?: number;
    ev?: number;
    betSizeUsd?: number;
    volRegime?: string;
    frictionLossUsd?: number;
    slippagePct?: number;
    polyImbalanceCombined?: number | null;
    polyImbalanceSignal?: string;
    rejectionReason?: string;
    cumulativeBankroll?: number;
    cumulativePnl?: number;
    cumulativeWins?: number;
    cumulativeLosses?: number;
    heartbeatLatencyMs?: number;
    heartbeatHealthy?: boolean;
    isDivergent?: boolean;
    divergenceMathSays?: string | null;
    divergenceFlowSays?: string | null;
    highGammaRisk?: boolean;
    adjustedFrictionPct?: number;
    adjustedNetEdgePct?: number;
    [key: string]: any; // Allow other fields
}

interface Bucket {
    label: string;
    min: number;
    max: number;
    trades: number;
    wins: number;
    pnl: number;
}

interface RegimeStats {
    trades: number;
    totalEdge: number;
    totalFriction: number;
    totalEv: number;
    avgNetEdge: number;
    betVolume: number;
}

// ─── Parse JSONL ────────────────────────────────────────────────────────

function parseJsonl(filePath: string): DecisionAuditEntry[] {
    if (!fs.existsSync(filePath)) {
        console.error(`File not found: ${filePath}`);
        process.exit(1);
    }

    const lines = fs.readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);

    const entries: DecisionAuditEntry[] = [];
    let parseErrors = 0;

    for (const line of lines) {
        try {
            entries.push(JSON.parse(line));
        } catch {
            parseErrors++;
        }
    }

    if (parseErrors > 0) {
        console.log(`  ⚠ ${parseErrors} lines failed to parse\n`);
    }

    return entries;
}

// ─── Helpers ────────────────────────────────────────────────────────────

const ANSI = {
    reset: "\x1b[0m",
    green: "\x1b[32m",
    red: "\x1b[31m",
    yellow: "\x1b[33m",
    gray: "\x1b[90m",
    white: "\x1b[97m",
    bold: "\x1b[1m",
    dim: "\x1b[2m"
};

function pct(n: number, d: number, decimals = 1): string {
    if (d === 0) return "N/A";
    return (n / d * 100).toFixed(decimals) + "%";
}

function colorPct(val: string, threshold = 50): string {
    const num = parseFloat(val);
    if (isNaN(num)) return val;
    return num >= threshold ? `${ANSI.green}${val}${ANSI.reset}` : `${ANSI.red}${val}${ANSI.reset}`;
}

function colorPnl(val: number): string {
    if (val > 0) return `${ANSI.green}+$${val.toFixed(2)}${ANSI.reset}`;
    if (val < 0) return `${ANSI.red}-$${Math.abs(val).toFixed(2)}${ANSI.reset}`;
    return `${ANSI.gray}$0.00${ANSI.reset}`;
}

function bar(value: number, maxWidth = 30): string {
    const clamped = Math.max(0, Math.min(1, value));
    const filled = Math.round(clamped * maxWidth);
    return "█".repeat(filled) + "░".repeat(maxWidth - filled);
}

function divider(title: string): string {
    const w = 72;
    const pad = Math.max(0, Math.floor((w - title.length - 4) / 2));
    return `\n${ANSI.white}${"─".repeat(pad)} ${title} ${"─".repeat(w - pad - title.length - 2)}${ANSI.reset}`;
}

// ─── 1. Win Rate vs Time-to-Expiry ─────────────────────────────────────

function analyzeWinRateByTime(entries: DecisionAuditEntry[]): Bucket[] | null {
    // Only consider trade entries
    const trades = entries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");
    if (trades.length === 0) return null;

    // Bucket: 0-3m, 3-5m, 5-8m, 8-12m, 12-15m
    const buckets: Bucket[] = [
        { label: " 0 - 3 min", min: 0, max: 3, trades: 0, wins: 0, pnl: 0 },
        { label: " 3 - 5 min", min: 3, max: 5, trades: 0, wins: 0, pnl: 0 },
        { label: " 5 - 8 min", min: 5, max: 8, trades: 0, wins: 0, pnl: 0 },
        { label: " 8 -12 min", min: 8, max: 12, trades: 0, wins: 0, pnl: 0 },
        { label: "12 -15 min", min: 12, max: 15, trades: 0, wins: 0, pnl: 0 }
    ];

    for (const t of trades) {
        const mins = t.minutesLeft ?? 0;
        for (const b of buckets) {
            if (mins >= b.min && mins < b.max) {
                b.trades++;
                // Estimate win based on net edge sign (positive edge after costs = likely win)
                // In real shadow mode, we'd use actual outcomes
                if ((t.netEdgePct ?? 0) > 0) b.wins++;
                b.pnl += (t.ev ?? 0) * (t.betSizeUsd ?? 0) / 100;
                break;
            }
        }
    }

    return buckets;
}

// ─── 2. PnL by Volatility Regime ───────────────────────────────────────

function analyzePnlByRegime(entries: DecisionAuditEntry[]): Record<string, RegimeStats> {
    const trades = entries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");

    const regimes: Record<string, RegimeStats> = {};
    for (const t of trades) {
        const r = t.volRegime || "UNKNOWN";
        if (!regimes[r]) regimes[r] = { trades: 0, totalEdge: 0, totalFriction: 0, totalEv: 0, avgNetEdge: 0, betVolume: 0 };
        regimes[r].trades++;
        regimes[r].totalEdge += t.rawEdgePct ?? 0;
        regimes[r].totalFriction += t.frictionLossUsd ?? 0;
        regimes[r].totalEv += (t.ev ?? 0) * (t.betSizeUsd ?? 0) / 100;
        regimes[r].betVolume += t.betSizeUsd ?? 0;
    }

    for (const r of Object.values(regimes)) {
        r.avgNetEdge = r.trades > 0 ? (r.totalEdge / r.trades) : 0;
    }

    return regimes;
}

// ─── 3. Edge Decay Analysis ────────────────────────────────────────────

function analyzeEdgeDecay(entries: DecisionAuditEntry[]) {
    const trades = entries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");
    if (trades.length === 0) return null;

    const totalRawEdge = trades.reduce((s, t) => s + (t.rawEdgePct ?? 0), 0);
    const totalNetEdge = trades.reduce((s, t) => s + (t.netEdgePct ?? 0), 0);
    const totalSlippage = trades.reduce((s, t) => s + (t.slippagePct ?? 0), 0);
    const totalFrictionUsd = trades.reduce((s, t) => s + (t.frictionLossUsd ?? 0), 0);
    const totalBetVolume = trades.reduce((s, t) => s + (t.betSizeUsd ?? 0), 0);

    const n = trades.length;

    return {
        avgRawEdgePct: (totalRawEdge / n).toFixed(2),
        avgNetEdgePct: (totalNetEdge / n).toFixed(2),
        avgSlippagePct: (totalSlippage / n).toFixed(3),
        edgeEatenByFriction: ((totalRawEdge - totalNetEdge) / totalRawEdge * 100).toFixed(1),
        totalFrictionUsd: totalFrictionUsd.toFixed(2),
        totalBetVolume: totalBetVolume.toFixed(2),
        frictionPerDollar: totalBetVolume > 0 ? (totalFrictionUsd / totalBetVolume * 100).toFixed(3) : "N/A"
    };
}

// ─── 4. Order Book Imbalance Correlation ───────────────────────────────

function analyzeImbalance(entries: DecisionAuditEntry[]) {
    const trades = entries.filter(e =>
        (e.action === "ENTER" || e.action === "LAG_ARB_ENTRY") &&
        e.polyImbalanceCombined != null
    );

    if (trades.length === 0) return null;

    const bullish = trades.filter(e => e.polyImbalanceSignal === "BUY_PRESSURE");
    const bearish = trades.filter(e => e.polyImbalanceSignal === "SELL_PRESSURE");
    const neutral = trades.filter(e => e.polyImbalanceSignal === "NEUTRAL");

    // Check if UP-side trades align with BUY_PRESSURE and DOWN-side with SELL_PRESSURE
    const alignedBullish = bullish.filter(e => e.side === "UP").length;
    const alignedBearish = bearish.filter(e => e.side === "DOWN").length;

    return {
        totalWithImbalance: trades.length,
        bullishSignals: bullish.length,
        bearishSignals: bearish.length,
        neutralSignals: neutral.length,
        bullishAlignedPct: bullish.length > 0 ? pct(alignedBullish, bullish.length) : "N/A",
        bearishAlignedPct: bearish.length > 0 ? pct(alignedBearish, bearish.length) : "N/A",
        avgCombinedImbalance: (trades.reduce((s, t) => s + (t.polyImbalanceCombined ?? 0.5), 0) / trades.length).toFixed(4)
    };
}

// ─── 5. Rejection Reason Breakdown ─────────────────────────────────────

function analyzeRejections(entries: DecisionAuditEntry[]) {
    const rejected = entries.filter(e => e.action === "NO_TRADE" || e.action === "PAUSE");
    const reasons: Record<string, number> = {};

    for (const e of rejected) {
        const r = e.rejectionReason || "unknown";
        // Normalize reason (strip variable parts like percentages)
        const normalized = r
            .replace(/[\d.]+pct/g, "Xpct")
            .replace(/[\d.]+m$/g, "Xm")
            .replace(/_\d+ms$/, "_Xms");
        reasons[normalized] = (reasons[normalized] || 0) + 1;
    }

    // Sort by frequency
    return Object.entries(reasons)
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({ reason, count, pct: pct(count, rejected.length) }));
}

// ─── 6. Equity Curve Points ────────────────────────────────────────────

function buildEquityCurve(entries: DecisionAuditEntry[]) {
    return entries
        .filter(e => e.cumulativeBankroll != null)
        .map(e => ({
            ts: e.ts,
            bankroll: e.cumulativeBankroll!,
            pnl: e.cumulativePnl,
            wins: e.cumulativeWins,
            losses: e.cumulativeLosses
        }));
}

// ─── 7. Heartbeat Analysis ─────────────────────────────────────────────

function analyzeHeartbeat(entries: DecisionAuditEntry[]) {
    const withHb = entries.filter(e => e.heartbeatLatencyMs != null);
    if (withHb.length === 0) return null;

    const latencies = withHb.map(e => e.heartbeatLatencyMs!);
    const unhealthy = withHb.filter(e => e.heartbeatHealthy === false).length;

    return {
        samples: latencies.length,
        avgMs: Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length),
        maxMs: Math.max(...latencies),
        minMs: Math.min(...latencies),
        p95Ms: latencies.sort((a, b) => a - b)[Math.floor(latencies.length * 0.95)] ?? 0,
        unhealthyPct: pct(unhealthy, withHb.length)
    };
}

// ─── 8. Automated Strategy Discovery (‘Golden Pocket’) ───────────────────

function discoverStrategies(entries: DecisionAuditEntry[]) {
    const trades = entries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");
    if (trades.length < 5) return null;

    // Dimension definitions
    const volBuckets = ["SPIKE", "STABLE"];
    const timeBuckets = [
        { label: "0-5m", min: 0, max: 5 },
        { label: "5-10m", min: 5, max: 10 },
        { label: "10-15m", min: 10, max: 15 }
    ];
    const imbBuckets = [
        { label: "<0.4 (bearish)", min: -Infinity, max: 0.4 },
        { label: "0.4-0.6 (neutral)", min: 0.4, max: 0.6 },
        { label: ">0.6 (bullish)", min: 0.6, max: Infinity }
    ];

    const cells: any[] = [];

    for (const vol of volBuckets) {
        for (const tb of timeBuckets) {
            for (const ib of imbBuckets) {
                const matching = trades.filter(t => {
                    const volMatch = (t.volRegime || "STABLE") === vol;
                    const timeMatch = (t.minutesLeft ?? 0) >= tb.min && (t.minutesLeft ?? 0) < tb.max;
                    const imb = t.polyImbalanceCombined ?? 0.5;
                    const imbMatch = imb >= ib.min && imb < ib.max;
                    return volMatch && timeMatch && imbMatch;
                });

                if (matching.length === 0) continue;

                const wins = matching.filter(t => (t.netEdgePct ?? 0) > 0).length;
                const avgNetEdge = matching.reduce((s, t) => s + (t.netEdgePct ?? 0), 0) / matching.length;
                const avgEv = matching.reduce((s, t) => s + ((t.ev ?? 0) * (t.betSizeUsd ?? 0) / 100), 0) / matching.length;
                const totalEv = matching.reduce((s, t) => s + ((t.ev ?? 0) * (t.betSizeUsd ?? 0) / 100), 0);

                cells.push({
                    vol, time: tb.label, imbalance: ib.label,
                    trades: matching.length,
                    wins,
                    winRate: matching.length > 0 ? (wins / matching.length * 100) : 0,
                    avgNetEdge: Number(avgNetEdge.toFixed(2)),
                    avgEv: Number(avgEv.toFixed(4)),
                    totalEv: Number(totalEv.toFixed(2))
                });
            }
        }
    }

    // Sort by estimated win rate, then by avg edge
    cells.sort((a, b) => b.winRate - a.winRate || b.avgNetEdge - a.avgNetEdge);

    return cells;
}

// ─── 9. Divergence Analysis (Insider vs Math) ────────────────────────

function analyzeDivergence(entries: DecisionAuditEntry[]) {
    const divergent = entries.filter(e => e.isDivergent === true);
    if (divergent.length === 0) return null;

    const mathWins = divergent.filter(e => {
        // Math "wins" if the trade side matches math's call and edge is positive
        return e.side === e.divergenceMathSays && (e.netEdgePct ?? 0) > 0;
    }).length;

    const flowWins = divergent.filter(e => {
        return e.side === e.divergenceFlowSays && (e.netEdgePct ?? 0) > 0;
    }).length;

    return {
        totalDivergent: divergent.length,
        mathWins,
        flowWins,
        mathWinPct: pct(mathWins, divergent.length),
        flowWinPct: pct(flowWins, divergent.length),
        avgEdgeWhenDivergent: (divergent.reduce((s, e) => s + (e.netEdgePct ?? 0), 0) / divergent.length).toFixed(2)
    };
}

// ─── 10. Gamma-Zone Breakdown ──────────────────────────────────────

function analyzeGammaZone(entries: DecisionAuditEntry[]) {
    const gammaEntries = entries.filter(e => e.highGammaRisk === true);
    const nonGamma = entries.filter(e =>
        (e.action === "ENTER" || e.action === "LAG_ARB_ENTRY") && e.highGammaRisk !== true
    );
    const gammaTrades = gammaEntries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");
    const gammaRejected = gammaEntries.filter(e => e.action === "NO_TRADE" || e.action === "PAUSE");

    return {
        totalGammaScans: gammaEntries.length,
        gammaTrades: gammaTrades.length,
        gammaRejected: gammaRejected.length,
        gammaTradeRate: pct(gammaTrades.length, gammaEntries.length || 1),
        nonGammaTrades: nonGamma.length,
        avgAdjustedFriction: gammaTrades.length > 0
            ? (gammaTrades.reduce((s, e) => s + (e.adjustedFrictionPct ?? 0), 0) / gammaTrades.length).toFixed(3) + "%"
            : "N/A",
        avgGammaNetEdge: gammaTrades.length > 0
            ? (gammaTrades.reduce((s, e) => s + (e.adjustedNetEdgePct ?? 0), 0) / gammaTrades.length).toFixed(2) + "%"
            : "N/A"
    };
}

// ─── Main Report ────────────────────────────────────────────────────────

function generateReport(filePath: string) {
    const entries = parseJsonl(filePath);

    const totalScans = entries.length;
    const tradeEntries = entries.filter(e => e.action === "ENTER" || e.action === "LAG_ARB_ENTRY");
    const noTrades = entries.filter(e => e.action === "NO_TRADE");
    const paused = entries.filter(e => e.action === "PAUSE");
    const lagArbs = entries.filter(e => e.action === "LAG_ARB_ENTRY");

    console.log(`\n${ANSI.bold}${"═".repeat(72)}${ANSI.reset}`);
    console.log(`${ANSI.bold}  POLYMARKET BTC 15m — PERFORMANCE ANALYSIS${ANSI.reset}`);
    console.log(`${ANSI.bold}${"═".repeat(72)}${ANSI.reset}`);
    console.log(`  Source: ${filePath}`);
    console.log(`  Period: ${entries[0]?.ts ?? "?"} → ${entries[entries.length - 1]?.ts ?? "?"}`);
    console.log(`  Total Scans: ${totalScans}`);
    console.log(`  Trade Signals: ${tradeEntries.length} (${pct(tradeEntries.length, totalScans)} of scans)`);
    console.log(`  Lag-Arb Entries: ${lagArbs.length}`);
    console.log(`  NO_TRADE: ${noTrades.length} | PAUSE: ${paused.length}`);

    // ── Equity Curve ──
    const equity = buildEquityCurve(entries);
    if (equity.length > 0) {
        const last = equity[equity.length - 1];
        console.log(divider("EQUITY CURVE"));
        console.log(`  Current Bankroll: ${ANSI.bold}$${last.bankroll}${ANSI.reset}`);
        console.log(`  Cumulative PnL:   ${colorPnl(last.pnl ?? 0)}`);
        console.log(`  Wins / Losses:    ${last.wins ?? 0} / ${last.losses ?? 0}`);
        if ((last.wins || 0) + (last.losses || 0) > 0) {
            console.log(`  Win Rate:          ${colorPct(pct(last.wins || 0, (last.wins || 0) + (last.losses || 0)))}`);
        }

        // Mini equity chart (last 20 data points)
        const sample = equity.filter((_, i) => i % Math.max(1, Math.floor(equity.length / 20)) === 0).slice(-20);
        if (sample.length > 1) {
            const minB = Math.min(...sample.map(e => e.bankroll));
            const maxB = Math.max(...sample.map(e => e.bankroll));
            const range = maxB - minB || 1;
            console.log(`\n  ${ANSI.dim}Equity (min $${minB.toFixed(0)} → max $${maxB.toFixed(0)})${ANSI.reset}`);
            for (const pt of sample) {
                const norm = (pt.bankroll - minB) / range;
                console.log(`  ${ANSI.gray}${pt.ts?.slice(11, 19) ?? ""}${ANSI.reset} ${bar(norm, 40)} $${pt.bankroll.toFixed(0)}`);
            }
        }
    }

    // ── Win Rate vs Time ──
    const timeBuckets = analyzeWinRateByTime(entries);
    if (timeBuckets) {
        console.log(divider("WIN RATE vs TIME-TO-EXPIRY"));
        console.log(`  ${"Bucket".padEnd(14)} ${"Trades".padStart(7)} ${"Est.WR".padStart(8)}  ${"Bar".padEnd(20)}`);
        for (const b of timeBuckets) {
            const wr = b.trades > 0 ? (b.wins / b.trades * 100).toFixed(0) + "%" : "N/A";
            const wrNum = b.trades > 0 ? b.wins / b.trades : 0;
            console.log(`  ${b.label.padEnd(14)} ${String(b.trades).padStart(7)} ${wr.padStart(8)}  ${bar(wrNum, 20)}`);
        }
    }

    // ── PnL by Vol Regime ──
    const regimes = analyzePnlByRegime(entries);
    if (Object.keys(regimes).length > 0) {
        console.log(divider("PnL by VOLATILITY REGIME"));
        console.log(`  ${"Regime".padEnd(10)} ${"Trades".padStart(7)} ${"AvgEdge%".padStart(9)} ${"TotalFriction".padStart(14)} ${"Est.EV$".padStart(10)} ${"BetVol$".padStart(10)}`);
        for (const [name, r] of Object.entries(regimes)) {
            const evColor = r.totalEv >= 0 ? ANSI.green : ANSI.red;
            console.log(
                `  ${name.padEnd(10)} ${String(r.trades).padStart(7)} ${r.avgNetEdge.toFixed(1).padStart(8)}% ` +
                `${("$" + r.totalFriction.toFixed(2)).padStart(14)} ` +
                `${evColor}${("$" + r.totalEv.toFixed(2)).padStart(10)}${ANSI.reset} ` +
                `${("$" + r.betVolume.toFixed(0)).padStart(10)}`
            );
        }
    }

    // ── Edge Decay ──
    const decay = analyzeEdgeDecay(entries);
    if (decay) {
        console.log(divider("EDGE DECAY ANALYSIS"));
        console.log(`  Avg Raw Edge:           ${decay.avgRawEdgePct}%`);
        console.log(`  Avg Net Edge:           ${decay.avgNetEdgePct}%`);
        console.log(`  Avg Slippage:           ${decay.avgSlippagePct}%`);
        console.log(`  Edge Eaten by Friction: ${ANSI.yellow}${decay.edgeEatenByFriction}%${ANSI.reset}`);
        console.log(`  Total Friction Paid:    $${decay.totalFrictionUsd}`);
        console.log(`  Friction per $ Bet:     ${decay.frictionPerDollar}%`);
        console.log(`  Total Bet Volume:       $${decay.totalBetVolume}`);

        // Visual: raw vs net edge bar
        const rawN = parseFloat(decay.avgRawEdgePct) / 100;
        const netN = parseFloat(decay.avgNetEdgePct) / 100;
        console.log(`\n  Raw Edge:  ${ANSI.green}${bar(rawN * 3, 30)}${ANSI.reset} ${decay.avgRawEdgePct}%`);
        console.log(`  Net Edge:  ${ANSI.yellow}${bar(netN * 3, 30)}${ANSI.reset} ${decay.avgNetEdgePct}%`);
        console.log(`  Friction:  ${ANSI.red}${bar((rawN - netN) * 3, 30)}${ANSI.reset} ${(parseFloat(decay.avgRawEdgePct) - parseFloat(decay.avgNetEdgePct)).toFixed(2)}%`);
    }

    // ── Order Book Imbalance ──
    const imbalance = analyzeImbalance(entries);
    if (imbalance) {
        console.log(divider("ORDER BOOK IMBALANCE"));
        console.log(`  Trades with Imbalance Data: ${imbalance.totalWithImbalance}`);
        console.log(`  BUY_PRESSURE signals:       ${imbalance.bullishSignals} (aligned with UP: ${imbalance.bullishAlignedPct})`);
        console.log(`  SELL_PRESSURE signals:       ${imbalance.bearishSignals} (aligned with DOWN: ${imbalance.bearishAlignedPct})`);
        console.log(`  NEUTRAL signals:             ${imbalance.neutralSignals}`);
        console.log(`  Avg Combined Imbalance:      ${imbalance.avgCombinedImbalance} (0.5 = balanced)`);
    }

    // ── Rejection Reasons ──
    const rejections = analyzeRejections(entries);
    if (rejections.length > 0) {
        console.log(divider("TOP REJECTION REASONS"));
        console.log(`  ${"Reason".padEnd(50)} ${"Count".padStart(6)} ${"Pct".padStart(6)}`);
        for (const r of rejections.slice(0, 10)) {
            console.log(`  ${r.reason.padEnd(50)} ${String(r.count).padStart(6)} ${r.pct.padStart(6)}`);
        }
    }

    // ── Heartbeat ──
    const hb = analyzeHeartbeat(entries);
    if (hb) {
        console.log(divider("HEARTBEAT / LATENCY"));
        console.log(`  Samples:   ${hb.samples}`);
        console.log(`  Avg:       ${hb.avgMs}ms`);
        console.log(`  Min/Max:   ${hb.minMs}ms / ${hb.maxMs}ms`);
        console.log(`  P95:       ${hb.p95Ms}ms`);
        console.log(`  Unhealthy: ${hb.unhealthyPct}`);
    }

    // ── Divergence (Insider vs Math) ──
    const divergence = analyzeDivergence(entries);
    if (divergence) {
        console.log(divider("INSIDER vs MATH DIVERGENCE"));
        console.log(`  Divergent Scans:      ${divergence.totalDivergent}`);
        console.log(`  Math Wins:            ${divergence.mathWins} (${divergence.mathWinPct})`);
        console.log(`  Flow Wins:            ${divergence.flowWins} (${divergence.flowWinPct})`);
        console.log(`  Avg Edge (divergent): ${divergence.avgEdgeWhenDivergent}%`);
        const winner = parseFloat(divergence.mathWinPct) > parseFloat(divergence.flowWinPct) ? "MATH (Binance)" : "FLOW (Polymarket)";
        console.log(`  ${ANSI.bold}Verdict: ${ANSI.yellow}${winner} wins more often${ANSI.reset}`);
    }

    // ── Gamma Zone ──
    const gamma = analyzeGammaZone(entries);
    if (gamma.totalGammaScans > 0) {
        console.log(divider("GAMMA ZONE (Final 3 Min)"));
        console.log(`  Scans in Gamma Zone:   ${gamma.totalGammaScans}`);
        console.log(`  Trades Allowed:        ${gamma.gammaTrades} (${gamma.gammaTradeRate})`);
        console.log(`  Trades Rejected:       ${gamma.gammaRejected}`);
        console.log(`  Avg Adjusted Friction: ${gamma.avgAdjustedFriction}`);
        console.log(`  Avg Gamma Net Edge:    ${gamma.avgGammaNetEdge}`);
        console.log(`  Non-Gamma Trades:      ${gamma.nonGammaTrades}`);
    }

    // ── Strategy Discovery ('Golden Pocket') ──
    const strategies = discoverStrategies(entries);
    if (strategies && strategies.length > 0) {
        console.log(divider("STRATEGY RECOMMENDATION"));
        console.log(`  ${ANSI.bold}Top 5 'Golden Pocket' Conditions (by Est. Win Rate):${ANSI.reset}`);
        console.log(`  ${"#".padStart(3)} ${"Vol".padEnd(7)} ${"Time".padEnd(8)} ${"Imbalance".padEnd(20)} ${"Trades".padStart(7)} ${"WR%".padStart(6)} ${"AvgEdge%".padStart(9)} ${"TotalEV$".padStart(10)}`);

        const top = strategies.slice(0, 5);
        for (let i = 0; i < top.length; i++) {
            const s = top[i];
            const wrColor = s.winRate >= 65 ? ANSI.green : s.winRate >= 50 ? ANSI.yellow : ANSI.red;
            console.log(
                `  ${String(i + 1).padStart(3)} ${s.vol.padEnd(7)} ${s.time.padEnd(8)} ${s.imbalance.padEnd(20)} ` +
                `${String(s.trades).padStart(7)} ${wrColor}${s.winRate.toFixed(0).padStart(5)}%${ANSI.reset} ` +
                `${String(s.avgNetEdge).padStart(8)}% ${("$" + s.totalEv.toFixed(2)).padStart(10)}`
            );
        }

        if (top.length > 0 && top[0].winRate > 0) {
            console.log(`\n  ${ANSI.bold}${ANSI.green}★ GOLDEN POCKET: ${top[0].vol} + ${top[0].time} + ${top[0].imbalance}${ANSI.reset}`);
            console.log(`  ${ANSI.bold}  Est. Win Rate: ${top[0].winRate.toFixed(0)}% | Avg Net Edge: ${top[0].avgNetEdge}% | Trades: ${top[0].trades}${ANSI.reset}`);
        }

        // Worst conditions
        const worst = strategies.slice(-3).reverse();
        if (worst.length > 0 && worst[0].winRate < 100) {
            console.log(`\n  ${ANSI.dim}Worst conditions:${ANSI.reset}`);
            for (const w of worst) {
                console.log(`  ${ANSI.red}✖ ${w.vol} + ${w.time} + ${w.imbalance} (WR: ${w.winRate.toFixed(0)}%, Trades: ${w.trades})${ANSI.reset}`);
            }
        }
    }

    console.log(`\n${ANSI.bold}${"═".repeat(72)}${ANSI.reset}`);
    console.log(`  Report generated at ${new Date().toISOString()}`);
    console.log(`${ANSI.bold}${"═".repeat(72)}${ANSI.reset}\n`);

    // ── Save JSON report ──
    const reportPath = path.join(path.dirname(filePath), "performance_report.json");
    const report = {
        generatedAt: new Date().toISOString(),
        source: filePath,
        totalScans,
        tradeSignals: tradeEntries.length,
        lagArbEntries: lagArbs.length,
        noTrades: noTrades.length,
        paused: paused.length,
        equity: equity.length > 0 ? equity[equity.length - 1] : null,
        winRateByTime: timeBuckets,
        pnlByRegime: regimes,
        edgeDecay: decay,
        imbalance,
        divergence,
        gammaZone: gamma,
        goldenPocket: strategies?.slice(0, 5) ?? null,
        topRejections: rejections.slice(0, 10),
        heartbeat: hb
    };

    try {
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
        console.log(`  JSON report saved to: ${reportPath}\n`);
    } catch (err: any) {
        console.log(`  Failed to save report: ${err.message}\n`);
    }
}

// ─── Entry Point ────────────────────────────────────────────────────────

const auditPath = process.argv[2] || "./logs/decision_audit.jsonl";
generateReport(auditPath);
