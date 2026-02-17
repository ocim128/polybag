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

// ─── Strategy Base Class ───────────────────────────────────────────────

export class Strategy {
    /**
     * @param {object} opts
     * @param {string} opts.id          – unique identifier (e.g. "v1_baseline")
     * @param {string} opts.name        – human-readable name
     * @param {string} opts.description – brief description
     */
    constructor({ id, name, description }) {
        if (!id) throw new Error("Strategy requires an id");
        this.id = id;
        this.name = name || id;
        this.description = description || "";
    }

    /**
     * Evaluate a market snapshot and produce a scoring verdict.
     * Must return the same shape as executionAwareScore().
     *
     * @param {object} snapshot – market data snapshot (prices, candles, orderbook, etc.)
     * @returns {object} scoreResult – { action, side, reason, fairValue, mispricing, sizing, ... }
     */
    evaluate(snapshot) {
        throw new Error(`Strategy "${this.id}" must implement evaluate()`);
    }
}

// ─── Strategy Registry ─────────────────────────────────────────────────

class StrategyRegistry {
    constructor() {
        /** @type {Map<string, Strategy>} */
        this._strategies = new Map();
        /** @type {Set<string>} enabled strategy IDs */
        this._enabled = new Set();
        /** @type {string|null} the "active" strategy shown on main display */
        this._activeId = null;
    }

    /**
     * Register a strategy.
     * @param {Strategy} strategy
     * @param {boolean} enabled – whether to enable it immediately
     */
    register(strategy, enabled = true) {
        if (!(strategy instanceof Strategy)) {
            throw new Error("Must register a Strategy instance");
        }
        if (this._strategies.has(strategy.id)) {
            throw new Error(`Strategy "${strategy.id}" already registered`);
        }
        this._strategies.set(strategy.id, strategy);
        if (enabled) this._enabled.add(strategy.id);
    }

    /**
     * Get a strategy by ID.
     * @param {string} id
     * @returns {Strategy|null}
     */
    get(id) {
        return this._strategies.get(id) || null;
    }

    /**
     * Enable a strategy.
     * @param {string} id
     */
    enable(id) {
        if (!this._strategies.has(id)) throw new Error(`Unknown strategy: ${id}`);
        this._enabled.add(id);
    }

    /**
     * Disable a strategy.
     * @param {string} id
     */
    disable(id) {
        this._enabled.delete(id);
    }

    /**
     * Check if a strategy is enabled.
     * @param {string} id
     * @returns {boolean}
     */
    isEnabled(id) {
        return this._enabled.has(id);
    }

    /**
     * Set the "active" strategy for display purposes.
     * If id is unknown or disabled, falls back safely without throwing.
     * @param {string} id
     * @returns {string|null} the resolved active ID
     */
    setActive(id) {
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
     * @returns {string|null}
     */
    getActiveId() {
        return this._activeId;
    }

    /**
     * Get the active strategy instance.
     * @returns {Strategy|null}
     */
    getActive() {
        return this._activeId ? this._strategies.get(this._activeId) || null : null;
    }

    /**
     * Get all enabled strategy instances.
     * @returns {Strategy[]}
     */
    getEnabled() {
        return [...this._enabled]
            .filter((id) => this._strategies.has(id))
            .map((id) => this._strategies.get(id));
    }

    /**
     * Get all registered strategy instances.
     * @returns {Strategy[]}
     */
    getAll() {
        return [...this._strategies.values()];
    }

    /**
     * List all strategies with their status.
     * @returns {Array<{id: string, name: string, enabled: boolean, active: boolean}>}
     */
    list() {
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
