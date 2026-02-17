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
import { strategyRegistry } from "./strategy_interface.js";
import { CONFIG } from "../config.js";
import { MetaController } from "./meta_controller.js";
import { fetchOfficialOutcome } from "../data/polymarket.js";

// ─── Executed Friction (aligned with backtest replay_engine.js) ────────

/**
 * Compute execution friction for the actual entered side from the orderbook.
 * Aligned with backtest replay_engine.js computeExecutedFriction().
 * 
 * Friction = half-spread / mid-price (as a percentage of the bet).
 * This is side-specific: the UP side and DOWN side have different spreads.
 *
 * @param {string} side – "UP" or "DOWN"
 * @param {object} orderbook – { up: { bestBid, bestAsk, spread, bidLiquidity, askLiquidity }, down: {...} }
 * @returns {{ frictionPct: number, frictionDetail: string }}
 */
function computeExecutedFriction(side, orderbook) {
    const book = side === "UP" ? orderbook?.up : orderbook?.down;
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

    // Clamp between 0.5% and 10% to match backtest
    const frictionPct = Math.max(0.005, Math.min(0.10, spreadFriction + impactAdj));

    return {
        frictionPct: Math.round(frictionPct * 10000) / 10000,
        frictionDetail: `spread_${Math.round(spreadFriction * 10000) / 10000}_impact_${Math.round(impactAdj * 10000) / 10000}`
    };
}

function round4(x) {
    return Math.round(x * 10000) / 10000;
}

function round2(x) {
    return Math.round(x * 100) / 100;
}

// Singleton instance for the runner
const _metaController = new MetaController(CONFIG.meta);

// Global state for live market indexing (monotonic counter for cooldowns)
let _liveMarketIndex = 0;
let _lastLiveSlug = null;

const LOGS_DIR = "./logs";

// ─── Per-Strategy File Paths ───────────────────────────────────────────

export function strategyPaths(strategyId) {
    return {
        tradesDb: path.join(LOGS_DIR, `shadow_trades_${strategyId}.json`),
        summary: path.join(LOGS_DIR, `shadow_summary_${strategyId}.json`),
        auditLog: path.join(LOGS_DIR, `decision_audit_${strategyId}.jsonl`)
    };
}

// ─── Per-Strategy Shadow DB ────────────────────────────────────────────

/**
 * Load a strategy's shadow DB. Creates fresh if missing.
 * @param {string} strategyId
 * @returns {{ strategyId: string, bankroll: number, initialBankroll: number, trades: Array, stats: object }}
 */
export function loadStrategyDb(strategyId) {
    ensureDir(LOGS_DIR);
    const dbPath = strategyPaths(strategyId).tradesDb;

    try {
        if (fs.existsSync(dbPath)) {
            const raw = fs.readFileSync(dbPath, "utf8");
            const db = JSON.parse(raw);
            if (!db.trades) db.trades = [];
            if (!db.stats) db.stats = { totalTrades: 0, wins: 0, losses: 0, totalPnl: 0, totalFriction: 0 };
            if (typeof db.bankroll !== 'number' || !Number.isFinite(db.bankroll)) db.bankroll = db.initialBankroll || 1000;
            if (!db.bankrollHistory) db.bankrollHistory = [db.bankroll];
            db.strategyId = strategyId;
            return db;
        }
    } catch {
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

/**
 * Save a strategy's shadow DB.
 * @param {string} strategyId
 * @param {object} db
 */
export function saveStrategyDb(strategyId, db) {
    ensureDir(LOGS_DIR);
    const dbPath = strategyPaths(strategyId).tradesDb;
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), "utf8");
}

// ─── Per-Strategy Virtual Trade ────────────────────────────────────────

export function placeStrategyTrade(strategyId, db, scoreResult, context) {
    const tradeId = `shadow_${strategyId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const side = scoreResult.side;
    const betSize = scoreResult.sizing.betSize;
    const entryPrice = side === "UP"
        ? scoreResult.inputs.marketUp
        : scoreResult.inputs.marketDown;

    // Use executed friction model aligned with backtest (orderbook-based)
    const orderbook = scoreResult.inputs?.orderbook || context?.orderbook;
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
        strikePrice: scoreResult.inputs.strikePrice,
        currentPrice: scoreResult.inputs.currentPrice,
        minutesLeft: scoreResult.inputs.minutesLeft,
        fairUp: scoreResult.fairValue.fairUp,
        fairDown: scoreResult.fairValue.fairDown,
        marketUp: scoreResult.inputs.marketUp,
        marketDown: scoreResult.inputs.marketDown,
        volRegime: scoreResult.volatility.regime,
        sigma: scoreResult.inputs.sigma,
        rawEdge: scoreResult.mispricing.rawEdge,
        netEdge: scoreResult.mispricing.netEdge,
        slippage: scoreResult.mispricing.slippage,
        // Aligned friction model: executed friction from orderbook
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
        settlementPrice: null,
        resolvedOutcome: null,
        settlementMethod: null,
        outcome: null,
        pnl: null,
        pnlAfterFriction: null
    };

    db.trades.push(trade);
    db.stats.totalTrades += 1;
    saveStrategyDb(strategyId, db);

    return { tradeId, side, betSize, entryPrice };
}

// ─── Settlement Configuration ──────────────────────────────────────────

const SETTLEMENT_GRACE_PERIOD_MS = 10 * 60 * 1000; // 10 minutes after settlementMs

// ─── Per-Strategy Settlement (Official Outcome Aware) ───────────────────

/**
 * Settle trades using official market outcome when available.
 * 
 * Settlement priority:
 * 1. Official resolved outcome from Gamma API (if available)
 * 2. Wait during grace period (up to 10 min after settlementMs)
 * 3. Fallback to spot-based settlement after grace period
 * 
 * @param {string} strategyId 
 * @param {object} db 
 * @param {number} currentBtcPrice - Current BTC price (for spot fallback)
 * @param {object} opts 
 * @param {boolean} opts.useOfficialOutcome - Whether to try official outcome lookup
 * @returns {Promise<Array>} settled trades
 */
export async function settleStrategyTrades(strategyId, db, currentBtcPrice, { useOfficialOutcome = true } = {}) {
    const now = Date.now();
    const settled = [];

    for (const trade of db.trades) {
        if (trade.settled) continue;
        if (!trade.settlementMs) continue;

        // Check if settlement time has passed
        const isDue = now >= trade.settlementMs;
        const gracePeriodEnd = trade.settlementMs + SETTLEMENT_GRACE_PERIOD_MS;
        const inGracePeriod = now >= trade.settlementMs && now < gracePeriodEnd;
        const afterGracePeriod = now >= gracePeriodEnd;

        if (!isDue) continue; // Not time yet

        let won = null;
        let settlementMethod = null;
        let resolvedOutcome = null;

        // Try official outcome first (if within grace period or after)
        if (useOfficialOutcome) {
            try {
                const official = await fetchOfficialOutcome(trade.marketSlug);
                if (official.resolved && official.outcome) {
                    won = trade.side === official.outcome;
                    settlementMethod = "official_outcome";
                    resolvedOutcome = official.outcome;
                }
            } catch (err) {
                console.log(`[SETTLE] Failed to fetch official outcome for ${trade.marketSlug}: ${err.message}`);
            }
        }

        // If no official outcome yet and still in grace period, skip (wait for it)
        if (won === null && inGracePeriod) {
            continue; // Wait for official outcome
        }

        // Fallback to spot-based settlement (after grace period or if official lookup failed)
        if (won === null) {
            const priceAboveStrike = currentBtcPrice > trade.strikePrice;
            const correctSide = priceAboveStrike ? "UP" : "DOWN";
            won = trade.side === correctSide;
            settlementMethod = afterGracePeriod ? "spot_fallback_timeout" : "spot_fallback";
            resolvedOutcome = correctSide;
        }

        // Execute settlement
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
        db.stats.totalFriction = round2(db.stats.totalFriction + trade.frictionLoss);

        if (won) {
            db.stats.wins += 1;
        } else {
            db.stats.losses += 1;
        }
        db.stats.totalPnl = round2(db.stats.totalPnl + trade.pnlAfterFriction);

        settled.push(trade);
    }

    if (settled.length > 0) {
        saveStrategyDb(strategyId, db);
        writeStrategySummary(strategyId, db);
    }

    return settled;
}

/**
 * Synchronous version of settlement (for backward compatibility).
 * Uses spot-based settlement only.
 * @deprecated Use settleStrategyTrades async version instead
 */
export function settleStrategyTradesSync(strategyId, db, currentBtcPrice) {
    const now = Date.now();
    const settled = [];

    for (const trade of db.trades) {
        if (trade.settled) continue;
        if (!trade.settlementMs || now < trade.settlementMs) continue;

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
        db.stats.totalFriction = round2(db.stats.totalFriction + trade.frictionLoss);

        if (won) {
            db.stats.wins += 1;
        } else {
            db.stats.losses += 1;
        }
        db.stats.totalPnl = round2(db.stats.totalPnl + trade.pnlAfterFriction);

        settled.push(trade);
    }

    if (settled.length > 0) {
        saveStrategyDb(strategyId, db);
        writeStrategySummary(strategyId, db);
    }

    return settled;
}

// ─── Per-Strategy Summary ──────────────────────────────────────────────

function writeStrategySummary(strategyId, db) {
    const winRate = db.stats.totalTrades > 0
        ? (db.stats.wins / db.stats.totalTrades * 100).toFixed(1) + "%"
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
        totalTrades: db.stats.totalTrades,
        wins: db.stats.wins,
        losses: db.stats.losses,
        winRate,
        totalPnl: db.stats.totalPnl,
        totalFrictionPaid: db.stats.totalFriction,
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

// ─── Per-Strategy Decision Audit ───────────────────────────────────────

// Per-strategy throttle state
const _throttleState = new Map();

export function appendStrategyAudit(strategyId, scoreResult, context, db = null) {
    const AUDIT_CHANGE_THRESHOLD = 0.0005;
    const AUDIT_HEARTBEAT_MS = 30_000;

    if (!_throttleState.has(strategyId)) {
        _throttleState.set(strategyId, { lastTs: 0, lastFairUp: null, lastMarketUp: null });
    }
    const state = _throttleState.get(strategyId);

    const now = Date.now();
    const currentFairUp = scoreResult.fairValue?.fairUp ?? null;
    const currentMarketUp = scoreResult.inputs?.marketUp ?? null;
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

    const entry = {
        ts: new Date().toISOString(),
        epochMs: Date.now(),
        strategyId,

        marketSlug: context.marketSlug || "unknown",
        minutesLeft: scoreResult.inputs.minutesLeft,

        currentPrice: scoreResult.inputs.currentPrice,
        strikePrice: scoreResult.inputs.strikePrice,
        distanceToStrike: scoreResult.inputs.currentPrice && scoreResult.inputs.strikePrice
            ? Number(((scoreResult.inputs.currentPrice - scoreResult.inputs.strikePrice) / scoreResult.inputs.strikePrice * 100).toFixed(4))
            : null,

        fairUp: Number(scoreResult.fairValue.fairUp.toFixed(4)),
        fairDown: Number(scoreResult.fairValue.fairDown.toFixed(4)),

        marketUp: scoreResult.inputs.marketUp,
        marketDown: scoreResult.inputs.marketDown,

        volRegime: scoreResult.volatility.regime,
        sigma: Number((scoreResult.inputs.sigma || 0).toFixed(6)),
        sigmaWindow: scoreResult.volatility.sigmaWindow,

        side: scoreResult.mispricing.side,
        rawEdgePct: Number((scoreResult.mispricing.rawEdge * 100).toFixed(2)),
        netEdgePct: Number((scoreResult.mispricing.netEdge * 100).toFixed(2)),

        slippagePct: Number((scoreResult.mispricing.slippage * 100).toFixed(3)),
        // Use executed friction from scoreResult if available (aligned with backtest)
        frictionPct: Number(((scoreResult.mispricing.executedFrictionPct ?? scoreResult.mispricing.friction) * 100).toFixed(3)),
        frictionLossUsd: Number(((scoreResult.mispricing.executedFrictionLoss ?? scoreResult.mispricing.friction * (scoreResult.sizing.betSize || 0))).toFixed(4)),

        lagArbStale: scoreResult.lagArb.isStale,
        lagBinanceMovePct: Number((scoreResult.lagArb.binanceMovePct * 100).toFixed(3)),
        lagBookMovePct: Number((scoreResult.lagArb.bookMovePct * 100).toFixed(4)),
        lagLatencyMs: scoreResult.lagArb.latencyMs,

        isToxic: scoreResult.toxic.isToxic,
        toxicReason: scoreResult.toxic.upToxic.reason || scoreResult.toxic.downToxic.reason || null,

        polyImbalanceUp: scoreResult.bookImbalance?.upImbalance != null
            ? Number(scoreResult.bookImbalance.upImbalance.toFixed(3)) : null,
        polyImbalanceDown: scoreResult.bookImbalance?.downImbalance != null
            ? Number(scoreResult.bookImbalance.downImbalance.toFixed(3)) : null,
        polyImbalanceCombined: scoreResult.bookImbalance?.combinedImbalance != null
            ? Number(scoreResult.bookImbalance.combinedImbalance.toFixed(4)) : null,
        polyImbalanceSignal: scoreResult.bookImbalance?.signal ?? null,

        isDivergent: scoreResult.divergence?.isDivergent ?? false,
        divergenceMathSays: scoreResult.divergence?.mathSays ?? null,
        divergenceFlowSays: scoreResult.divergence?.flowSays ?? null,

        highGammaRisk: scoreResult.gammaZone?.highGammaRisk ?? false,
        adjustedFrictionPct: scoreResult.gammaZone?.adjustedFriction != null
            ? Number((scoreResult.gammaZone.adjustedFriction * 100).toFixed(3)) : null,
        adjustedNetEdgePct: scoreResult.gammaZone?.adjustedNetEdge != null
            ? Number((scoreResult.gammaZone.adjustedNetEdge * 100).toFixed(2)) : null,

        kellyFraction: Number((scoreResult.sizing.kellyFraction * 100).toFixed(3)),
        betSizeUsd: scoreResult.sizing.betSize,
        ev: Number((scoreResult.sizing.ev * 100).toFixed(3)),

        action: scoreResult.action,
        rejectionReason: scoreResult.action === "NO_TRADE" || scoreResult.action === "PAUSE"
            ? scoreResult.reason
            : null,

        cumulativePnl: db?.stats?.totalPnl ?? null,
        cumulativeBankroll: db?.bankroll ?? null,
        cumulativeWins: db?.stats?.wins ?? null,
        cumulativeLosses: db?.stats?.losses ?? null,
        cumulativeFriction: db?.stats?.totalFriction ?? null,

        heartbeatLatencyMs: context.heartbeatLatencyMs ?? null,
        heartbeatHealthy: context.heartbeatHealthy ?? null
    };

    ensureDir(LOGS_DIR);
    try {
        fs.appendFileSync(strategyPaths(strategyId).auditLog, JSON.stringify(entry) + "\n", "utf8");
    } catch {
        // silent fail
    }
}

// ─── Strategy Tick (per-strategy shadow cycle) ─────────────────────────

export async function strategyTick(strategyId, db, scoreResult, context, currentBtcPrice) {
    // 1. Audit
    appendStrategyAudit(strategyId, scoreResult, context, db);

    // 2. Settle (async - uses official outcome when available)
    const settled = await settleStrategyTrades(strategyId, db, currentBtcPrice, {
        useOfficialOutcome: true
    });

    // 3. Place virtual trade if ENTER or LAG_ARB_ENTRY
    let traded = false;
    let tradeInfo = null;

    if (scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY") {
        const alreadyIn = db.trades.some(
            (t) => !t.settled && t.marketSlug === context.marketSlug
        );

        if (!alreadyIn && scoreResult.sizing.betSize > 0) {
            tradeInfo = placeStrategyTrade(strategyId, db, scoreResult, context);
            traded = true;
        }
    }

    // 4. Summary line
    const openCount = db.trades.filter((t) => !t.settled).length;
    const summary = [
        `🔮 [${strategyId}] Bankroll: $${db.bankroll.toFixed(2)}`,
        `| PnL: $${db.stats.totalPnl.toFixed(2)}`,
        `| W/L: ${db.stats.wins}/${db.stats.losses}`,
        `| Open: ${openCount}`,
        traded ? `| ⚡ VIRTUAL ${tradeInfo.side} $${tradeInfo.betSize}` : "",
        settled.length ? `| ✅ Settled ${settled.length}` : ""
    ].filter(Boolean).join(" ");

    return { traded, settled, tradeInfo, summary };
}

/**
 * Synchronous version of strategyTick (backward compatibility).
 * Uses spot-based settlement only.
 * @deprecated Use strategyTick async version instead
 */
export function strategyTickSync(strategyId, db, scoreResult, context, currentBtcPrice) {
    // 1. Audit
    appendStrategyAudit(strategyId, scoreResult, context, db);

    // 2. Settle (sync - spot based only)
    const settled = settleStrategyTradesSync(strategyId, db, currentBtcPrice);

    // 3. Place virtual trade if ENTER or LAG_ARB_ENTRY
    let traded = false;
    let tradeInfo = null;

    if (scoreResult.action === "ENTER" || scoreResult.action === "LAG_ARB_ENTRY") {
        const alreadyIn = db.trades.some(
            (t) => !t.settled && t.marketSlug === context.marketSlug
        );

        if (!alreadyIn && scoreResult.sizing.betSize > 0) {
            tradeInfo = placeStrategyTrade(strategyId, db, scoreResult, context);
            traded = true;
        }
    }

    // 4. Summary line
    const openCount = db.trades.filter((t) => !t.settled).length;
    const summary = [
        `🔮 [${strategyId}] Bankroll: $${db.bankroll.toFixed(2)}`,
        `| PnL: $${db.stats.totalPnl.toFixed(2)}`,
        `| W/L: ${db.stats.wins}/${db.stats.losses}`,
        `| Open: ${openCount}`,
        traded ? `| ⚡ VIRTUAL ${tradeInfo.side} $${tradeInfo.betSize}` : "",
        settled.length ? `| ✅ Settled ${settled.length}` : ""
    ].filter(Boolean).join(" ");

    return { traded, settled, tradeInfo, summary };
}

// ─── Multi-Strategy Runner ─────────────────────────────────────────────

/**
 * Run all enabled strategies on the same market snapshot.
 *
 * @param {Map<string, object>} strategyDbs – Map of strategyId → shadow DB
 * @param {object} snapshot    – market data snapshot
 * @param {object} context     – { marketSlug, settlementMs, ... }
 * @param {number} currentBtcPrice
 * @param {object} hbCheck     – heartbeat check result
 * @returns {Promise<{results: Map<string, object>, decisions: Map}>} results per strategy
 */
export async function runAllStrategies(strategyDbs, snapshot, context, currentBtcPrice, hbCheck) {
    const results = new Map();
    const strategies = strategyRegistry.getEnabled();

    // 1. Collect candidates
    const candidates = [];
    const stratSnapshots = new Map(); // Store snapshot to reuse

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db) continue;

        // Use strategy's OWN bankroll for evaluation
        const stratSnapshot = { ...snapshot, bankroll: db.bankroll };
        stratSnapshots.set(strategy.id, stratSnapshot);

        try {
            const scoreResult = strategy.evaluate(stratSnapshot);
            candidates.push({
                strategyId: strategy.id,
                result: scoreResult,
                bankroll: db.bankroll,
                bankrollHistory: db.bankrollHistory || [db.bankroll],
                stats: db.stats
            });
        } catch (err) {
            console.error(`[Meta] Error evaluating ${strategy.id}:`, err);
        }
    }

    // 2. Process via MetaController
    // Monitor market change for monotonic index
    if (context.marketSlug && context.marketSlug !== _lastLiveSlug) {
        _liveMarketIndex++;
        _lastLiveSlug = context.marketSlug;

        // Push bankroll to history for all DBs when market changes
        for (const db of strategyDbs.values()) {
            if (!db.bankrollHistory) db.bankrollHistory = [db.bankroll];
            db.bankrollHistory.push(db.bankroll);
            if (db.bankrollHistory.length > 500) db.bankrollHistory.shift(); // Keep last 500 (~5 days)
            saveStrategyDb(db.strategyId, db);
        }
    }

    const decisions = _metaController.processCandidates(candidates, {
        marketSlug: context.marketSlug,
        minutesLeft: snapshot.minutesLeft,
        heartbeatLatencyMs: context.heartbeatLatencyMs,
        marketIndex: context.marketIndex !== undefined ? context.marketIndex : _liveMarketIndex
    });

    // 3. Execute decisions (async - for official outcome settlement)
    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db) continue;

        const decision = decisions.get(strategy.id);
        if (!decision) continue; // Should not happen if evaluate worked

        // Safety check: MetaController usually guarantees original, but be safe
        let scoreResult = decision.original || { ...candidates.find(c => c.strategyId === strategy.id).result };

        // Apply Meta Override if any
        if (decision.action === "META_BLOCK") {
            // Create a local copy to avoid mutating the original decision payload
            scoreResult = { ...scoreResult, action: "NO_TRADE", reason: decision.reason };
        }

        // Override LAG_ARB if heartbeat says our feed is lagging (Legacy check, Meta handles it too now but keep for safety)
        if (scoreResult.action === "LAG_ARB_ENTRY" && !hbCheck.healthy) {
            scoreResult.action = "NO_TRADE";
            scoreResult.reason = `heartbeat_cooldown_${hbCheck.cooldownRemainingMs}ms`;
        }

        // Run shadow tick for this strategy (async for official outcome settlement)
        const tickResult = await strategyTick(strategy.id, db, scoreResult, context, currentBtcPrice);

        results.set(strategy.id, {
            scoreResult,
            tickResult,
            strategy
        });
    }

    return { results, decisions };
}

/**
 * Synchronous version of runAllStrategies (backward compatibility).
 * Uses spot-based settlement only.
 * @deprecated Use runAllStrategies async version instead
 */
export function runAllStrategiesSync(strategyDbs, snapshot, context, currentBtcPrice, hbCheck) {
    const results = new Map();
    const strategies = strategyRegistry.getEnabled();

    // 1. Collect candidates
    const candidates = [];
    const stratSnapshots = new Map();

    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db) continue;

        const stratSnapshot = { ...snapshot, bankroll: db.bankroll };
        stratSnapshots.set(strategy.id, stratSnapshot);

        try {
            const scoreResult = strategy.evaluate(stratSnapshot);
            candidates.push({
                strategyId: strategy.id,
                result: scoreResult,
                bankroll: db.bankroll,
                bankrollHistory: db.bankrollHistory || [db.bankroll],
                stats: db.stats
            });
        } catch (err) {
            console.error(`[Meta] Error evaluating ${strategy.id}:`, err);
        }
    }

    // 2. Process via MetaController
    if (context.marketSlug && context.marketSlug !== _lastLiveSlug) {
        _liveMarketIndex++;
        _lastLiveSlug = context.marketSlug;

        for (const db of strategyDbs.values()) {
            if (!db.bankrollHistory) db.bankrollHistory = [db.bankroll];
            db.bankrollHistory.push(db.bankroll);
            if (db.bankrollHistory.length > 500) db.bankrollHistory.shift();
            saveStrategyDb(db.strategyId, db);
        }
    }

    const decisions = _metaController.processCandidates(candidates, {
        marketSlug: context.marketSlug,
        minutesLeft: snapshot.minutesLeft,
        heartbeatLatencyMs: context.heartbeatLatencyMs,
        marketIndex: context.marketIndex !== undefined ? context.marketIndex : _liveMarketIndex
    });

    // 3. Execute decisions (sync)
    for (const strategy of strategies) {
        const db = strategyDbs.get(strategy.id);
        if (!db) continue;

        const decision = decisions.get(strategy.id);
        if (!decision) continue;

        let scoreResult = decision.original || { ...candidates.find(c => c.strategyId === strategy.id).result };

        if (decision.action === "META_BLOCK") {
            scoreResult = { ...scoreResult, action: "NO_TRADE", reason: decision.reason };
        }

        if (scoreResult.action === "LAG_ARB_ENTRY" && !hbCheck.healthy) {
            scoreResult.action = "NO_TRADE";
            scoreResult.reason = `heartbeat_cooldown_${hbCheck.cooldownRemainingMs}ms`;
        }

        // Sync tick
        const tickResult = strategyTickSync(strategy.id, db, scoreResult, context, currentBtcPrice);

        results.set(strategy.id, {
            scoreResult,
            tickResult,
            strategy
        });
    }

    return { results, decisions };
}

/**
 * Initialize all strategy DBs.
 * @returns {Map<string, object>}
 */
export function initAllStrategyDbs() {
    const dbs = new Map();
    for (const strategy of strategyRegistry.getEnabled()) {
        dbs.set(strategy.id, loadStrategyDb(strategy.id));
    }
    return dbs;
}
