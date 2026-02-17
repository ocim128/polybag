/**
 * Rate-Limited Fetch
 *
 * Wraps globalThis.fetch with:
 *   - Minimum delay between requests (default 200ms)
 *   - Exponential backoff on 429 / 5xx responses (up to 3 retries)
 *   - Progress logging
 */

let _lastRequestMs = 0;
const DEFAULT_MIN_DELAY_MS = 200;
const DEFAULT_MAX_RETRIES = 3;

/**
 * @param {string|URL} url
 * @param {object} [opts]
 * @param {number} [opts.minDelayMs]   – min ms between requests
 * @param {number} [opts.maxRetries]   – max retry attempts
 * @param {boolean} [opts.silent]      – suppress retry logs
 * @returns {Promise<Response>}
 */
export async function rateLimitedFetch(url, opts = {}) {
    const minDelay = opts.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    const silent = opts.silent ?? false;

    // Enforce minimum delay
    const now = Date.now();
    const elapsed = now - _lastRequestMs;
    if (elapsed < minDelay) {
        await sleep(minDelay - elapsed);
    }
    _lastRequestMs = Date.now();

    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetch(String(url));

            if (res.ok) return res;

            // Retryable status codes
            if (res.status === 429 || res.status >= 500) {
                const backoff = Math.min(1000 * Math.pow(2, attempt), 10_000);
                if (!silent) {
                    console.warn(`[RATE-LIMIT] ${res.status} on ${urlLabel(url)} — retry ${attempt + 1}/${maxRetries} in ${backoff}ms`);
                }
                await sleep(backoff);
                _lastRequestMs = Date.now();
                continue;
            }

            // Non-retryable error
            const body = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
        } catch (err) {
            lastError = err;
            if (attempt < maxRetries && err.name !== "AbortError") {
                const backoff = Math.min(1000 * Math.pow(2, attempt), 10_000);
                if (!silent) {
                    console.warn(`[RATE-LIMIT] Network error on ${urlLabel(url)} — retry ${attempt + 1}/${maxRetries} in ${backoff}ms: ${err.message}`);
                }
                await sleep(backoff);
                _lastRequestMs = Date.now();
                continue;
            }
        }
    }

    throw lastError || new Error(`Failed after ${maxRetries} retries: ${urlLabel(url)}`);
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function urlLabel(url) {
    try {
        const u = new URL(String(url));
        return `${u.hostname}${u.pathname}`;
    } catch {
        return String(url).slice(0, 60);
    }
}
