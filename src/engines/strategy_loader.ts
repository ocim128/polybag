import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Strategy } from "./strategy_interface.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Strategy alias mapping for short names */
const STRATEGY_ALIASES: Record<string, string> = {
    v1: "v1_baseline",
    v2: "v2_aggressive",
    v3: "v3_momentum_confirmed",
    v4: "v4_contrarian_reversion"
};

interface ParseOptions {
    treatAllAsNull?: boolean;
}

interface DiscoverOptions {
    include?: string;
    exclude?: string;
    customDir?: string;
}

/**
 * Parse a comma-separated strategy list string.
 * @param rawValue - Raw string value to parse
 * @param options - Parsing options
 * @returns Array of strategy IDs or null if empty/invalid
 */
function parseStrategyList(rawValue: string | undefined, { treatAllAsNull = false }: ParseOptions = {}): string[] | null {
    if (!rawValue || typeof rawValue !== "string")
        return null;

    const trimmed = rawValue.trim();
    if (!trimmed)
        return null;

    if (treatAllAsNull && (trimmed.toLowerCase() === "all" || trimmed === "*"))
        return null;

    const mapped = trimmed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((id) => STRATEGY_ALIASES[id.toLowerCase()] || id);

    if (mapped.length === 0)
        return null;

    return [...new Set(mapped)];
}

/**
 * Automatically discovers and instantiates strategies from the strategies directory.
 *
 * @param options - Discovery options
 * @returns Array of strategy instances
 */
export async function discoverStrategies({ include, exclude, customDir }: DiscoverOptions = {}): Promise<Strategy[]> {
    const strategiesDir = customDir || path.join(__dirname, "strategies");
    const files = fs.readdirSync(strategiesDir);
    const strategyMap = new Map<string, Strategy>(); // id -> instance

    const includeList = parseStrategyList(include, { treatAllAsNull: true });
    const excludeList = parseStrategyList(exclude) || [];

    for (const file of files) {
        if (!file.endsWith(".js"))
            continue;

        try {
            const filePath = path.join(strategiesDir, file);
            const moduleUrl = pathToFileURL(filePath).href;
            const module = await import(moduleUrl);

            for (const exportKey of Object.keys(module)) {
                const ExportedItem = module[exportKey];

                if (typeof ExportedItem === "function" && ExportedItem.prototype) {
                    try {
                        const instance = new ExportedItem();
                        if (instance.id && typeof instance.evaluate === "function") {
                            if (strategyMap.has(instance.id)) {
                                console.warn(`[STRATEGY DISCOVERY] Duplicate strategy ID "${instance.id}" found in "${file}" (export: ${exportKey}). Keeping original.`);
                                continue;
                            }

                            // Apply filters
                            if (includeList && !includeList.includes(instance.id))
                                continue;

                            if (excludeList.includes(instance.id))
                                continue;

                            strategyMap.set(instance.id, instance as Strategy);
                        }
                    }
                    catch {
                        continue;
                    }
                }
            }
        }
        catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            console.warn(`[STRATEGY DISCOVERY] Failed to load strategy module "${file}":`, errorMessage);
        }
    }

    const strategies = Array.from(strategyMap.values());
    strategies.sort((a, b) => a.id.localeCompare(b.id));

    return strategies;
}
