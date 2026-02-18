/**
 * Shadow Mode — Virtual Trading & Decision Audit Layer
 *
 * When SHADOW_MODE=true, the bot runs the full executionAwareScore pipeline
 * but instead of placing real orders, it:
 *   1. Records every virtual "trade" in a local JSON database
 *   2. Resolves trades at settlement (price > strike = UP wins, else DOWN)
 *   3. Tracks cumulative virtual PnL including simulated slippage + gas
 *   4. Writes a per-scan decision_audit.json for strategy analysis
 *
 * The virtual DB lives at ./logs/shadow_trades.json
 * The audit log lives at ./logs/decision_audit.json (append-mode JSONL)
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../utils.js";

// ─── Interfaces ─────────────────────────────────────────────────────────

export interface ShadowTrade {
    tradeId: string;
    timestamp: string;
    marketSlug: string;
    side: "UP" | "DOWN";
    entryPrice: number;
    betSize: number;
    action: string;
    strikePrice: number;
    currentPrice: number;
    minutesLeft: number;
    fairUp: number;
    fairDown: number;
    marketUp: number;
    marketDown: number;
    volRegime: string;
    sigma: number;
    rawEdge: number;
    netEdge: number;
    slippage: number;
    frictionLoss: number;
    gasEstimate: number;
    isLagArb: boolean;
    lagLatencyMs: number;
    kellyFraction: number;
    ev: number;
    settlementMs: number | null;
    settled: boolean;
    settlementPrice: number | null;
    outcome: "WIN" | "LOSS" | null;
    pnl: number | null;
    pnlAfterFriction: number | null;
    [key: string]: any;
}

export interface ShadowStats {
    totalTrades: number;
    wins: number;
    losses: number;
    totalPnl: number;
    totalFriction: number;
}

export interface ShadowDb {
    initialBankroll: number;
    bankroll: number;
    trades: ShadowTrade[];
    stats: ShadowStats;
}

export interface ShadowContext {
    marketSlug: string;
    minutesLeft?: number;
    currentPrice?: number;
    strikePrice?: number;
    settlementMs?: number | null;
    heartbeatLatencyMs?: number;
    heartbeatHealthy?: boolean;
}

export interface ScoreResult {
    action: string;
    side: "UP" | "DOWN";
    reason: string;
    phase?: string;
    inputs: {
        marketUp: number;
        marketDown: number;
        strikePrice: number;
        currentPrice: number;
        minutesLeft: number;
        sigma: number;
    };
    fairValue: {
        fairUp: number;
        fairDown: number;
    };
    volatility: {
        regime: string;
        sigmaWindow?: number;
    };
    mispricing: {
        rawEdge: number;
        netEdge: number;
        slippage: number;
        friction: number;
        side: string;
    };
    lagArb: {
        isStale: boolean;
        latencyMs: number;
        binanceMovePct: number;
        bookMovePct: number;
    };
    sizing: {
        betSize: number;
        kellyFraction: number;
        ev: number;
    };
    toxic: {
        isToxic: boolean;
        upToxic: { reason: string | null };
        downToxic: { reason: string | null };
    };
    bookImbalance?: {
        upImbalance: number;
        downImbalance: number;
        combinedImbalance: number;
        signal: string | null;
    };
    divergence?: {
        isDivergent: boolean;
        mathSays: string | null;
        flowSays: string | null;
    };
    gammaZone?: {
        highGammaRisk: boolean;
        adjustedFriction: number;
        adjustedNetEdge: number;
    };
}

// ─── Paths ──────────────────────────────────────────────────────────────

const LOGS_DIR = "./logs";
const SHADOW_DB_PATH = path.join(LOGS_DIR, "shadow_trades.json");
const AUDIT_LOG_PATH = path.join(LOGS_DIR, "decision_audit.jsonl");
const SUMMARY_PATH = path.join(LOGS_DIR, "shadow_summary.json");

// ─── Shadow Trade Database ──────────────────────────────────────────────

/**
 * Load the shadow DB from disk. Creates a fresh one if missing.
 */
export function loadShadowDb(): ShadowDb {
    ensureDir(LOGS_DIR);
    try {
        if (fs.existsSync(SHADOW_DB_PATH)) {
            const raw = fs.readFileSync(SHADOW_DB_PATH, "utf8");
            const db = JSON.parse(raw);

            // Ensure structure
            if (!db.trades) db.trades = [];
            if (!db.stats) db.stats = { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 };
            if (!db.bankroll) db.bankroll = db.initialBankroll || 1000;

            return db as ShadowDb;
        }
    } catch {
        // corrupted — start fresh
    }

    const initialBankroll = Number(process.env.SHADOW_BANKROLL) || 1000;
    return {
        initialBankroll,
        bankroll: initialBankroll,
        trades: [],
        stats: { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 }
    };
}

/**
 * Save the shadow DB to disk.
 */
function saveShadowDb(db: ShadowDb): void {
    ensureDir(LOGS_DIR);
    fs.writeFileSync(SHADOW_DB_PATH, JSON.stringify(db, null, 2), "utf8");
}

// ─── Virtual Trade Placement ────────────────────────────────────────────

/**
 * Place a virtual trade. Records all scoring details for post-mortem analysis.
 */
export function placeVirtualTrade(db: ShadowDb, scoreResult: ScoreResult, context: ShadowContext): { tradeId: string; side: "UP" | "DOWN"; betSize: number; entryPrice: number } {
    const tradeId = `shadow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const side = scoreResult.side;
    const betSize = scoreResult.sizing.betSize;
    const entryPrice = side === "UP"
        ? scoreResult.inputs.marketUp
        : scoreResult.inputs.marketDown;

    const trade: ShadowTrade = {
        tradeId,
        timestamp: new Date().toISOString(),
        marketSlug: context.marketSlug || "unknown",

        // Entry
        side,
        entryPrice,
        betSize,
        action: scoreResult.action,

        // Model state at entry
        strikePrice: scoreResult.inputs.strikePrice,
        currentPrice: scoreResult.inputs.currentPrice,
        minutesLeft: scoreResult.inputs.minutesLeft,
        fairUp: scoreResult.fairValue.fairUp,
        fairDown: scoreResult.fairValue.fairDown,
        marketUp: scoreResult.inputs.marketUp,
        marketDown: scoreResult.inputs.marketDown,
        volRegime: scoreResult.volatility.regime,
        sigma: scoreResult.inputs.sigma,

        // Friction
        rawEdge: scoreResult.mispricing.rawEdge,
        netEdge: scoreResult.mispricing.netEdge,
        slippage: scoreResult.mispricing.slippage,
        frictionLoss: scoreResult.mispricing.friction * betSize,
        gasEstimate: 0.01,

        // Lag-arb
        isLagArb: scoreResult.action === "LAG_ARB_ENTRY",
        lagLatencyMs: scoreResult.lagArb.latencyMs,

        // Sizing
        kellyFraction: scoreResult.sizing.kellyFraction,
        ev: scoreResult.sizing.ev,

        // Settlement (filled later)
        settlementMs: context.settlementMs || null,
        settled: false,
        settlementPrice: null,
        outcome: null,      // "WIN" | "LOSS"
        pnl: null,
        pnlAfterFriction: null
    };

    db.trades.push(trade);
    db.stats.totalTrades += 1;
    saveShadowDb(db);

    return { tradeId, side, betSize, entryPrice };
}

// ─── Virtual Trade Settlement ───────────────────────────────────────────

/**
 * Settle all open trades where settlement time has passed.
 * Called every poll cycle. Compares final BTC price to strike.
 */
export function settleVirtualTrades(db: ShadowDb, currentBtcPrice: number): ShadowTrade[] {
    const now = Date.now();
    const settled: ShadowTrade[] = [];

    // Assuming currentBtcPrice is valid number. logic handles NaN check via caller usually, but strictly:
    if (!Number.isFinite(currentBtcPrice)) return [];

    for (const trade of db.trades) {
        if (trade.settled) continue;
        if (!trade.settlementMs || now < trade.settlementMs) continue;

        trade.settled = true;
        trade.settlementPrice = currentBtcPrice;

        // Determine outcome: UP wins if price > strike, DOWN wins if price <= strike
        const priceAboveStrike = currentBtcPrice > trade.strikePrice;
        const correctSide = priceAboveStrike ? "UP" : "DOWN";
        const won = trade.side === correctSide;

        trade.outcome = won ? "WIN" : "LOSS";

        // PnL calculation for binary market:
        //   WIN:  payout ($1) - entry price = (1 - entryPrice) per share
        //   LOSS: lose the entry price
        //   Shares bought = betSize / entryPrice
        const shares = trade.entryPrice > 0 ? trade.betSize / trade.entryPrice : 0;
        const grossPnl = won
            ? shares * (1 - trade.entryPrice)   // win: receive $1 per share, paid entryPrice (profit component)
            : -trade.betSize;                    // loss: lose entire bet

        trade.pnl = Math.round(grossPnl * 100) / 100;
        trade.pnlAfterFriction = Math.round((grossPnl - trade.frictionLoss) * 100) / 100;

        // Update bankroll and stats
        db.bankroll = Math.round((db.bankroll + (trade.pnlAfterFriction as number)) * 100) / 100;
        db.stats.totalFriction = Math.round((db.stats.totalFriction + trade.frictionLoss) * 100) / 100;

        if (won) {
            db.stats.wins += 1;
            db.stats.totalPnl = Math.round((db.stats.totalPnl + (trade.pnlAfterFriction as number)) * 100) / 100;
        } else {
            db.stats.losses += 1;
            db.stats.totalPnl = Math.round((db.stats.totalPnl + (trade.pnlAfterFriction as number)) * 100) / 100;
        }

        settled.push(trade);
    }

    if (settled.length > 0) {
        saveShadowDb(db);
        writeSummary(db);
    }

    return settled;
}

// ─── Summary Report ─────────────────────────────────────────────────────

function writeSummary(db: ShadowDb): void {
    const winRate = db.stats.totalTrades > 0
        ? (db.stats.wins / db.stats.totalTrades * 100).toFixed(1) + "%"
        : "N/A";

    const roi = db.initialBankroll > 0
        ? ((db.bankroll - db.initialBankroll) / db.initialBankroll * 100).toFixed(2) + "%"
        : "N/A";

    const summary = {
        generatedAt: new Date().toISOString(),
        initialBankroll: db.initialBankroll,
        currentBankroll: db.bankroll,
        roi,
        totalTrades: db.stats.totalTrades,
        wins: db.stats.wins,
        losses: db.stats.losses,
        winRate,
        totalPnl: db.stats.totalPnl,
        totalFrictionPaid: db.stats.totalFriction,
        openTrades: db.trades.filter((t) => !t.settled).length,

        // Breakdown by type
        lagArbTrades: db.trades.filter((t) => t.isLagArb).length,
        normalTrades: db.trades.filter((t) => !t.isLagArb).length,

        // Last 10 trades
        recentTrades: db.trades.slice(-10).map((t) => ({
            tradeId: t.tradeId,
            side: t.side,
            outcome: t.outcome || "OPEN",
            pnl: t.pnlAfterFriction,
            netEdge: t.netEdge,
            volRegime: t.volRegime
        }))
    };

    ensureDir(LOGS_DIR);
    fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2), "utf8");
}

// ─── Decision Audit Log (JSONL append) ──────────────────────────────────

/**
 * Append a decision audit entry for EVERY poll cycle — whether trade or no-trade.
 * This is the primary data source for "Strategy Finding" analysis.
 */

// Disk-safe throttle state
let _lastAuditTs = 0;
let _lastAuditFairUp: number | null = null;
let _lastAuditMarketUp: number | null = null;
const AUDIT_CHANGE_THRESHOLD = 0.0005; // 0.05%
const AUDIT_HEARTBEAT_MS = 30_000;     // 30 seconds

export function appendDecisionAudit(scoreResult: ScoreResult, context: ShadowContext, db: ShadowDb | null = null): void {
    // --- Disk-safe throttle ---
    const now = Date.now();
    const currentFairUp = scoreResult.fairValue?.fairUp ?? null;
    const currentMarketUp = scoreResult.inputs?.marketUp ?? null;
    const isTradeSignal = scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY";
    const fairChanged = _lastAuditFairUp !== null && currentFairUp !== null
        && Math.abs(currentFairUp - _lastAuditFairUp) > AUDIT_CHANGE_THRESHOLD;
    const marketChanged = _lastAuditMarketUp !== null && currentMarketUp !== null
        && Math.abs(currentMarketUp - _lastAuditMarketUp) > AUDIT_CHANGE_THRESHOLD;
    const heartbeatDue = (now - _lastAuditTs) >= AUDIT_HEARTBEAT_MS;
    const isFirstWrite = _lastAuditTs === 0;

    if (!isFirstWrite && !isTradeSignal && !fairChanged && !marketChanged && !heartbeatDue) {
        return; // throttled — skip this write
    }

    // Update throttle state
    _lastAuditTs = now;
    _lastAuditFairUp = currentFairUp;
    _lastAuditMarketUp = currentMarketUp;

    const entry = {
        // Timestamp
        ts: new Date().toISOString(),
        epochMs: Date.now(),

        // Market context
        marketSlug: context.marketSlug || "unknown",
        minutesLeft: scoreResult.inputs.minutesLeft,

        // Prices
        currentPrice: scoreResult.inputs.currentPrice,
        strikePrice: scoreResult.inputs.strikePrice,
        distanceToStrike: scoreResult.inputs.currentPrice && scoreResult.inputs.strikePrice
            ? Number(((scoreResult.inputs.currentPrice - scoreResult.inputs.strikePrice) / scoreResult.inputs.strikePrice * 100).toFixed(4))
            : null,

        // Model output
        fairUp: Number(scoreResult.fairValue.fairUp.toFixed(4)),
        fairDown: Number(scoreResult.fairValue.fairDown.toFixed(4)),

        // Market odds
        marketUp: scoreResult.inputs.marketUp,
        marketDown: scoreResult.inputs.marketDown,

        // Volatility
        volRegime: scoreResult.volatility.regime,
        sigma: Number((scoreResult.inputs.sigma || 0).toFixed(6)),
        sigmaWindow: scoreResult.volatility.sigmaWindow,

        // Mispricing
        side: scoreResult.mispricing.side,
        rawEdgePct: Number((scoreResult.mispricing.rawEdge * 100).toFixed(2)),
        netEdgePct: Number((scoreResult.mispricing.netEdge * 100).toFixed(2)),

        // Friction breakdown
        slippagePct: Number((scoreResult.mispricing.slippage * 100).toFixed(3)),
        frictionPct: Number((scoreResult.mispricing.friction * 100).toFixed(3)),
        frictionLossUsd: Number((scoreResult.mispricing.friction * (scoreResult.sizing.betSize || 0)).toFixed(4)),

        // Lag-arb
        lagArbStale: scoreResult.lagArb.isStale,
        lagBinanceMovePct: Number((scoreResult.lagArb.binanceMovePct * 100).toFixed(3)),
        lagBookMovePct: Number((scoreResult.lagArb.bookMovePct * 100).toFixed(4)),
        lagLatencyMs: scoreResult.lagArb.latencyMs,

        // Toxic flow
        isToxic: scoreResult.toxic.isToxic,
        toxicReason: scoreResult.toxic.upToxic.reason || scoreResult.toxic.downToxic.reason || null,

        // Polymarket order book imbalance
        polyImbalanceUp: scoreResult.bookImbalance?.upImbalance != null
            ? Number(scoreResult.bookImbalance.upImbalance.toFixed(3)) : null,
        polyImbalanceDown: scoreResult.bookImbalance?.downImbalance != null
            ? Number(scoreResult.bookImbalance.downImbalance.toFixed(3)) : null,
        polyImbalanceCombined: scoreResult.bookImbalance?.combinedImbalance != null
            ? Number(scoreResult.bookImbalance.combinedImbalance.toFixed(4)) : null,
        polyImbalanceSignal: scoreResult.bookImbalance?.signal ?? null,

        // Insider vs Math divergence
        isDivergent: scoreResult.divergence?.isDivergent ?? false,
        divergenceMathSays: scoreResult.divergence?.mathSays ?? null,
        divergenceFlowSays: scoreResult.divergence?.flowSays ?? null,

        // Gamma zone
        highGammaRisk: scoreResult.gammaZone?.highGammaRisk ?? false,
        adjustedFrictionPct: scoreResult.gammaZone?.adjustedFriction != null
            ? Number((scoreResult.gammaZone.adjustedFriction * 100).toFixed(3)) : null,
        adjustedNetEdgePct: scoreResult.gammaZone?.adjustedNetEdge != null
            ? Number((scoreResult.gammaZone.adjustedNetEdge * 100).toFixed(2)) : null,

        // Sizing
        kellyFraction: Number((scoreResult.sizing.kellyFraction * 100).toFixed(3)),
        betSizeUsd: scoreResult.sizing.betSize,
        ev: Number((scoreResult.sizing.ev * 100).toFixed(3)),

        // Final decision
        action: scoreResult.action,
        rejectionReason: scoreResult.action === "NO_TRADE" || scoreResult.action === "PAUSE"
            ? scoreResult.reason
            : null,

        // Equity curve (cumulative tracking)
        cumulativePnl: db?.stats?.totalPnl ?? null,
        cumulativeBankroll: db?.bankroll ?? null,
        cumulativeWins: db?.stats?.wins ?? null,
        cumulativeLosses: db?.stats?.losses ?? null,
        cumulativeFriction: db?.stats?.totalFriction ?? null,

        // Heartbeat / latency
        heartbeatLatencyMs: context.heartbeatLatencyMs ?? null,
        heartbeatHealthy: context.heartbeatHealthy ?? null
    };

    ensureDir(LOGS_DIR);

    try {
        fs.appendFileSync(AUDIT_LOG_PATH, JSON.stringify(entry) + "\n", "utf8");
    } catch {
        // silent fail — don't crash the bot for logging issues
    }
}

// ─── Shadow Mode Orchestrator ───────────────────────────────────────────

/**
 * Run shadow mode logic for a single poll cycle.
 * Call this from the main loop when SHADOW_MODE=true.
 */
export function shadowModeTick(db: ShadowDb, scoreResult: ScoreResult, context: ShadowContext, currentBtcPrice: number): { traded: boolean; settled: ShadowTrade[]; tradeInfo: any; summary: string } {
    // 1. Always write audit (with db for cumulative tracking)
    appendDecisionAudit(scoreResult, context, db);

    // 2. Settle any matured trades
    const settled = settleVirtualTrades(db, currentBtcPrice);

    // 3. Place virtual trade if action is ENTER or LAG_ARB_ENTRY
    let traded = false;
    let tradeInfo = null;

    if (scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY") {
        // Don't double-enter the same market
        const alreadyIn = db.trades.some(
            (t) => !t.settled && t.marketSlug === context.marketSlug
        );

        if (!alreadyIn && scoreResult.sizing.betSize > 0) {
            tradeInfo = placeVirtualTrade(db, scoreResult, context);
            traded = true;
        }
    }

    // 4. Build summary line for terminal display
    const openCount = db.trades.filter((t) => !t.settled).length;
    const summary = [
        `🔮 SHADOW | Bankroll: $${db.bankroll.toFixed(2)}`,
        `| PnL: $${db.stats.totalPnl.toFixed(2)}`,
        `| W/L: ${db.stats.wins}/${db.stats.losses}`,
        `| Open: ${openCount}`,
        traded && tradeInfo ? `| ⚡ VIRTUAL ${tradeInfo.side} $${tradeInfo.betSize}` : "",
        settled.length ? `| ✅ Settled ${settled.length}` : ""
    ].filter(Boolean).join(" ");

    return { traded, settled, tradeInfo, summary };
}
