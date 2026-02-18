/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../utils.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export {
  clamp,
  sleep,
  formatNumber,
  formatPct,
  getCandleWindowTiming,
  ensureDir,
  appendCsvRow,
  computeMaxDrawdown
} from "../dist/utils.js";
