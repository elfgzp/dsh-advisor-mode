window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  chunk: 'client.rpc.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    /**
     * Client-to-Host RPC adapter.
     * Host: ctx.inject(['connection','webServer'], scope => scope.connection.rpc.handle('/advisor', handler))
     * Method names are WITHOUT the `advisor/` prefix; envelopes are
     * `{ ok: true, value }` / `{ ok: false, error: { code, message, details } }`.
     */
    const CHANNEL = '/advisor'
    const TIMEOUT_MS = 12000

    function connectionOf(ctx) {
      try {
        return ctx?.get?.('connection') ?? ctx?.connection
      } catch {
        return undefined
      }
    }

    function correlationId() {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      return `adv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    function bounded(promise) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('advisor RPC timed out')), TIMEOUT_MS)
        promise.then(
          (value) => { clearTimeout(timer); resolve(value) },
          (error) => { clearTimeout(timer); reject(error) },
        )
      })
    }

    function unwrap(result) {
      if (result && typeof result === 'object' && result.ok === true) {
        return { ok: true, value: result.value }
      }
      const failure = result?.error
      return {
        ok: false,
        error: new Error(typeof failure === 'string' ? failure : failure?.message ?? 'advisor Host RPC failed'),
      }
    }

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

    /** Never throws; every failure becomes `{ ok: false, error }` for graceful degradation. */
    async function call(ctx, method, payload = null) {
      const connection = connectionOf(ctx)
      let primaryError = null
      try {
        if (connection?.rpc && typeof connection.rpc.call === 'function') {
          const result = await bounded(connection.rpc.call(CHANNEL, method, payload))
          return unwrap(result)
        }
      } catch (error) {
        primaryError = error
      }
      try {
        return await fetchFallback(method, payload)
      } catch (error) {
        return { ok: false, error: primaryError ?? (error instanceof Error ? error : new Error(String(error))) }
      }
    }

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

    exports.CHANNEL = CHANNEL
    exports.createClient = createClient
    exports.call = call
    return module.exports
  },
})
