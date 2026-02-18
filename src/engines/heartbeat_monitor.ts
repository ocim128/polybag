/**
 * Heartbeat Monitor — Cross-Exchange Latency Guard
 *
 * Monitors the delay between Binance WebSocket tick timestamps and local
 * system clock. If the gap exceeds LATENCY_THRESHOLD_MS (200ms), the bot
 * enters COOLDOWN for COOLDOWN_DURATION_MS (60s).
 *
 * Rationale: We cannot perform Lag-Arb if our own data feed is lagging.
 * A stale Binance feed means we'd be trading on stale data, which flips
 * the speed asymmetry against us.
 */

// ─── Constants ───────────────────────────────────────────────────────

const LATENCY_THRESHOLD_MS = 200; // 200ms max acceptable delay
const COOLDOWN_DURATION_MS = 60_000; // 60 seconds cooldown
const HEARTBEAT_HISTORY_SIZE = 30; // keep last 30 measurements

// ─── Interfaces ──────────────────────────────────────────────────────

export interface HeartbeatTick {
    ts: number | null;
    price: number | null;
}

export interface HeartbeatResult {
    healthy: boolean;
    latencyMs: number | null;
    inCooldown: boolean;
    cooldownRemainingMs: number;
}

export interface HeartbeatStats {
    avgMs: number;
    maxMs: number;
    minMs: number;
    samples: number;
}

export interface HeartbeatMonitor {
    check(tick: HeartbeatTick | null): HeartbeatResult;
    stats(): HeartbeatStats;
    lagArbSafe(): boolean;
}

interface HistoryEntry {
    ts: number;
    latencyMs: number;
}

// ─── Heartbeat Monitor Factory ───────────────────────────────────────

/**
 * Create a new heartbeat monitor instance.
 * @returns Heartbeat monitor with check, stats, and lagArbSafe methods
 */
export function createHeartbeatMonitor(): HeartbeatMonitor {
    let cooldownUntil = 0;
    const history: HistoryEntry[] = [];

    return {
        /**
         * Record a heartbeat from the Binance WS tick.
         * Call this every poll cycle with the latest tick.
         */
        check(tick: HeartbeatTick | null): HeartbeatResult {
            const now = Date.now();

            // If no tick yet, consider unhealthy but don't trigger cooldown
            if (!tick || tick.ts === null || tick.price === null) {
                return {
                    healthy: false,
                    latencyMs: null,
                    inCooldown: now < cooldownUntil,
                    cooldownRemainingMs: Math.max(0, cooldownUntil - now)
                };
            }

            const latencyMs = now - tick.ts;

            // Record in history
            history.push({ ts: now, latencyMs });
            if (history.length > HEARTBEAT_HISTORY_SIZE)
                history.shift();

            // Check if currently in cooldown
            if (now < cooldownUntil) {
                return {
                    healthy: false,
                    latencyMs,
                    inCooldown: true,
                    cooldownRemainingMs: Math.max(0, cooldownUntil - now)
                };
            }

            // Check latency threshold
            if (latencyMs > LATENCY_THRESHOLD_MS) {
                cooldownUntil = now + COOLDOWN_DURATION_MS;
                return {
                    healthy: false,
                    latencyMs,
                    inCooldown: true,
                    cooldownRemainingMs: COOLDOWN_DURATION_MS
                };
            }

            return {
                healthy: true,
                latencyMs,
                inCooldown: false,
                cooldownRemainingMs: 0
            };
        },

        /**
         * Get recent latency statistics.
         */
        stats(): HeartbeatStats {
            if (history.length === 0)
                return { avgMs: 0, maxMs: 0, minMs: 0, samples: 0 };

            const latencies = history.map((h) => h.latencyMs);
            return {
                avgMs: Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length),
                maxMs: Math.max(...latencies),
                minMs: Math.min(...latencies),
                samples: latencies.length
            };
        },

        /**
         * Check if lag-arb is safe to execute right now.
         * Lag-arb requires sub-200ms latency AND no active cooldown.
         */
        lagArbSafe(): boolean {
            const now = Date.now();
            if (now < cooldownUntil)
                return false;

            if (history.length === 0)
                return false;

            const lastLatency = history[history.length - 1].latencyMs;
            return lastLatency <= LATENCY_THRESHOLD_MS;
        }
    };
}
