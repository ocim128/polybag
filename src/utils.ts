import fs from "node:fs";
import path from "node:path";

// ─── Math Utilities ──────────────────────────────────────────────────

/**
 * Clamp a number between min and max (inclusive).
 * @param x - Value to clamp
 * @param min - Minimum allowed value
 * @param max - Maximum allowed value
 * @returns Clamped value
 */
export function clamp(x: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, x));
}

// ─── Async Utilities ─────────────────────────────────────────────────

/**
 * Sleep for specified milliseconds.
 * @param ms - Milliseconds to sleep
 * @returns Promise that resolves after ms milliseconds
 */
export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Formatting Utilities ────────────────────────────────────────────

/**
 * Format a number with specified decimal digits.
 * Returns "-" for null, undefined, or NaN.
 * @param x - Number to format
 * @param digits - Number of decimal places (default: 0)
 * @returns Formatted string
 */
export function formatNumber(x: number | null | undefined, digits: number = 0): string {
    if (x === null || x === undefined || Number.isNaN(x))
        return "-";
    return new Intl.NumberFormat("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
    }).format(x);
}

/**
 * Format a number as percentage with specified decimal digits.
 * Returns "-" for null, undefined, or NaN.
 * @param x - Decimal value (e.g., 0.1234 for 12.34%)
 * @param digits - Number of decimal places (default: 2)
 * @returns Formatted percentage string with % suffix
 */
export function formatPct(x: number | null | undefined, digits: number = 2): string {
    if (x === null || x === undefined || Number.isNaN(x))
        return "-";
    return `${(x * 100).toFixed(digits)}%`;
}

// ─── Time Utilities ──────────────────────────────────────────────────

/**
 * Calculate timing information for a candle window.
 * @param windowMinutes - Candle window duration in minutes
 * @returns Timing information for current window
 */
export function getCandleWindowTiming(windowMinutes: number) {
    const nowMs = Date.now();
    const windowMs = windowMinutes * 60_000;
    const startMs = Math.floor(nowMs / windowMs) * windowMs;
    const endMs = startMs + windowMs;
    const elapsedMs = nowMs - startMs;
    const remainingMs = endMs - nowMs;
    return {
        startMs,
        endMs,
        elapsedMs,
        remainingMs,
        elapsedMinutes: elapsedMs / 60_000,
        remainingMinutes: remainingMs / 60_000
    };
}

// ─── File System Utilities ───────────────────────────────────────────

/**
 * Ensure a directory exists, creating it recursively if needed.
 * @param dirPath - Directory path to ensure
 */
export function ensureDir(dirPath: string): void {
    fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Append a row to a CSV file, creating it with header if it doesn't exist.
 * Handles proper CSV escaping for values containing commas, newlines, or quotes.
 * @param filePath - Path to CSV file
 * @param header - Array of header column names
 * @param row - Array of cell values for the row
 */
export function appendCsvRow(filePath: string, header: string[], row: (string | number | null | undefined)[]): void {
    ensureDir(path.dirname(filePath));
    const exists = fs.existsSync(filePath);
    const line = row
        .map((v) => {
            if (v === null || v === undefined)
                return "";
            const s = String(v);
            if (s.includes(",") || s.includes("\n") || s.includes('"')) {
                return `"${s.replaceAll('"', '""')}"`;
            }
            return s;
        })
        .join(",");

    if (!exists) {
        fs.writeFileSync(filePath, `${header.join(",")}\n${line}\n`, "utf8");
        return;
    }
    fs.appendFileSync(filePath, `${line}\n`, "utf8");
}

// ─── Financial Calculation Utilities ─────────────────────────────────

/**
 * Compute max drawdown from a series of bankroll values.
 * @param bankrollSeries - Array of bankroll values over time
 * @returns Max drawdown as a fraction (0 to 1), or 0 if insufficient data
 */
export function computeMaxDrawdown(bankrollSeries: number[] | null | undefined): number {
    if (!bankrollSeries || bankrollSeries.length < 2)
        return 0;
    let peak = bankrollSeries[0];
    let maxDd = 0;
    for (const b of bankrollSeries) {
        if (b > peak)
            peak = b;
        const dd = peak > 0 ? (peak - b) / peak : 0;
        if (dd > maxDd)
            maxDd = dd;
    }
    return maxDd;
}
