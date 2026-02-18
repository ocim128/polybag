/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../engines/probability.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export {
  scoreDirection,
  applyTimeAwareness
} from "../../dist/engines/probability.js";
