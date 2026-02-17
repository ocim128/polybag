/**
 * Portfolio Meta-Controller
 * 
 * Logic:
 * 1. Collects all strategy candidates for a tick.
 * 2. Applies global filters (Heartbeat, Risk Budget).
 * 3. Resolves conflicts (Disagreement, Priority).
 * 4. Outputs final decisions (Accepted, Blocked).
 */
import { CONFIG } from "../config.js";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, computeMaxDrawdown } from "../utils.js";

export class MetaController {
    /**
     * @param {object} config - Subset of CONFIG.meta or override
     * @param {object} state - Persistent state (cooldowns, etc.)
     */
    constructor(config = {}, state = {}) {
        this.config = {
            enabled: config.enabled ?? false,
            maxNewEntries: config.maxNewEntriesPerMarket ?? 1,
            globalBetPctCap: config.globalBetPctCap ?? 0.03,
            heartbeatMaxMs: config.heartbeatMaxMs ?? 250,
            disagreementBlock: config.disagreementBlock ?? true,
            drawdownCooldown: config.drawdownCooldown ?? { threshold: 0.15, marketsToSkip: 5 }
        };

        this.state = {
            cooldowns: state.cooldowns || {}, // strategies on cooldown until specific market index or time
            ...state
        };
    }

    /**
     * Evaluate candidates and return decisions.
     * 
     * @param {Array<{strategyId: string, result: object, bankroll: number, positions: Array, bankrollHistory: Array}>} candidates
     * @param {object} marketContext - { minutesLeft, heartbeatLatencyMs, marketSlug }
     * @returns {Map<string, {action: string, reason: string|null}>}
     */
    processCandidates(candidates, marketContext) {
        const decisions = new Map();

        // 0. Initialize all as NO_TRADE or Original Action
        candidates.forEach(c => {
            decisions.set(c.strategyId, {
                action: c.result.action,
                reason: c.result.reason,
                original: c.result
            });
        });

        if (!this.config.enabled) return decisions;

        const activeCandidates = candidates.filter(c =>
            c.result.action === "ENTER" || c.result.action === "LAG_ARB_ENTRY"
        );

        if (activeCandidates.length === 0) return decisions;

        // 1. Heartbeat Check
        if (marketContext.heartbeatLatencyMs !== undefined &&
            marketContext.heartbeatLatencyMs > this.config.heartbeatMaxMs) {

            activeCandidates.forEach(c => {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_heartbeat_lag_${marketContext.heartbeatLatencyMs}ms`,
                    original: c.result
                });
            });
            return decisions;
        }

        // 2. Drawdown Cooldown Check
        const eligibleAfterCooldown = [];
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
                } else {
                    // Cooldown expired
                    delete this.state.cooldowns[c.strategyId];
                }
            }

            const currentDd = computeMaxDrawdown(c.bankrollHistory || [c.bankroll]);

            if (currentDd > this.config.drawdownCooldown.threshold) {
                // Trigger cooldown if not already set (or extend it?)
                // If marketIndex is available, sideline for N markets
                // If not (e.g. live mode without index), just block for this tick/market.

                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_drawdown_${(currentDd * 100).toFixed(1)}%`,
                    original: c.result
                });

                if (marketIndex !== null) {
                    // Set cooldown for FUTURE markets
                    // Current market is effectively blocked by logic above.
                    // Start from NEXT market? Yes.
                    // If marketsToSkip=5, we resume at marketIndex + 1 + 5 = marketIndex + 6
                    // So we skip idx+1, idx+2, ..., idx+5.
                    this.state.cooldowns[c.strategyId] = marketIndex + 1 + this.config.drawdownCooldown.marketsToSkip;
                }
            } else {
                eligibleAfterCooldown.push(c);
            }
        }

        if (eligibleAfterCooldown.length === 0) return decisions;

        // 3. Disagreement Check
        const sides = new Set(eligibleAfterCooldown.map(c => c.result.side));
        if (this.config.disagreementBlock && sides.size > 1) {
            eligibleAfterCooldown.forEach(c => {
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: "meta_disagreement_conflict",
                    original: c.result
                });
            });
            return decisions;
        }

        // 4. Global Risk Budget Cap
        // Calculate total exposure of existing open trades across ALL strategies?
        // Requirement: "sum of new bet sizes <= X% bankroll"
        // This is tricky because we don't know the exact global bankroll easily if they are independent.
        // We'll normalize to: Sum of (BetSize / StrategyBankroll) ??
        // Actually, user said: `META_GLOBAL_BET_PCT_CAP` (default 2-3%).
        // Implies: If I have 3 strategies, and one bets 2%, that's fine. If 2 bet 2%, that's 4% -> Block one?
        // But strategies run independently.
        // Let's assume if we select only ONE winner (Max 1 new entry per market), then we only need to check that ONE winner's size vs cap.

        // 5. Priority / Selection
        // Sort eligible candidates
        eligibleAfterCooldown.sort((a, b) => {
            // 1. Adjusted Edge (higher is better)
            const edgeA = a.result.mispricing?.netEdge || 0;
            const edgeB = b.result.mispricing?.netEdge || 0;
            if (Math.abs(edgeA - edgeB) > 0.005) return edgeB - edgeA; // Significant diff

            // 2. Lower Strategy Drawdown (lower is better)
            const ddA = computeMaxDrawdown(a.bankrollHistory || [a.bankroll]);
            const ddB = computeMaxDrawdown(b.bankrollHistory || [b.bankroll]);
            if (Math.abs(ddA - ddB) > 0.01) return ddA - ddB;

            // 3. Trade Frequency (lower is better) - specific tie break
            // We don't have frequency passed in easily. Skip for now or use totalTrades count if available.
            const tradesA = a.stats?.totalTrades || 0;
            const tradesB = b.stats?.totalTrades || 0;
            return tradesA - tradesB;
        });

        // Pick top N
        const winners = eligibleAfterCooldown.slice(0, this.config.maxNewEntries);
        const losers = eligibleAfterCooldown.slice(this.config.maxNewEntries);

        // Block losers
        losers.forEach(c => {
            decisions.set(c.strategyId, {
                action: "META_BLOCK",
                reason: "meta_priority_cutoff",
                original: c.result
            });
        });

        // 4. Global Risk Budget Cap (Aggregated)
        // Calculate Total Portfolio Bankroll (sum of all candidate bankrolls)
        const totalBankroll = candidates.reduce((sum, c) => sum + c.bankroll, 0);
        const globalCapUsd = totalBankroll * this.config.globalBetPctCap;

        // Check winners vs Aggregate Cap
        // We iterate winners (highest priority first) and accumulate bet size.
        // If adding a winner exceeds cap, we block it (and all subsequent lower priority ones).

        let currentTotalBet = 0;
        const acceptedWinners = [];

        for (const c of winners) {
            const betSize = c.result.sizing.betSize || 0;

            // If individual bet is massive (e.g. > global cap itself), it definitely gets blocked/trimmed.
            // Requirement: "block overflow candidates".

            if (currentTotalBet + betSize <= globalCapUsd) {
                currentTotalBet += betSize;
                acceptedWinners.push(c);
            } else {
                // Block this candidate
                decisions.set(c.strategyId, {
                    action: "META_BLOCK",
                    reason: `meta_risk_budget_exhausted (req: $${betSize.toFixed(0)}, rem: $${(globalCapUsd - currentTotalBet).toFixed(0)})`,
                    original: c.result
                });
            }
        }

        // No change needed for acceptedWinners (they keep original ENTER)


        // Log decisions if needed
        this.logDecisions(decisions, marketContext);

        return decisions;
    }

    logDecisions(decisions, context) {
        if (decisions.size === 0) return;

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
        } catch (err) {
            // ignore logging errors
        }
    }
}
