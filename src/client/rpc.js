/**
 * Client-to-Host RPC adapter for the advisor plugin.
 *
 * Contract (agreed with the Host half, `index.js`):
 *   Host registers `ctx.inject(['connection','webServer'], scope =>
 *     scope.connection.rpc.handle('/advisor', handler))`
 *   with method names WITHOUT the `advisor/` prefix and envelopes
 *   `{ ok: true, value }` / `{ ok: false, error: { code, message, details } }`.
 *
 * Methods used by this Client half:
 *   - `advertisedConfig()` → `{ globalEnabled, defaultModel, efforts?, catalog? }`
 *   - `getState({ sessionId })` → advertisedConfig + session fields
 *   - `getSession({ sessionId })` → `{ sessionId, enabled, config, status, childId?, globalEnabled }`
 *   - `setSession({ sessionId, config })` → same as getSession
 *   - `setGlobal({ globalEnabled?, defaultModel? })` → same as advertisedConfig
 *   - `catalog()` → `{ groups, default?, reasoning? }`
 *
 * Every failure is converted to `{ ok: false, error }` so no slot entry ever
 * throws because the Host half is missing or restarting.
 */

const CHANNEL = '/advisor'
const TIMEOUT_MS = 12_000

/**
 * Read `ctx.get('connection')` defensively.
 *
 * @param {object} ctx - Client plugin context.
 * @returns {{ rpc?: { call: Function } } | undefined} Connection handle.
 */
function connectionOf(ctx) {
  try {
    return ctx?.get?.('connection') ?? ctx?.connection
  } catch {
    return undefined
  }
}

/**
 * Build a random correlation id for the raw fetch fallback.
 *
 * @returns {string} Unique id.
 */
function correlationId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `adv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Race a promise against a deadline so a wedged Host cannot freeze the UI.
 *
 * @param {Promise<any>} promise - Underlying call.
 * @returns {Promise<any>} The call's result.
 */
function bounded(promise) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('advisor RPC timed out')), TIMEOUT_MS)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Unwrap a Connection RPC result or a raw `server-response` envelope.
 *
 * @param {any} result - `{ ok, value }` / `{ ok, error }` envelope.
 * @returns {{ ok: true, value: any } | { ok: false, error: Error }} Plain outcome.
 */
function unwrap(result) {
  if (result && typeof result === 'object' && result.ok === true) {
    return { ok: true, value: result.value }
  }
  const failure = result?.error
  return {
    ok: false,
    error: new Error(
      typeof failure === 'string'
        ? failure
        : failure?.message ?? 'advisor Host RPC failed',
    ),
  }
}

/**
 * Call one Host method through `ctx.connection.rpc.call` with a raw POST fallback.
 *
 * @param {object} ctx - Client plugin context.
 * @param {string} method - Method name without prefix.
 * @param {object|null} [payload] - JSON-safe argument.
 * @returns {Promise<{ ok: true, value: any } | { ok: false, error: Error }>} Never throws.
 */
async function call(ctx, method, payload = null) {
  const connection = connectionOf(ctx)
  try {
    if (connection?.rpc && typeof connection.rpc.call === 'function') {
      const result = await bounded(connection.rpc.call(CHANNEL, method, payload))
      return unwrap(result)
    }
  } catch (error) {
    // Fall through to the same Host handler over raw POST when the in-page
    // Connection RPC handle is absent or the transport fails.
    try {
      return await fetchFallback(method, payload)
    } catch {
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
    }
  }
  try {
    return await fetchFallback(method, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
  }
}

/**
 * POST a `client-request` frame to `/advisor/<method>` (rpc-host.fetch route).
 *
 * @param {string} method - Method name without prefix.
 * @param {object|null} payload - JSON-safe argument.
 * @returns {Promise<{ ok: true, value: any } | { ok: false, error: Error }>} Parsed outcome.
 */
async function fetchFallback(method, payload) {
  if (typeof fetch !== 'function') throw new Error('advisor RPC unavailable: no transport')
  const rpcId = correlationId()
  const response = await bounded(fetch(`${CHANNEL}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  }))
  if (!response.ok) throw new Error(`advisor RPC ${method}: HTTP ${response.status}`)
  const frame = await response.json()
  if (frame?.type === 'server-response') return unwrap(frame.result)
  return unwrap(frame)
}

/**
 * Typed convenience wrappers around {@link call}.
 *
 * @param {object} ctx - Client plugin context.
 * @returns {object} Method-specific helpers returning the same `{ ok, value|error }` shape.
 */
function createClient(ctx) {
  return {
    advertisedConfig: () => call(ctx, 'advertisedConfig'),
    getState: (sessionId) => call(ctx, 'getState', { sessionId }),
    getSession: (sessionId) => call(ctx, 'getSession', { sessionId }),
    setSession: (sessionId, config) => call(ctx, 'setSession', { sessionId, config }),
    setGlobal: (patch) => call(ctx, 'setGlobal', patch),
    catalog: () => call(ctx, 'catalog'),
  }
}

module.exports = { CHANNEL, createClient, call }
