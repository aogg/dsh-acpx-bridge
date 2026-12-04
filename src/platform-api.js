/**
 * HTTP surface of the 「平台凭据」 settings group.
 *
 * Mounted through Connection's authenticated Fetch registry exactly like
 * api.js / agent-api.js: one physical `/api` carrier runs `connection.admit()`
 * (Host/Origin fence + browser-session auth) before dispatching here. The
 * Connection contract matches EXACT paths and allows GET / HEAD / POST only, so
 * this surface is a single GET route:
 *
 *   GET /api/acpx-bridge/platforms            status of every registry platform
 *   GET /api/acpx-bridge/platforms?force=1    bypass the 10s cache
 *
 * What it returns is a STATUS document: credential presence / source /
 * writability, effective env-var names, and the page's source badge. It never
 * resolves or returns a credential value — `buildPlatformsPayload` only sees a
 * presence view, and the self-test asserts a secret placed in the process
 * environment never appears in the JSON.
 *
 * Everything that can be unit-tested without a socket is pure: the payload
 * assembly, the 64 KiB clamp and the source badge decision (in platforms.js).
 */

import {
  API_PREFIX,
  errorResponse,
  isSameOrigin,
  jsonResponse,
} from './api.js'
import {
  PLATFORMS,
  keyEnvNames,
  effectivePlatform,
  credentialRefFor,
  sourceFor,
} from './platforms.js'

/** Exact route path owned by this surface. */
export const PLATFORM_ROUTES = Object.freeze({
  list: `${API_PREFIX}/platforms`,
})

/** Methods per route (the Fetch contract allows GET/HEAD/POST only). */
export const PLATFORM_ROUTE_METHODS = Object.freeze({
  list: Object.freeze(['GET']),
})

/** How long one `/platforms` answer is reused before the status is rebuilt. */
export const PLATFORM_CACHE_MS = 10_000
/** Whole `/platforms` payload cap (the task requires ≤ 64 KiB). */
export const MAX_PLATFORMS_PAYLOAD_CHARS = 64 * 1024

/** Per-field caps applied before the whole-body cap is measured. */
const MAX_NOTE_CHARS = 600
const MAX_LOGIN_CHARS = 240
const MAX_BASE_URL_CHARS = 512
const MAX_MODEL_CHARS = 200

function clip(value, max) {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Env presence for one platform.
 *
 * Only SECRET-bearing variables count: `envName` and the auth variable derived
 * from `authMethodId`. `baseURLEnv` is excluded on purpose — a configured
 * service address does not mean a key is present, and treating it as one lit up
 * the 「环境变量」 badge for installs that only set `ANTHROPIC_BASE_URL`.
 */
export function platformEnvPresent(id, overrides, env = process.env) {
  const source = env && typeof env === 'object' ? env : {}
  for (const name of keyEnvNames(id, overrides)) {
    const value = source[name]
    if (typeof value === 'string' && value.trim() !== '') return true
  }
  return false
}

/**
 * Assemble the `/platforms` body from already-resolved facts.
 *
 * @param options.prefs - the preference document (`platforms` overrides used).
 * @param options.credentials - `{ [id]: { configured, source, writable } }`;
 *   never contains a value.
 * @param options.env - environment bag (tests inject a fixture).
 * @returns `{ ok, platforms, counts }`.
 */
export function buildPlatformsPayload({ prefs = {}, credentials = {}, env = process.env } = {}) {
  const overrides = prefs && typeof prefs.platforms === 'object' && prefs.platforms !== null
    ? prefs.platforms
    : {}
  const counts = { page: 0, env: 0, cli: 0, none: 0 }
  const platforms = PLATFORMS.map(spec => {
    const patch = overrides[spec.id] ?? {}
    const effective = effectivePlatform(spec.id, patch)
    const view = credentials[spec.id] ?? {}
    const configured = view.configured === true
    const envPresent = platformEnvPresent(spec.id, patch, env)
    const source = sourceFor({
      configured,
      storedSource: view.source ?? '',
      envPresent,
      supports: spec.supports,
    })
    counts[source] += 1
    return {
      id: spec.id,
      name: spec.name,
      supported: spec.supports !== 'unsupported',
      keyForm: spec.keyForm,
      keyRef: credentialRefFor(spec.id),
      effective: {
        envName: effective.envName,
        authMethodId: effective.authMethodId,
        baseURLEnv: effective.baseURLEnv,
        baseURL: effective.baseURL,
        model: effective.model,
      },
      credential: {
        configured,
        source: typeof view.source === 'string' ? view.source : '',
        writable: view.writable !== false,
      },
      envPresent,
      source,
      login: clip(spec.login, MAX_LOGIN_CHARS),
      note: clip(spec.note, MAX_NOTE_CHARS),
    }
  })
  return { ok: true, platforms, counts }
}

/**
 * Clamp a `/platforms` body to {@link MAX_PLATFORMS_PAYLOAD_CHARS}.
 *
 * Strategy: cap the long per-row strings first; if the body is still too big,
 * drop trailing rows (never the twelve main ones first) and flag `truncated`.
 * The page can still render a partial list; it never receives an unbounded
 * document.
 */
export function clampPlatformsPayload(payload) {
  const body = {
    ok: payload?.ok !== false,
    platforms: (payload?.platforms ?? []).map(item => {
      const effective = item?.effective ?? {}
      return {
        ...item,
        login: clip(item?.login, MAX_LOGIN_CHARS),
        note: clip(item?.note, MAX_NOTE_CHARS),
        effective: {
          envName: clip(effective.envName, 128),
          authMethodId: clip(effective.authMethodId, 160),
          baseURLEnv: clip(effective.baseURLEnv, 128),
          baseURL: clip(effective.baseURL, MAX_BASE_URL_CHARS),
          model: clip(effective.model, MAX_MODEL_CHARS),
        },
      }
    }),
    counts: payload?.counts ?? { page: 0, env: 0, cli: 0, none: 0 },
  }
  const measure = () => Buffer.byteLength(JSON.stringify(body), 'utf8')
  let size = measure()
  while (size > MAX_PLATFORMS_PAYLOAD_CHARS && body.platforms.length > 0) {
    body.platforms = body.platforms.slice(0, -1)
    body.truncated = true
    size = measure()
  }
  // Counts always describe the rows actually sent, never the pre-clamp set.
  const counts = { page: 0, env: 0, cli: 0, none: 0 }
  for (const row of body.platforms) {
    if (Object.prototype.hasOwnProperty.call(counts, row.source)) counts[row.source] += 1
  }
  body.counts = counts
  return body
}

/**
 * Build the one handler plus its Connection route descriptor.
 *
 * @param options.status - async ({ force }) => `{ ok, platforms, counts }`;
 *   the host assembles it from the preference store and the credential seam.
 * @param options.logger - receives contained failures.
 * @param options.now - injectable clock (tests).
 * @param options.cacheMs - cache lifetime, default {@link PLATFORM_CACHE_MS}.
 */
export function createPlatformHandlers({
  status,
  logger = null,
  now = () => Date.now(),
  cacheMs = PLATFORM_CACHE_MS,
} = {}) {
  let cache = { at: 0, value: null }
  let inFlight = null

  /** Invalidate the cache after a preference or credential write. */
  function invalidate() {
    cache = { at: 0, value: null }
  }

  async function statusCached({ force = false } = {}) {
    const startedAt = now()
    if (!force && cache.value !== null && startedAt - cache.at < cacheMs) return cache.value
    if (inFlight !== null) return inFlight
    inFlight = (async () => {
      const value = await status({ force })
      cache = { at: now(), value }
      return value
    })()
    try {
      return await inFlight
    } finally {
      inFlight = null
    }
  }

  async function listHandler(request) {
    if (request.method !== 'GET') {
      return errorResponse(405, 'method-not-allowed', '该接口只支持 GET')
    }
    if (!isSameOrigin(request.headers)) {
      return errorResponse(403, 'cross-origin', '只接受同源请求')
    }
    let force = false
    try {
      const url = new URL(request.url)
      const raw = url.searchParams.get('force')
      force = raw === '1' || raw === 'true'
    } catch (error) {
      logger?.debug?.(`[acpx-bridge] platforms: unparsable request URL (${error?.message ?? error})`)
    }
    try {
      return jsonResponse(200, clampPlatformsPayload(await statusCached({ force })))
    } catch (error) {
      logger?.warn?.(`[acpx-bridge] platforms status failed: ${error?.message ?? error}`)
      return errorResponse(500, 'platforms-status-failed', '读取平台凭据状态失败')
    }
  }

  return {
    list: listHandler,
    invalidate,
    routes: [
      {
        path: PLATFORM_ROUTES.list,
        methods: PLATFORM_ROUTE_METHODS.list,
        requestBody: 'buffered',
        fetch: listHandler,
      },
    ],
  }
}
