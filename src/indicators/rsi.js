/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../indicators/rsi.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export {
  computeRsi,
  sma,
  slopeLast
} from "../../dist/indicators/rsi.js";
