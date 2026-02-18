/**
 * Portfolio Meta-Controller
 *
 * Logic:
 * 1. Collects all strategy candidates for a tick.
 * 2. Applies global filters (Heartbeat, Risk Budget).
 * 3. Resolves conflicts (Disagreement, Priority).
 * 4. Outputs final decisions (Accepted, Blocked).
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir, computeMaxDrawdown } from "../utils.js";
import { StrategyResult } from "./strategy_interface.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface MetaConfig {
    enabled: boolean;
    maxNewEntries: number;
    globalBetPctCap: number;
    heartbeatMaxMs: number;
    disagreementBlock: boolean;
    drawdownCooldown: {
        threshold: number;
        marketsToSkip: number;
    };
    consensusThreshold?: number; // Optional, preserved from config loader
}

export interface MetaState {
    cooldowns: Record<string, number>; // strategyId -> resumeMarketIndex
    [key: string]: any;
}

export interface StrategyCandidate {
    strategyId: string;
    result: StrategyResult;
    bankroll: number;
    bankrollHistory?: number[]; // For drawdown calculation
    stats?: {
        totalTrades: number;
        [key: string]: any;
    };
}

export interface MetaDecision {
    action: string; // "ENTER", "NO_TRADE", "META_BLOCK", etc.
    reason: string;
    original: StrategyResult;
}

export interface MarketContext {
    marketSlug: string;
    marketIndex?: number;
    heartbeatLatencyMs?: number;
    [key: string]: any;
}

// ─── Meta Controller Class ───────────────────────────────────────────

export class MetaController {
    public config: MetaConfig;
    public state: MetaState;

    /**
     * @param config - Subset of CONFIG.meta or override
     * @param state - Persistent state (cooldowns, etc.)
     */
    constructor(config: Partial<MetaConfig> & { maxNewEntriesPerMarket?: number } = {}, state: Partial<MetaState> = {}) {
        this.config = {
            enabled: config.enabled ?? false,
            // Prioritize legacy key maxNewEntriesPerMarket, then new key maxNewEntries, then default
            maxNewEntries: config.maxNewEntriesPerMarket ?? config.maxNewEntries ?? 1,
            globalBetPctCap: config.globalBetPctCap ?? 0.03,
            heartbeatMaxMs: config.heartbeatMaxMs ?? 250,
            disagreementBlock: config.disagreementBlock ?? true,
            drawdownCooldown: config.drawdownCooldown ?? { threshold: 0.15, marketsToSkip: 5 }
        };

        this.state = {
            cooldowns: state.cooldowns || {},
            ...state
        };
    }

    /**
     * Evaluate candidates and return decisions.
     *
     * @param candidates - Array of strategy candidates
     * @param marketContext - Market context info
     * @returns Map of strategy ID to decision
     */
    processCandidates(candidates: StrategyCandidate[], marketContext: MarketContext): Map<string, MetaDecision> {
        const decisions = new Map<string, MetaDecision>();

        // 0. Initialize all as NO_TRADE or Original Action
        candidates.forEach((c) => {
            decisions.set(c.strategyId, {
                action: c.result.action,
                reason: c.result.reason,
                original: c.result
            });
        });

        if (!this.config.enabled)
            return decisions;

        const activeCandidates = candidates.filter((c) => c.result.action === "ENTER" || c.result.action === "LAG_ARB_ENTRY");
        if (activeCandidates.length === 0)
            return decisions;

        // 1. Heartbeat Check
        if (marketContext.heartbeatLatencyMs !== undefined &&
            marketContext.heartbeatLatencyMs > this.config.heartbeatMaxMs) {
            activeCandidates.forEach((c) => {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_heartbeat_lag_${marketContext.heartbeatLatencyMs}ms`,
                    original: c.result
                });
            });
            return decisions;
        }

        // 2. Drawdown Cooldown Check
        const eligibleAfterCooldown: StrategyCandidate[] = [];
        const marketIndex = marketContext.marketIndex !== undefined ? marketContext.marketIndex : null;

        for (const c of activeCandidates) {
            // Check established cooldowns
            if (marketIndex !== null && this.state.cooldowns[c.strategyId]) {
                const cooldownEnd = this.state.cooldowns[c.strategyId];
                if (marketIndex < cooldownEnd) {
                    decisions.set(c.strategyId, {
                        action: "META_BLOCK",
                        reason: `meta_sidelined_until_idx_${cooldownEnd}`,
                        original: c.result
                    });
                    continue;
                }
                else {
                    // Cooldown expired
                    delete this.state.cooldowns[c.strategyId];
                }
            }

            const currentDd = computeMaxDrawdown(c.bankrollHistory || [c.bankroll]);

            if (currentDd > this.config.drawdownCooldown.threshold) {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_drawdown_${(currentDd * 100).toFixed(1)}%`,
                    original: c.result
                });

                if (marketIndex !== null) {
                    this.state.cooldowns[c.strategyId] = marketIndex + 1 + this.config.drawdownCooldown.marketsToSkip;
                }
            }
            else {
                eligibleAfterCooldown.push(c);
            }
        }

        if (eligibleAfterCooldown.length === 0)
            return decisions;

        // 3. Disagreement Check
        const sides = new Set(eligibleAfterCooldown.map((c) => c.result.side));
        if (this.config.disagreementBlock && sides.size > 1) {
            eligibleAfterCooldown.forEach((c) => {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: "meta_disagreement_conflict",
                    original: c.result
                });
            });
            return decisions;
        }

        // 5. Priority / Selection
        eligibleAfterCooldown.sort((a, b) => {
            // 1. Adjusted Edge (higher is better)
            const edgeA = a.result.mispricing?.netEdge || 0;
            const edgeB = b.result.mispricing?.netEdge || 0;
            if (Math.abs(edgeA - edgeB) > 0.005)
                return edgeB - edgeA;

            // 2. Lower Strategy Drawdown (lower is better)
            const ddA = computeMaxDrawdown(a.bankrollHistory || [a.bankroll]);
            const ddB = computeMaxDrawdown(b.bankrollHistory || [b.bankroll]);
            if (Math.abs(ddA - ddB) > 0.01)
                return ddA - ddB;

            // 3. Trade Frequency (lower is better)
            const tradesA = a.stats?.totalTrades || 0;
            const tradesB = b.stats?.totalTrades || 0;
            return tradesA - tradesB;
        });

        // Pick top N
        const winners = eligibleAfterCooldown.slice(0, this.config.maxNewEntries);
        const losers = eligibleAfterCooldown.slice(this.config.maxNewEntries);

        // Block losers
        losers.forEach((c) => {
            decisions.set(c.strategyId, {
                action: "META_BLOCK",
                reason: "meta_priority_cutoff",
                original: c.result
            });
        });

        // 4. Global Risk Budget Cap (Aggregated)
        const totalBankroll = candidates.reduce((sum, c) => sum + c.bankroll, 0);
        const globalCapUsd = totalBankroll * this.config.globalBetPctCap;
        let currentTotalBet = 0;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const acceptedWinners: StrategyCandidate[] = [];

        for (const c of winners) {
            const betSize = c.result.sizing?.betSize || 0;

            if (currentTotalBet + betSize <= globalCapUsd) {
                currentTotalBet += betSize;
                acceptedWinners.push(c);
            }
            else {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_risk_budget_exhausted (req: $${betSize.toFixed(0)}, rem: $${(globalCapUsd - currentTotalBet).toFixed(0)})`,
                    original: c.result
                });
            }
        }

        this.logDecisions(decisions, marketContext);
        return decisions;
    }

    private logDecisions(decisions: Map<string, MetaDecision>, context: MarketContext): void {
        if (decisions.size === 0)
            return;

        try {
            ensureDir("./logs");
            const logPath = path.join("./logs", "meta_decisions.jsonl");

            const entry = {
                ts: new Date().toISOString(),
                market: context.marketSlug,
                marketIndex: context.marketIndex,
                decisions: Object.fromEntries(
                    Array.from(decisions.entries()).map(([k, v]) => [k, {
                        action: v.action,
                        reason: v.reason,
                        originalAction: v.original?.action || "UNKNOWN",
                        originalReason: v.original?.reason || null
                    }])
                )
            };

            fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
        }
        catch {
            // ignore logging errors
        }
    }
}
