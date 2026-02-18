/**
 * @deprecated Temporary bridge file for incremental TypeScript migration.
 * This file re-exports from the compiled TypeScript output.
 * 
 * TODO: Remove this file once all consumers import directly from '../config.ts'
 * or the build pipeline handles TypeScript imports natively.
 */

// Re-export from compiled TypeScript
export { CONFIG } from "../dist/config.js";
