/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../data/binance.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export {
  fetchKlines,
  fetchLastPrice,
  fetchKlinesRange
} from "../../dist/data/binance.js";
