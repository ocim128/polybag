/**
 * Disk Cache Manager
 *
 * Stores downloaded historical data as JSON files under logs/backtest/cache/
 * so repeated backtests don't hammer APIs.
 *
 * Keys are sanitized to filesystem-safe names.
 * Default TTL: 7 days.
 *
 * Features:
 *   - getCached / setCached / hasCached / deleteKey / clearCache
 *   - Empty-array results are NOT cached (avoids sticky-empty failures)
 *   - Global refreshCache flag skips cache reads for this run
 */

import fs from "node:fs";
import path from "node:path";

// ─── Constants ───────────────────────────────────────────────────────

const CACHE_DIR = "./logs/backtest/cache";
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// ─── Global State ────────────────────────────────────────────────────

let _refreshCacheFlag = false;

/**
 * Set global refresh cache flag.
 * @param val - Flag value
 */
export function setRefreshCache(val: boolean): void {
    _refreshCacheFlag = !!val;
}

/**
 * Get global refresh cache flag.
 * @returns Current flag value
 */
export function getRefreshCacheFlag(): boolean {
    return _refreshCacheFlag;
}

// ─── Internals ───────────────────────────────────────────────────────

function ensureCacheDir(): void {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function sanitizeKey(key: string): string {
    return key.replace(/[^a-zA-Z0-9_\-]/g, "_");
}

function cachePath(key: string): string {
    return path.join(CACHE_DIR, `${sanitizeKey(key)}.json`);
}

/**
 * Retrieve cached data by key.
 * Returns null if:
 *   - refreshCache flag is set
 *   - key doesn't exist or is expired
 *   - stored data is an empty array (treated as uncacheable)
 *
 * @param key - Cache key
 * @param ttlMs - Override TTL
 * @returns Parsed data or null if miss/expired
 */
export function getCached<T>(key: string, ttlMs: number = DEFAULT_TTL_MS): T | null {
    if (_refreshCacheFlag) return null;

    const fp = cachePath(key);
    try {
        if (!fs.existsSync(fp)) return null;

        const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (Date.now() - (raw._cachedAt || 0) > ttlMs) {
            return null; // expired
        }

        const data = raw.data;

        // Never return cached empty arrays — force re-fetch
        if (Array.isArray(data) && data.length === 0) {
            return null;
        }

        return data as T;
    }
    catch {
        return null;
    }
}

/**
 * Store data in cache.
 * Empty arrays are NOT stored (avoids sticky-empty cache failures).
 *
 * @param key - Cache key
 * @param data - Data to store (must be JSON-serializable)
 */
export function setCached<T>(key: string, data: T): void {
    // Do not cache empty arrays
    if (Array.isArray(data) && data.length === 0) return;

    ensureCacheDir();
    const fp = cachePath(key);
    fs.writeFileSync(fp, JSON.stringify({ _cachedAt: Date.now(), data }, null, 2), "utf8");
}

/**
 * Check if a key exists and is not expired.
 * @param key - Cache key
 * @param ttlMs - TTL override
 * @returns True if cached
 */
export function hasCached(key: string, ttlMs: number = DEFAULT_TTL_MS): boolean {
    return getCached(key, ttlMs) !== null;
}

/**
 * Delete a single cache entry.
 * @param key - Cache key
 */
export function deleteKey(key: string): void {
    const fp = cachePath(key);
    try {
        if (fs.existsSync(fp)) {
            fs.unlinkSync(fp);
        }
    }
    catch {
        // ignore
    }
}

/**
 * Clear all cached files.
 */
export function clearCache(): void {
    try {
        if (fs.existsSync(CACHE_DIR)) {
            const files = fs.readdirSync(CACHE_DIR);
            let count = 0;
            for (const f of files) {
                if (f.endsWith(".json")) {
                    fs.unlinkSync(path.join(CACHE_DIR, f));
                    count++;
                }
            }
            console.log(`[CACHE] Cleared ${count} cached files.`);
        }
    }
    catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[CACHE] Clear failed: ${message}`);
    }
}
