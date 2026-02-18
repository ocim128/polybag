/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../backtest/cache_manager.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export {
  getCached,
  setCached,
  hasCached,
  deleteKey,
  clearCache,
  setRefreshCache,
  getRefreshCacheFlag
} from "../../dist/backtest/cache_manager.js";
