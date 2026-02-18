/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 *
 * TODO: Remove this file once all consumers import directly from '../../data/chainlinkWs.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

export { startChainlinkPriceStream } from "../../dist/data/chainlinkWs.js";
