/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../backtest/rate_limiter.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export { rateLimitedFetch } from "../../dist/backtest/rate_limiter.js";
