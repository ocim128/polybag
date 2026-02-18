/**
 * Multi-Strategy Shadow Runner
 *
 * Orchestrates running all enabled strategies on the SAME market snapshot
 * each poll cycle. Each strategy maintains its own independent:
 *   - shadow trade database (shadow_trades_{strategy_id}.json)
 *   - summary file (shadow_summary_{strategy_id}.json)
 *   - decision audit log (decision_audit_{strategy_id}.jsonl)
 *   - bankroll tracking
 *
 * The runner also produces a combined performance report ranking strategies.
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../utils.js";
import { strategyRegistry, StrategyResult } from "./strategy_interface.js";
import { CONFIG } from "../config.js";
import { MetaController, StrategyCandidate, MetaDecision } from "./meta_controller.js";
import { fetchOfficialOutcome } from "../data/polymarket.js";
import { ScorerInputs } from "./stat_scorer.js";
import { OrderBook, OrderBookSide } from "../data/market_probability_proxy.js";
import { StrategyDb } from "./strategy_report.js";

// ─── Types and Interfaces ──────────────────────────────────────────────

export interface StrategyContext {
    marketSlug: string;
    settlementMs?: number;
    orderbook?: OrderBook;
    heartbeatLatencyMs?: number;
    heartbeatHealthy?: boolean;
    marketIndex?: number;
    [key: string]: any;
}

export interface RunnerResult {
    results: Map<string, {
        scoreResult: StrategyResult;
        tickResult: TickResult;
        strategy: any;
    }>;
    decisions: Map<string, MetaDecision>;
}

export interface TickResult {
    traded: boolean;
    settled: any[];
    tradeInfo: TradeInfo | null;
    summary: string;
}

export interface TradeInfo {
    tradeId: string;
    side: "UP" | "DOWN" | null;
    betSize: number;
    entryPrice: number;
}

export interface HeartbeatCheck {
    healthy: boolean;
    cooldownRemainingMs: number;
}

// ─── Helpers ───────────────────────────────────────────────────────────

function computeExecutedFriction(side: "UP" | "DOWN" | null, orderbook: OrderBook | undefined): { frictionPct: number; frictionDetail: string } {
    const book = side === "UP" ? orderbook?.up : orderbook?.down;
    if (!book || !book.bestBid || !book.bestAsk) {
        return { frictionPct: 0.02, frictionDetail: "fallback_no_book" };
    }

    const mid = (book.bestBid + book.bestAsk) / 2;
    if (mid <= 0) {
        return { frictionPct: 0.02, frictionDetail: "fallback_zero_mid" };
    }

    // Half-spread as fraction of mid-price
    const halfSpread = (book.spread || 0) / 2;
    const spreadFriction = halfSpread / mid;

    // Additional impact estimate based on liquidity thinness
    const liquidity = Math.min(book.bidLiquidity || 100, book.askLiquidity || 100);
    const impactAdj = liquidity < 100 ? 0.005 : 0; // thin book penalty

    // Clamp between 0.5% and 10% to match backtest
    const frictionPct = Math.max(0.005, Math.min(0.10, spreadFriction + impactAdj));

    return {
        frictionPct: Math.round(frictionPct * 10000) / 10000,
        frictionDetail: `spread_${Math.round(spreadFriction * 10000) / 10000}_impact_${Math.round(impactAdj * 10000) / 10000}`
    };
}

function round4(x: number): number {
    return Math.round(x * 10000) / 10000;
}

function round2(x: number): number {
    return Math.round(x * 100) / 100;
}

const _metaController = new MetaController(CONFIG.meta);
let _liveMarketIndex = 0;
let _lastLiveSlug: string | null = null;
const LOGS_DIR = "./logs";

export function strategyPaths(strategyId: string): { tradesDb: string; summary: string; auditLog: string } {
    return {
        tradesDb: path.join(LOGS_DIR, `shadow_trades_${strategyId}.json`),
        summary: path.join(LOGS_DIR, `shadow_summary_${strategyId}.json`),
        auditLog: path.join(LOGS_DIR, `decision_audit_${strategyId}.jsonl`)
    };
}

export function loadStrategyDb(strategyId: string): StrategyDb {
    ensureDir(LOGS_DIR);
    const dbPath = strategyPaths(strategyId).tradesDb;
    try {
        if (fs.existsSync(dbPath)) {
            const raw = fs.readFileSync(dbPath, "utf8");
            const db = JSON.parse(raw);

            if (!db.trades)
                db.trades = [];
            if (!db.stats)
                db.stats = { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 };
            if (typeof db.bankroll !== "number" || !Number.isFinite(db.bankroll))
                db.bankroll = db.initialBankroll || 1000;
            if (!db.bankrollHistory)
                db.bankrollHistory = [db.bankroll];

            db.strategyId = strategyId;
            return db;
        }
    }
    catch {
        // corrupted — start fresh
    }

    const initialBankroll = Number(process.env.SHADOW_BANKROLL) || 1000;
    return {
        strategyId,
        initialBankroll,
        bankroll: initialBankroll,
        bankrollHistory: [initialBankroll],
        trades: [],
        stats: { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 }
    };
}

export function saveStrategyDb(strategyId: string, db: StrategyDb): void {
    ensureDir(LOGS_DIR);
    const dbPath = strategyPaths(strategyId).tradesDb;
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), "utf8");
}

function ensureStats(db: StrategyDb) {
    if (!db.stats) {
        db.stats = { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 };
    }
    // Ensure properties exist if they were partial
    if (typeof db.stats.totalTrades === 'undefined') db.stats.totalTrades = 0;
    if (typeof db.stats.wins === 'undefined') db.stats.wins = 0;
    if (typeof db.stats.losses === 'undefined') db.stats.losses = 0;
    if (typeof db.stats.totalPnl === 'undefined') db.stats.totalPnl = 0;
    if (typeof db.stats.totalFriction === 'undefined') db.stats.totalFriction = 0;
}

export function placeStrategyTrade(strategyId: string, db: StrategyDb, scoreResult: StrategyResult, context: StrategyContext): TradeInfo {
    const tradeId = `shadow_${strategyId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    ensureStats(db);

    const side = scoreResult.side;
    const betSize = scoreResult.sizing.betSize || 0;
    const inputs = scoreResult.inputs;

    const entryPrice = (side === "UP" ? inputs.marketUp : inputs.marketDown) || 0;
    const orderbook = inputs.orderbook || context?.orderbook;

    const { frictionPct, frictionDetail } = computeExecutedFriction(side, orderbook);
    const frictionLoss = round4(frictionPct * betSize);

    const trade = {
        tradeId,
        strategyId,
        timestamp: new Date().toISOString(),
        marketSlug: context.marketSlug || "unknown",
        side,
        entryPrice,
        betSize,
        action: scoreResult.action,
        strikePrice: inputs.strikePrice,
        currentPrice: inputs.currentPrice,
        minutesLeft: inputs.minutesLeft,
        fairUp: scoreResult.fairValue.fairUp,
        fairDown: scoreResult.fairValue.fairDown,
        marketUp: inputs.marketUp,
        marketDown: inputs.marketDown,
        volRegime: scoreResult.volatility.regime,
        sigma: inputs.sigma,
        rawEdge: scoreResult.mispricing.rawEdge,
        netEdge: scoreResult.mispricing.netEdge,
        slippage: scoreResult.mispricing.slippage,
        frictionPct,
        frictionDetail,
        frictionLoss,
        gasEstimate: 0.01,
        isLagArb: scoreResult.action === "LAG_ARB_ENTRY",
        lagLatencyMs: scoreResult.lagArb.latencyMs,
        kellyFraction: scoreResult.sizing.kellyFraction,
        ev: scoreResult.sizing.ev,
        settlementMs: context.settlementMs || null,
        settled: false,
        settlementPrice: undefined,
        resolvedOutcome: undefined,
        settlementMethod: undefined,
        outcome: undefined,
        pnl: undefined,
        pnlAfterFriction: undefined
    };

    db.trades.push(trade as any);
    db.stats!.totalTrades = (db.stats!.totalTrades || 0) + 1;
    saveStrategyDb(strategyId, db);

    return { tradeId, side, betSize, entryPrice };
}

// ─── Settlement Configuration ──────────────────────────────────────────

const SETTLEMENT_GRACE_PERIOD_MS = 10 * 60 * 1000;

// ─── Per-Strategy Settlement ────────────────────────────────────────────

export async function settleStrategyTrades(strategyId: string, db: StrategyDb, currentBtcPrice: number, { useOfficialOutcome = true } = {}): Promise<any[]> {
    const now = Date.now();
    const settled: any[] = [];
    ensureStats(db);

    for (const trade of db.trades) {
        if (trade.settled)
            continue;
        if (!trade.settlementMs)
            continue;

        const isDue = now >= trade.settlementMs;
        const gracePeriodEnd = trade.settlementMs + SETTLEMENT_GRACE_PERIOD_MS;
        const inGracePeriod = now >= trade.settlementMs && now < gracePeriodEnd;

        if (!isDue)
            continue;

        let won: boolean | null = null;
        let settlementMethod: string | null = null;
        let resolvedOutcome: string | null = null;

        if (useOfficialOutcome) {
            try {
                const official = await fetchOfficialOutcome(trade.marketSlug);
                if (official.resolved && official.outcome) {
                    won = trade.side === official.outcome;
                    settlementMethod = "official_outcome";
                    resolvedOutcome = official.outcome;
                }
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.log(`[SETTLE] Failed to fetch official outcome for ${trade.marketSlug}: ${message}`);
            }
        }

        if (won === null && inGracePeriod) {
            continue;
        }

        if (won === null) {
            const priceAboveStrike = currentBtcPrice > trade.strikePrice;
            const correctSide = priceAboveStrike ? "UP" : "DOWN";
            won = trade.side === correctSide;
            settlementMethod = "spot_fallback";
            resolvedOutcome = correctSide;
        }

        trade.settled = true;
        trade.settlementPrice = currentBtcPrice;
        trade.resolvedOutcome = resolvedOutcome;
        trade.settlementMethod = settlementMethod;
        trade.outcome = won ? "WIN" : "LOSS";

        const shares = trade.entryPrice > 0 ? trade.betSize / trade.entryPrice : 0;
        const grossPnl = won
            ? shares * (1 - trade.entryPrice)
            : -trade.betSize;

        trade.pnl = round2(grossPnl);
        trade.pnlAfterFriction = round2(grossPnl - trade.frictionLoss);

        db.bankroll = round2(db.bankroll + trade.pnlAfterFriction);
        db.stats!.totalFriction = round2((db.stats!.totalFriction || 0) + trade.frictionLoss);

        if (won) {
            db.stats!.wins = (db.stats!.wins || 0) + 1;
        }
        else {
            db.stats!.losses = (db.stats!.losses || 0) + 1;
        }

        db.stats!.totalPnl = round2(db.stats!.totalPnl + trade.pnlAfterFriction);
        settled.push(trade);
    }

    if (settled.length > 0) {
        saveStrategyDb(strategyId, db);
        writeStrategySummary(strategyId, db);
    }
    return settled;
}

export function settleStrategyTradesSync(strategyId: string, db: StrategyDb, currentBtcPrice: number): any[] {
    const now = Date.now();
    const settled: any[] = [];
    ensureStats(db);

    for (const trade of db.trades) {
        if (trade.settled)
            continue;
        if (!trade.settlementMs || now < trade.settlementMs)
            continue;

        trade.settled = true;
        trade.settlementPrice = currentBtcPrice;
        trade.settlementMethod = "spot_fallback_sync";

        const priceAboveStrike = currentBtcPrice > trade.strikePrice;
        const correctSide = priceAboveStrike ? "UP" : "DOWN";
        const won = trade.side === correctSide;

        trade.resolvedOutcome = correctSide;
        trade.outcome = won ? "WIN" : "LOSS";

        const shares = trade.entryPrice > 0 ? trade.betSize / trade.entryPrice : 0;
        const grossPnl = won
            ? shares * (1 - trade.entryPrice)
            : -trade.betSize;

        trade.pnl = round2(grossPnl);
        trade.pnlAfterFriction = round2(grossPnl - trade.frictionLoss);

        db.bankroll = round2(db.bankroll + trade.pnlAfterFriction);
        db.stats!.totalFriction = round2((db.stats!.totalFriction || 0) + trade.frictionLoss);

        if (won) {
            db.stats!.wins = (db.stats!.wins || 0) + 1;
        }
        else {
            db.stats!.losses = (db.stats!.losses || 0) + 1;
        }

        db.stats!.totalPnl = round2(db.stats!.totalPnl + trade.pnlAfterFriction);
        settled.push(trade);
    }

    if (settled.length > 0) {
        saveStrategyDb(strategyId, db);
        writeStrategySummary(strategyId, db);
    }
    return settled;
}

// ─── Per-Strategy Summary ──────────────────────────────────────────────

function writeStrategySummary(strategyId: string, db: StrategyDb): void {
    ensureStats(db);
    const winRate = (db.stats!.totalTrades || 0) > 0
        ? ((db.stats!.wins || 0) / (db.stats!.totalTrades || 0) * 100).toFixed(1) + "%"
        : "N/A";

    const roi = db.initialBankroll > 0
        ? ((db.bankroll - db.initialBankroll) / db.initialBankroll * 100).toFixed(2) + "%"
        : "N/A";

    const summary = {
        strategyId,
        generatedAt: new Date().toISOString(),
        initialBankroll: db.initialBankroll,
        currentBankroll: db.bankroll,
        roi,
        totalTrades: db.stats!.totalTrades,
        wins: db.stats!.wins,
        losses: db.stats!.losses,
        winRate,
        totalPnl: db.stats!.totalPnl,
        totalFrictionPaid: db.stats!.totalFriction,
        openTrades: db.trades.filter((t) => !t.settled).length,
        lagArbTrades: db.trades.filter((t) => t.isLagArb).length,
        normalTrades: db.trades.filter((t) => !t.isLagArb).length,
        recentTrades: db.trades.slice(-10).map((t) => ({
            tradeId: t.tradeId,
            strategyId: t.strategyId,
            side: t.side,
            outcome: t.outcome || "OPEN",
            pnl: t.pnlAfterFriction,
            netEdge: t.netEdge,
            volRegime: t.volRegime
        }))
    };

    ensureDir(LOGS_DIR);
    fs.writeFileSync(strategyPaths(strategyId).summary, JSON.stringify(summary, null, 2), "utf8");
}

const _throttleState = new Map<string, { lastTs: number; lastFairUp: number | null; lastMarketUp: number | null }>();

export function appendStrategyAudit(strategyId: string, scoreResult: StrategyResult, context: StrategyContext, db: StrategyDb | null = null): void {
    const AUDIT_CHANGE_THRESHOLD = 0.0005;
    const AUDIT_HEARTBEAT_MS = 30_000;

    if (!_throttleState.has(strategyId)) {
        _throttleState.set(strategyId, { lastTs: 0, lastFairUp: null, lastMarketUp: null });
    }

    const state = _throttleState.get(strategyId)!;
    const now = Date.now();
    const inputs = scoreResult.inputs;
    const currentFairUp = scoreResult.fairValue.fairUp ?? null;
    const currentMarketUp = inputs.marketUp ?? null;

    const isTradeSignal = scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY";

    const fairChanged = state.lastFairUp !== null && currentFairUp !== null
        && Math.abs(currentFairUp - state.lastFairUp) > AUDIT_CHANGE_THRESHOLD;

    const marketChanged = state.lastMarketUp !== null && currentMarketUp !== null
        && Math.abs(currentMarketUp - state.lastMarketUp) > AUDIT_CHANGE_THRESHOLD;

    const heartbeatDue = (now - state.lastTs) >= AUDIT_HEARTBEAT_MS;
    const isFirstWrite = state.lastTs === 0;

    if (!isFirstWrite && !isTradeSignal && !fairChanged && !marketChanged && !heartbeatDue) {
        return;
    }

    state.lastTs = now;
    state.lastFairUp = currentFairUp;
    state.lastMarketUp = currentMarketUp;

    // Unused var kept for potential future use or debugging if needed
    // const mispricing = scoreResult.mispricing;

    const distanceToStrike = inputs.currentPrice && inputs.strikePrice
        ? Number(((inputs.currentPrice - inputs.strikePrice) / inputs.strikePrice * 100).toFixed(4))
        : null;

    if (db) ensureStats(db);

    const entry = {
        ts: new Date().toISOString(),
        epochMs: Date.now(),
        strategyId,
        marketSlug: context.marketSlug || "unknown",
        minutesLeft: inputs.minutesLeft,
        currentPrice: inputs.currentPrice,
        strikePrice: inputs.strikePrice,
        distanceToStrike,
        fairUp: Number(scoreResult.fairValue.fairUp.toFixed(4)),
        fairDown: Number(scoreResult.fairValue.fairDown.toFixed(4)),
        marketUp: inputs.marketUp,
        marketDown: inputs.marketDown,
        volRegime: scoreResult.volatility.regime,
        sigma: Number((inputs.sigma || 0).toFixed(6)),
        sigmaWindow: scoreResult.volatility.sigmaWindow,
        side: scoreResult.mispricing.side,
        rawEdgePct: Number((scoreResult.mispricing.rawEdge * 100).toFixed(2)),
        netEdgePct: Number((scoreResult.mispricing.netEdge * 100).toFixed(2)),
        slippagePct: Number((scoreResult.mispricing.slippage * 100).toFixed(3)),
        frictionPct: Number(((scoreResult.mispricing.executedFrictionPct ?? scoreResult.mispricing.friction) * 100).toFixed(3)),
        frictionLossUsd: Number(((scoreResult.mispricing.executedFrictionLoss ?? scoreResult.mispricing.friction * (scoreResult.sizing.betSize || 0))).toFixed(4)),
        lagArbStale: scoreResult.lagArb.isStale,
        lagBinanceMovePct: Number((scoreResult.lagArb.binanceMovePct * 100).toFixed(3)),
        lagBookMovePct: Number(((scoreResult.lagArb.bookMovePct || 0) * 100).toFixed(4)),
        lagLatencyMs: scoreResult.lagArb.latencyMs,
        isToxic: scoreResult.toxic.isToxic,
        toxicReason: scoreResult.toxic.upToxic?.reason || scoreResult.toxic.downToxic?.reason || null,
        polyImbalanceUp: scoreResult.bookImbalance.upImbalance != null
            ? Number(scoreResult.bookImbalance.upImbalance.toFixed(3)) : null,
        polyImbalanceDown: scoreResult.bookImbalance.downImbalance != null
            ? Number(scoreResult.bookImbalance.downImbalance.toFixed(3)) : null,
        polyImbalanceCombined: scoreResult.bookImbalance.combinedImbalance != null
            ? Number(scoreResult.bookImbalance.combinedImbalance.toFixed(4)) : null,
        polyImbalanceSignal: scoreResult.bookImbalance.signal ?? null,
        isDivergent: scoreResult.divergence.isDivergent ?? false,
        divergenceMathSays: scoreResult.divergence.mathSays ?? null,
        divergenceFlowSays: scoreResult.divergence.flowSays ?? null,
        highGammaRisk: scoreResult.gammaZone.highGammaRisk ?? false,
        adjustedFrictionPct: scoreResult.gammaZone.adjustedFriction != null
            ? Number(scoreResult.gammaZone.adjustedFriction.toFixed(3)) : null,
        adjustedNetEdgePct: scoreResult.gammaZone.adjustedNetEdge != null
            ? Number(scoreResult.gammaZone.adjustedNetEdge.toFixed(2)) : null,
        kellyFraction: Number((scoreResult.sizing.kellyFraction * 100).toFixed(3)),
        betSizeUsd: scoreResult.sizing.betSize,
        ev: Number((scoreResult.sizing.ev * 100).toFixed(3)),
        action: scoreResult.action,
        rejectionReason: scoreResult.action === "NO_TRADE" || scoreResult.action === "PAUSE"
            ? scoreResult.reason
            : null,
        cumulativePnl: db && db.stats ? db.stats.totalPnl : null,
        cumulativeBankroll: db ? db.bankroll : null,
        cumulativeWins: db && db.stats ? db.stats.wins : null,
        cumulativeLosses: db && db.stats ? db.stats.losses : null,
        cumulativeFriction: db && db.stats ? db.stats.totalFriction : null,
        heartbeatLatencyMs: context.heartbeatLatencyMs ?? null,
        heartbeatHealthy: context.heartbeatHealthy ?? null
    };

    ensureDir(LOGS_DIR);
    try {
        fs.appendFileSync(strategyPaths(strategyId).auditLog, JSON.stringify(entry) + "\n", "utf8");
    }
    catch {
        // silent fail
    }
}

export async function strategyTick(strategyId: string, db: StrategyDb, scoreResult: StrategyResult, context: StrategyContext, currentBtcPrice: number): Promise<TickResult> {
    ensureStats(db);
    appendStrategyAudit(strategyId, scoreResult, context, db);

    const settled = await settleStrategyTrades(strategyId, db, currentBtcPrice, {
        useOfficialOutcome: true
    });

    let traded = false;
    let tradeInfo: TradeInfo | null = null;

    if (scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY") {
        const alreadyIn = db.trades.some((t: any) => !t.settled && t.marketSlug === context.marketSlug);
        if (!alreadyIn && (scoreResult.sizing?.betSize || 0) > 0) {
            tradeInfo = placeStrategyTrade(strategyId, db, scoreResult, context);
            traded = true;
        }
    }

    const openCount = db.trades.filter((t: any) => !t.settled).length;
    const summary = [
        `[${strategyId}] Bankroll: $${db.bankroll.toFixed(2)}`,
        `| PnL: $${(db.stats!.totalPnl || 0).toFixed(2)}`,
        `| W/L: ${db.stats!.wins || 0}/${db.stats!.losses || 0}`,
        `| Open: ${openCount}`,
        traded && tradeInfo ? `| VIRTUAL ${tradeInfo.side} $${tradeInfo.betSize}` : "",
        settled.length ? `| Settled ${settled.length}` : ""
    ].filter(Boolean).join(" ");

    return { traded, settled, tradeInfo, summary };
}

export function strategyTickSync(strategyId: string, db: StrategyDb, scoreResult: StrategyResult, context: StrategyContext, currentBtcPrice: number): TickResult {
    ensureStats(db);
    appendStrategyAudit(strategyId, scoreResult, context, db);

    const settled = settleStrategyTradesSync(strategyId, db, currentBtcPrice);

    let traded = false;
    let tradeInfo: TradeInfo | null = null;

    if (scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY") {
        const alreadyIn = db.trades.some((t: any) => !t.settled && t.marketSlug === context.marketSlug);
        if (!alreadyIn && (scoreResult.sizing?.betSize || 0) > 0) {
            tradeInfo = placeStrategyTrade(strategyId, db, scoreResult, context);
            traded = true;
        }
    }

    const openCount = db.trades.filter((t: any) => !t.settled).length;
    const summary = [
        `[${strategyId}] Bankroll: $${db.bankroll.toFixed(2)}`,
        `| PnL: $${(db.stats!.totalPnl || 0).toFixed(2)}`,
        `| W/L: ${db.stats!.wins || 0}/${db.stats!.losses || 0}`,
        `| Open: ${openCount}`,
        traded && tradeInfo ? `| VIRTUAL ${tradeInfo.side} $${tradeInfo.betSize}` : "",
        settled.length ? `| Settled ${settled.length}` : ""
    ].filter(Boolean).join(" ");

    return { traded, settled, tradeInfo, summary };
}

export async function runAllStrategies(strategyDbs: Map<string, StrategyDb>, snapshot: any, context: StrategyContext, currentBtcPrice: number, hbCheck: HeartbeatCheck): Promise<RunnerResult> {
    const results = new Map();
    const strategies = strategyRegistry.getEnabled();
    const candidates: StrategyCandidate[] = [];
    const scoreResultsMap = new Map<string, StrategyResult>();
    const stratSnapshots = new Map();

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db)
            continue;

        ensureStats(db);

        const stratSnapshot = { ...snapshot, bankroll: db.bankroll };
        stratSnapshots.set(strategy.id, stratSnapshot);

        try {
            const scoreResult = strategy.evaluate(stratSnapshot);
            scoreResultsMap.set(strategy.id, scoreResult);

            const candidateResult: StrategyResult = {
                ...scoreResult
            };

            candidates.push({
                strategyId: strategy.id,
                result: candidateResult,
                bankroll: db.bankroll,
                bankrollHistory: db.bankrollHistory || [db.bankroll],
                stats: db.stats as any
            });
        }
        catch (err) {
            console.error(`[Meta] Error evaluating ${strategy.id}:`, err);
        }
    }

    if (context.marketSlug && context.marketSlug !== _lastLiveSlug) {
        _liveMarketIndex++;
        _lastLiveSlug = context.marketSlug;

        for (const db of strategyDbs.values()) {
            if (!db.bankrollHistory)
                db.bankrollHistory = [db.bankroll];
            db.bankrollHistory.push(db.bankroll);
            if (db.bankrollHistory.length > 500)
                db.bankrollHistory.shift();

            saveStrategyDb(db.strategyId, db);
        }
    }

    const decisions = _metaController.processCandidates(candidates, {
        marketSlug: context.marketSlug,
        minutesLeft: snapshot.minutesLeft ?? 0,
        heartbeatLatencyMs: context.heartbeatLatencyMs,
        marketIndex: context.marketIndex !== undefined ? context.marketIndex : _liveMarketIndex
    });

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db)
            continue;

        const decision = decisions.get(strategy.id);
        if (!decision)
            continue;

        let scoreResult = scoreResultsMap.get(strategy.id);
        if (!scoreResult)
            continue;

        // Clone to modify safely
        scoreResult = { ...scoreResult };

        if (decision.action === "META_BLOCK") {
            scoreResult = { ...scoreResult, action: "NO_TRADE", reason: decision.reason };
        }

        if (scoreResult.action === "LAG_ARB_ENTRY" && !hbCheck.healthy) {
            scoreResult.action = "NO_TRADE";
            scoreResult.reason = `heartbeat_cooldown_${hbCheck.cooldownRemainingMs}ms`;
        }

        const tickResult = await strategyTick(strategy.id, db, scoreResult, context, currentBtcPrice);
        results.set(strategy.id, {
            scoreResult,
            tickResult,
            strategy
        });
    }

    return { results, decisions };
}

export function runAllStrategiesSync(strategyDbs: Map<string, StrategyDb>, snapshot: any, context: StrategyContext, currentBtcPrice: number, hbCheck: HeartbeatCheck): RunnerResult {
    const results = new Map();
    const strategies = strategyRegistry.getEnabled();
    const candidates: StrategyCandidate[] = [];
    const scoreResultsMap = new Map<string, StrategyResult>();
    const stratSnapshots = new Map();

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db)
            continue;

        ensureStats(db);

        const stratSnapshot = { ...snapshot, bankroll: db.bankroll };
        stratSnapshots.set(strategy.id, stratSnapshot);

        try {
            const scoreResult = strategy.evaluate(stratSnapshot);
            scoreResultsMap.set(strategy.id, scoreResult);

            const candidateResult: StrategyResult = {
                ...scoreResult
            };

            candidates.push({
                strategyId: strategy.id,
                result: candidateResult,
                bankroll: db.bankroll,
                bankrollHistory: db.bankrollHistory || [db.bankroll],
                stats: db.stats as any
            });
        }
        catch (err) {
            console.error(`[Meta] Error evaluating ${strategy.id}:`, err);
        }
    }

    if (context.marketSlug && context.marketSlug !== _lastLiveSlug) {
        _liveMarketIndex++;
        _lastLiveSlug = context.marketSlug;

        for (const db of strategyDbs.values()) {
            if (!db.bankrollHistory)
                db.bankrollHistory = [db.bankroll];
            db.bankrollHistory.push(db.bankroll);
            if (db.bankrollHistory.length > 500)
                db.bankrollHistory.shift();

            saveStrategyDb(db.strategyId, db);
        }
    }

    const decisions = _metaController.processCandidates(candidates, {
        marketSlug: context.marketSlug,
        minutesLeft: snapshot.minutesLeft ?? 0,
        heartbeatLatencyMs: context.heartbeatLatencyMs,
        marketIndex: context.marketIndex !== undefined ? context.marketIndex : _liveMarketIndex
    });

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db)
            continue;

        const decision = decisions.get(strategy.id);
        if (!decision)
            continue;

        let scoreResult = scoreResultsMap.get(strategy.id);
        if (!scoreResult)
            continue;

        // Clone to modify safely
        scoreResult = { ...scoreResult };

        if (decision.action === "META_BLOCK") {
            scoreResult = { ...scoreResult, action: "NO_TRADE", reason: decision.reason };
        }

        if (scoreResult.action === "LAG_ARB_ENTRY" && !hbCheck.healthy) {
            scoreResult.action = "NO_TRADE";
            scoreResult.reason = `heartbeat_cooldown_${hbCheck.cooldownRemainingMs}ms`;
        }

        const tickResult = strategyTickSync(strategy.id, db, scoreResult, context, currentBtcPrice);
        results.set(strategy.id, {
            scoreResult,
            tickResult,
            strategy
        });
    }

    return { results, decisions };
}

export function initAllStrategyDbs(): Map<string, StrategyDb> {
    const dbs = new Map<string, StrategyDb>();
    for (const strategy of strategyRegistry.getEnabled()) {
        dbs.set(strategy.id, loadStrategyDb(strategy.id));
    }
    return dbs;
}
