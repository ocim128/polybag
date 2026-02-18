/**
 * Strategy Interface & Registry
 *
 * Provides a pluggable strategy system for champion-challenger shadow testing.
 * Each strategy must implement:
 *   - id:          unique string identifier (e.g. "v1_baseline")
 *   - name:        human-readable name
 *   - description: brief description
 *   - evaluate(snapshot) → scoreResult  (same shape as executionAwareScore output)
 *
 * The registry tracks all registered strategies and which are enabled.
 */

// ─── Interfaces ──────────────────────────────────────────────────────

export interface StrategyResult {
    action: "ENTER" | "NO_TRADE" | "PAUSE" | "LAG_ARB_ENTRY";
    side: "UP" | "DOWN" | null;
    reason: string;

    // Core components
    volatility?: any;
    fairValue?: any;
    mispricing?: any;
    lagArb?: any;
    strikeZone?: any;
    bookImbalance?: any;
    divergence?: any;
    gammaZone?: any;
    toxic?: any;
    sizing?: any;
    inputs?: any;

    [key: string]: any; // Allow extensibility for new strategy outputs
}

export interface StrategyConstructor {
    new(options?: any): Strategy;
    prototype: Strategy;
}

export interface StrategyInfo {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    active: boolean;
}

// ─── Strategy Base Class ───────────────────────────────────────────────

export class Strategy {
    public readonly id: string;
    public readonly name: string;
    public readonly description: string;

    /**
     * @param opts - Strategy options
     */
    constructor({ id, name, description }: { id: string; name?: string; description?: string }) {
        if (!id)
            throw new Error("Strategy requires an id");

        this.id = id;
        this.name = name || id;
        this.description = description || "";
    }

    /**
     * Evaluate a market snapshot and produce a scoring verdict.
     * Must return the same shape as executionAwareScore().
     *
     * @param snapshot - Market data snapshot (prices, candles, orderbook, etc.)
     * @returns scoreResult - { action, side, reason, fairValue, mispricing, sizing, ... }
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    evaluate(_snapshot: any): StrategyResult {
        throw new Error(`Strategy "${this.id}" must implement evaluate()`);
    }
}

// ─── Strategy Registry ─────────────────────────────────────────────────

class StrategyRegistry {
    private _strategies: Map<string, Strategy> = new Map();
    private _enabled: Set<string> = new Set();
    private _activeId: string | null = null;

    /**
     * Register a strategy.
     * @param strategy - Strategy instance to register
     * @param enabled - Whether to enable it immediately (default: true)
     */
    register(strategy: Strategy, enabled: boolean = true): void {
        if (!(strategy instanceof Strategy)) {
            throw new Error("Must register a Strategy instance");
        }
        if (this._strategies.has(strategy.id)) {
            throw new Error(`Strategy "${strategy.id}" already registered`);
        }
        this._strategies.set(strategy.id, strategy);
        if (enabled)
            this._enabled.add(strategy.id);
    }

    /**
     * Get a strategy by ID.
     * @param id - Strategy identifier
     * @returns Strategy instance or null
     */
    get(id: string): Strategy | null {
        return this._strategies.get(id) || null;
    }

    /**
     * Enable a strategy.
     * @param id - Strategy identifier
     */
    enable(id: string): void {
        if (!this._strategies.has(id))
            throw new Error(`Unknown strategy: ${id}`);
        this._enabled.add(id);
    }

    /**
     * Disable a strategy.
     * @param id - Strategy identifier
     */
    disable(id: string): void {
        this._enabled.delete(id);
    }

    /**
     * Check if a strategy is enabled.
     * @param id - Strategy identifier
     * @returns True if enabled
     */
    isEnabled(id: string): boolean {
        return this._enabled.has(id);
    }

    /**
     * Set the "active" strategy for display purposes.
     * If id is unknown or disabled, falls back safely without throwing.
     * @param id - Strategy identifier
     * @returns The resolved active ID
     */
    setActive(id: string): string | null {
        // Happy path: requested ID is registered and enabled
        if (this._strategies.has(id) && this._enabled.has(id)) {
            this._activeId = id;
            return id;
        }

        // Fallback: requested ID is registered but not enabled — warn
        if (this._strategies.has(id)) {
            console.warn(`[STRATEGIES] ⚠ Active strategy "${id}" is registered but not enabled — falling back.`);
        } else {
            console.warn(`[STRATEGIES] ⚠ Active strategy "${id}" is unknown — falling back.`);
        }

        // Try first enabled strategy
        const firstEnabled = [...this._enabled].find((eid) => this._strategies.has(eid));
        if (firstEnabled) {
            this._activeId = firstEnabled;
            console.warn(`[STRATEGIES]   → Resolved active to "${firstEnabled}" (first enabled).`);
            return firstEnabled;
        }

        // Try v1_baseline if registered
        if (this._strategies.has("v1_baseline")) {
            this._activeId = "v1_baseline";
            console.warn(`[STRATEGIES]   → Resolved active to "v1_baseline" (fallback).`);
            return "v1_baseline";
        }

        // Last resort: first registered
        const firstRegistered = [...this._strategies.keys()][0] || null;
        this._activeId = firstRegistered;

        if (firstRegistered) {
            console.warn(`[STRATEGIES]   → Resolved active to "${firstRegistered}" (first registered).`);
        } else {
            console.warn(`[STRATEGIES]   → No strategies registered. Active is null.`);
        }

        return firstRegistered;
    }

    /**
     * Get the active strategy ID.
     * @returns Active strategy ID or null
     */
    getActiveId(): string | null {
        return this._activeId;
    }

    /**
     * Get the active strategy instance.
     * @returns Active Strategy instance or null
     */
    getActive(): Strategy | null {
        return this._activeId ? this._strategies.get(this._activeId) || null : null;
    }

    /**
     * Get all enabled strategy instances.
     * @returns Array of enabled Strategy instances
     */
    getEnabled(): Strategy[] {
        return [...this._enabled]
            .filter((id) => this._strategies.has(id))
            .map((id) => this._strategies.get(id)!); // Non-null checked above via filter
    }

    /**
     * Get all registered strategy instances.
     * @returns Array of all registered Strategy instances
     */
    getAll(): Strategy[] {
        return [...this._strategies.values()];
    }

    /**
     * List all strategies with their status.
     * @returns Array of strategy entries with status
     */
    list(): StrategyInfo[] {
        return [...this._strategies.values()].map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            enabled: this._enabled.has(s.id),
            active: s.id === this._activeId
        }));
    }
}

// Singleton registry
export const strategyRegistry = new StrategyRegistry();
