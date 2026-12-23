/**
 * Host entry for `dsh-advisor-mode`.
 *
 * Cordis loads the package through `exports["."]`; the actual implementation
 * lives in `src/host/index.js` and is re-exported here.
 */

export { name, Config, inject, apply } from './src/host/index.js'
export { default } from './src/host/index.js'
