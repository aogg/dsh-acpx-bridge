/**
 * Platform credential registry — pure data + pure helpers, no IO.
 *
 * One row per acpx agent profile the settings page can talk about. The first
 * twelve ("main") platforms are what the 「平台凭据」 group renders flat; the
 * rest sit behind 「显示全部平台」. Rows describe:
 *
 *   envName        default environment variable a page-stored key is injected as
 *   baseURLEnv     default environment variable a custom service address goes to
 *   authMethodId   acpx ACP auth-method id; a page key is ALSO injected as
 *                  ACPX_AUTH_<METHOD_ID> (see authEnvName)
 *   supports       key | login | none | unsupported
 *   keyForm        page (own key input) | existing (pointer to 命令工具授权) | none
 *   login          login command (or '' when no verified command is known)
 *
 * Nothing here reads the environment or the credential store: the plugin glue
 * (src/index.js) resolves values and src/platform-api.js assembles the page
 * payload. Everything in this file is unit-tested by src/selftest.mjs.
 *
 * Uncertainty policy: an unverified mapping says so in `note` instead of
 * pretending to be confirmed. acpx 0.22 only selects an ACP authenticate
 * method for `ACPX_AUTH_<METHOD_ID>` (or ~/.acpx/config.json auth entries);
 * plain provider env vars are passed through but do not trigger it.
 */

export const PLATFORM_REGISTRY_VERSION = 1

/** acpx built-in profile names — the model-facing agent hint (31 ids). */
export const KNOWN_AGENTS = Object.freeze([
  'codex', 'claude', 'gemini', 'cursor', 'copilot', 'opencode', 'qwen',
  'kimi', 'droid', 'goose', 'iflow', 'junie', 'kilocode', 'kiro', 'mcode',
  'mux', 'pool', 'qoder', 'trae', 'zeroclaw', 'pi', 'openclaw',
  'deepseek-harness', 'devin', 'factory', 'fast-agent', 'fx', 'grok-build',
  'antigravity', 'ante', 'octomind',
])

/** Registry field names a platform override may carry (all optional). */
export const PLATFORM_OVERRIDE_FIELDS = Object.freeze([
  'envName', 'authMethodId', 'baseURLEnv', 'baseURL', 'model',
])

/** At most this many platform overrides are kept in prefs.json. */
export const MAX_PLATFORM_OVERRIDES = 64
/** Longest accepted model hint. */
export const MAX_PLATFORM_MODEL_CHARS = 200
/** Longest accepted service address. */
export const MAX_PLATFORM_BASE_URL_CHARS = 2048
/** Longest accepted auth-method id. */
export const MAX_AUTH_METHOD_ID_CHARS = 128

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const AUTH_METHOD_RE = new RegExp(`^[A-Za-z0-9._-]{0,${MAX_AUTH_METHOD_ID_CHARS}}$`)

/** The twelve platforms rendered flat in the 「平台凭据」 group. */
export const MAIN_PLATFORM_IDS = Object.freeze([
  'claude', 'codex', 'gemini', 'grok-build', 'cursor', 'copilot',
  'opencode', 'qwen', 'kimi', 'trae', 'codebuddy', 'deepseek-harness',
])

/**
 * One registry row. `supports` decides what the page renders:
 *   key         → key input (keyForm=page) or a pointer (keyForm=existing)
 *   login       → login command + copy only (the CLI owns the credential)
 *   none        → nothing to configure (免授权)
 *   unsupported → explain why the platform cannot run here
 */
function row(spec) {
  return Object.freeze({
    id: '',
    name: '',
    envName: '',
    baseURLEnv: '',
    authMethodId: '',
    supports: 'login',
    keyForm: 'none',
    login: '',
    note: '',
    ...spec,
  })
}

const OTHER_LOGIN_NOTE = '未验证，先用该平台 CLI 登录；acpx 内置 profile 名与 CLI 是否同名以本机安装为准。'

/** Registry in page order: the twelve main platforms first, then the rest. */
export const PLATFORMS = Object.freeze([
  row({
    id: 'claude',
    name: 'Claude Code',
    envName: 'ANTHROPIC_API_KEY',
    baseURLEnv: 'ANTHROPIC_BASE_URL',
    supports: 'key',
    keyForm: 'page',
    login: 'claude',
    note: 'Claude Code CLI：页面密钥注入 ANTHROPIC_API_KEY，自定义服务地址写入 ANTHROPIC_BASE_URL；ACP 认证方式名未验证。',
  }),
  row({
    id: 'codex',
    name: 'Codex',
    envName: 'OPENAI_API_KEY',
    baseURLEnv: 'OPENAI_BASE_URL',
    supports: 'key',
    keyForm: 'page',
    login: 'codex login',
    note: 'OpenAI Codex CLI：页面密钥注入 OPENAI_API_KEY，服务地址变量名按 OPENAI_BASE_URL 约定（未逐一验证）。',
  }),
  row({
    id: 'gemini',
    name: 'Gemini',
    envName: 'GEMINI_API_KEY',
    supports: 'key',
    keyForm: 'page',
    login: 'gemini',
    note: 'Gemini CLI：页面密钥注入 GEMINI_API_KEY；服务地址变量名未确认，默认留空。',
  }),
  row({
    id: 'grok-build',
    name: 'Grok Build',
    envName: 'XAI_API_KEY',
    authMethodId: 'xai.api_key',
    supports: 'key',
    keyForm: 'page',
    login: 'grok',
    note: 'acpx 0.22 对 Grok Build 自行选择 xai.api_key 认证，页面密钥同时注入 XAI_API_KEY 与 ACPX_AUTH_XAI_API_KEY。',
  }),
  row({
    id: 'cursor',
    name: 'Cursor Agent',
    envName: 'CURSOR_API_KEY',
    supports: 'key',
    keyForm: 'page',
    login: 'cursor-agent login',
    note: 'Cursor Agent CLI：页面密钥注入 CURSOR_API_KEY；服务地址变量名未确认。',
  }),
  row({
    id: 'copilot',
    name: 'GitHub Copilot',
    envName: 'GH_TOKEN',
    supports: 'key',
    keyForm: 'page',
    login: 'copilot',
    note: 'GitHub Copilot CLI：页面密钥注入 GH_TOKEN（也接受 CLI 自己的登录凭据）。',
  }),
  row({
    id: 'opencode',
    name: 'OpenCode',
    supports: 'key',
    keyForm: 'existing',
    login: 'opencode auth login',
    note: '密钥沿用「命令工具授权」组的 auth.json 表单（provider → {type:"api",key}），本组只给指针，避免第二套写入。',
  }),
  row({
    id: 'qwen',
    name: 'Qwen',
    supports: 'key',
    keyForm: 'existing',
    login: 'qwen /auth',
    note: '密钥沿用「命令工具授权」组写入 ~/.acpx/config.json 的 agents.qwen.argv，本组只给指针。',
  }),
  row({
    id: 'kimi',
    name: 'Kimi',
    supports: 'login',
    keyForm: 'none',
    login: 'kimi login',
    note: '设备码登录在「命令工具授权」组完成；本组只展示登录命令与状态来源。',
  }),
  row({
    id: 'trae',
    name: 'Trae',
    supports: 'login',
    keyForm: 'none',
    login: 'traecli login',
    note: '登录在「命令工具授权」组完成（浏览器 SSO 后把回调 URL 粘回面板）；本组只展示命令。',
  }),
  row({
    id: 'codebuddy',
    name: 'CodeBuddy',
    supports: 'login',
    keyForm: 'none',
    login: 'codebuddy',
    note: '没有 login 子命令，首次运行是交互式 TUI；在终端执行 codebuddy 完成首启登录。',
  }),
  row({
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    supports: 'none',
    keyForm: 'none',
    login: 'dsh --profile acp',
    note: '免授权：使用 dsh 自己的 Config.tools 模型配置，不需要平台密钥。',
  }),
  row({ id: 'droid', name: 'Droid', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'goose', name: 'Goose', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'iflow', name: 'iFlow', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'junie', name: 'Junie', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'kilocode', name: 'Kilo Code', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'kiro', name: 'Kiro', login: 'kiro-cli login', note: 'acpx 内置 profile；先用 kiro-cli 登录（未验证 acpx 侧认证方式）。' }),
  row({ id: 'mcode', name: 'mcode', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'mux', name: 'Mux', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'pool', name: 'Pool', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'qoder', name: 'Qoder', login: 'qodercli login', note: 'acpx 内置 profile；先用 qodercli 登录（未验证 acpx 侧认证方式）。' }),
  row({ id: 'zeroclaw', name: 'ZeroClaw', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'pi', name: 'Pi', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'openclaw', name: 'OpenClaw', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'devin', name: 'Devin', login: 'devin', note: 'acpx 内置 profile；先用 Devin CLI 登录（未验证 acpx 侧认证方式）。' }),
  row({ id: 'factory', name: 'Factory', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'fast-agent', name: 'fast-agent', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'fx', name: 'fx', login: '', note: OTHER_LOGIN_NOTE }),
  row({
    id: 'antigravity',
    name: 'Antigravity',
    supports: 'unsupported',
    keyForm: 'none',
    login: '',
    note: '该二进制需要 AVX CPU；当前机器缺少 avx，运行即 SIGILL（go/sigill-fail-fast），任何授权都没有意义。',
  }),
  row({ id: 'ante', name: 'Ante', login: '', note: OTHER_LOGIN_NOTE }),
  row({ id: 'octomind', name: 'Octomind', login: '', note: OTHER_LOGIN_NOTE }),
])

const PLATFORM_MAP = new Map(PLATFORMS.map(platform => [platform.id, platform]))

/** Every registry id, in page order. */
export const PLATFORM_IDS = Object.freeze(PLATFORMS.map(platform => platform.id))

/** Look one platform up by id (trimmed); undefined for an unknown id. */
export function getPlatform(id) {
  const wanted = typeof id === 'string' ? id.trim() : ''
  if (!wanted) return undefined
  return PLATFORM_MAP.get(wanted)
}

/** Whether `id` is a registry platform. */
export function isKnownPlatform(id) {
  return typeof id === 'string' && PLATFORM_MAP.has(id.trim())
}

/**
 * Credential reference name for one platform:
 * `ACPX_BRIDGE_PLATFORM_<ID uppercase, non-alphanumeric → _>_KEY`.
 * `deepseek-harness` → `ACPX_BRIDGE_PLATFORM_DEEPSEEK_HARNESS_KEY`.
 */
export function credentialRefFor(id) {
  const token = String(id ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `ACPX_BRIDGE_PLATFORM_${token || 'UNKNOWN'}_KEY`
}

/**
 * acpx ACP auth-method environment variable: uppercase the method id and turn
 * every non-alphanumeric character into `_`, prefixed with `ACPX_AUTH_`.
 * `xai.api_key` → `ACPX_AUTH_XAI_API_KEY`; an empty id → ''.
 */
export function authEnvName(methodId) {
  const token = String(methodId ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return token ? `ACPX_AUTH_${token}` : ''
}

/** A POSIX environment-variable name, or '' when invalid/blank. */
export function sanitizeEnvName(value) {
  if (typeof value !== 'string') return ''
  const name = value.trim()
  return ENV_NAME_RE.test(name) ? name : ''
}

/** A conservative acpx auth-method id, or '' when invalid/blank. */
export function sanitizeAuthMethodId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  return AUTH_METHOD_RE.test(id) ? id : ''
}

/** An http(s) address without embedded credentials, or '' when invalid/blank. */
export function sanitizePlatformBaseURL(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_PLATFORM_BASE_URL_CHARS) return ''
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  if (url.username || url.password) return ''
  return trimmed.replace(/\/+$/, '')
}

/** A trimmed model hint up to {@link MAX_PLATFORM_MODEL_CHARS}, or ''. */
export function sanitizeModelHint(value) {
  if (typeof value !== 'string') return ''
  const model = value.trim()
  if (!model || model.length > MAX_PLATFORM_MODEL_CHARS) return ''
  return model
}

/** Sanitize one override field by name. Unknown fields return ''. */
export function sanitizeOverrideField(field, value) {
  if (field === 'envName' || field === 'baseURLEnv') return sanitizeEnvName(value)
  if (field === 'authMethodId') return sanitizeAuthMethodId(value)
  if (field === 'baseURL') return sanitizePlatformBaseURL(value)
  if (field === 'model') return sanitizeModelHint(value)
  return ''
}

/**
 * Lenient override table for reading prefs: unknown platform ids, non-object
 * entries and invalid field values are dropped, never thrown. Empty entry
 * objects are preserved so an explicit "reset this platform" survives a merge.
 */
export function sanitizePlatforms(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  let count = 0
  for (const [rawId, rawEntry] of Object.entries(value)) {
    if (!PLATFORM_MAP.has(rawId)) continue
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = {}
    for (const field of PLATFORM_OVERRIDE_FIELDS) {
      if (!(field in rawEntry)) continue
      const clean = sanitizeOverrideField(field, rawEntry[field])
      if (clean !== '') entry[field] = clean
    }
    result[rawId] = entry
    count += 1
    if (count >= MAX_PLATFORM_OVERRIDES) break
  }
  return result
}

/**
 * Per-platform, per-field merge used by `POST /prefs` and by the preference
 * document merge. `null` deletes one platform's overrides (back to the coded
 * defaults); a named field replaces only that field.
 */
export function mergePlatforms(current, patch) {
  const base = sanitizePlatforms(current)
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return base
  const next = { ...base }
  for (const [rawId, rawEntry] of Object.entries(patch)) {
    if (!PLATFORM_MAP.has(rawId)) continue
    if (rawEntry === null) {
      delete next[rawId]
      continue
    }
    if (typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const merged = { ...(next[rawId] ?? {}) }
    for (const field of PLATFORM_OVERRIDE_FIELDS) {
      if (!(field in rawEntry)) continue
      if (typeof rawEntry[field] !== 'string') continue
      // An explicit empty string CLEARS the field (back to the coded default);
      // an invalid non-empty value is ignored, keeping the current override.
      if (rawEntry[field].trim() === '') {
        delete merged[field]
        continue
      }
      const clean = sanitizeOverrideField(field, rawEntry[field])
      if (clean !== '') merged[field] = clean
    }
    next[rawId] = merged
  }
  const ids = Object.keys(next)
  if (ids.length <= MAX_PLATFORM_OVERRIDES) return next
  const capped = {}
  for (const id of ids.slice(0, MAX_PLATFORM_OVERRIDES)) capped[id] = next[id]
  return capped
}

/**
 * Strict request validation for `POST /prefs`'s `platforms` patch. Unlike
 * {@link sanitizePlatforms} a bad request is REFUSED instead of silently
 * dropped, so the page can roll its optimistic edit back.
 * @returns `{ ok: true }` or `{ ok: false, status, message }`.
 */
export function validatePlatformsPatch(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, status: 400, message: 'platforms 必须是对象' }
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_PLATFORM_OVERRIDES) {
    return { ok: false, status: 413, message: `平台覆盖最多 ${MAX_PLATFORM_OVERRIDES} 项` }
  }
  for (const [id, entry] of entries) {
    if (!isKnownPlatform(id)) {
      return { ok: false, status: 400, message: `未知的平台：${id}` }
    }
    if (entry === null) continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, status: 400, message: `平台 ${id} 的覆盖值必须是对象或 null` }
    }
    for (const [field, raw] of Object.entries(entry)) {
      if (!PLATFORM_OVERRIDE_FIELDS.includes(field)) {
        return { ok: false, status: 400, message: `平台 ${id} 不支持字段 ${field}` }
      }
      if (typeof raw !== 'string') {
        return { ok: false, status: 400, message: `平台 ${id} 的 ${field} 必须是字符串` }
      }
      if (raw === '') continue
      const clean = sanitizeOverrideField(field, raw)
      if (clean === '') {
        return { ok: false, status: 400, message: `平台 ${id} 的 ${field} 不合法` }
      }
    }
  }
  return { ok: true }
}

/** Effective values for one platform: prefs override wins over the registry. */
export function effectivePlatform(id, overrides = {}) {
  const spec = getPlatform(id)
  const patch = overrides && typeof overrides === 'object' ? overrides : {}
  const pick = (field, fallback) => {
    if (!(field in patch)) return fallback
    if (field === 'baseURL') return sanitizePlatformBaseURL(patch[field])
    return sanitizeOverrideField(field, patch[field])
  }
  return {
    id: spec ? spec.id : String(id ?? ''),
    envName: pick('envName', spec ? spec.envName : ''),
    authMethodId: pick('authMethodId', spec ? spec.authMethodId : ''),
    baseURLEnv: pick('baseURLEnv', spec ? spec.baseURLEnv : ''),
    baseURL: pick('baseURL', ''),
    model: pick('model', ''),
  }
}

/**
 * Every env var name a page-stored value may be injected as: the key variables
 * plus the service-address variable. The page's source badge must NOT use this
 * list — a service address alone says nothing about the key (see keyEnvNames).
 */
export function effectiveEnvNames(id, overrides = {}) {
  const effective = effectivePlatform(id, overrides)
  const names = keyEnvNames(id, overrides)
  if (effective.baseURLEnv) names.push(effective.baseURLEnv)
  return names
}

/**
 * Env var names that carry a SECRET: `envName` and the ACP auth variable
 * derived from `authMethodId`. Deliberately excludes `baseURLEnv` — a service
 * address is not a credential, so its presence must not light up the page's
 * 「环境变量」 badge.
 */
export function keyEnvNames(id, overrides = {}) {
  const effective = effectivePlatform(id, overrides)
  const names = []
  if (effective.envName) names.push(effective.envName)
  const auth = authEnvName(effective.authMethodId)
  if (auth) names.push(auth)
  return names
}

/**
 * Environment variables injected for one platform.
 *
 * A non-empty secret is injected under `envName` AND under the ACP auth
 * variable derived from `authMethodId` (both when both are configured). A
 * non-empty `baseURL` is injected under `baseURLEnv`. Everything else is
 * omitted, so an unconfigured platform yields `{}` — the old behaviour.
 */
export function platformEnvFor({ id, overrides = {}, secret = '', baseURL = '' } = {}) {
  const effective = effectivePlatform(id, overrides)
  const env = {}
  const value = typeof secret === 'string' ? secret.trim() : ''
  if (value) {
    if (effective.envName) env[effective.envName] = value
    const auth = authEnvName(effective.authMethodId)
    if (auth) env[auth] = value
  }
  const chosenBase = typeof baseURL === 'string' && baseURL.trim()
    ? sanitizePlatformBaseURL(baseURL)
    : sanitizePlatformBaseURL(overrides?.baseURL ?? '')
  if (chosenBase && effective.baseURLEnv) env[effective.baseURLEnv] = chosenBase
  return env
}

/**
 * Where a platform's credential comes from, as the page badge vocabulary:
 *   page  a page-stored credential (credential store source `file`)
 *   env   an inherited environment variable
 *   cli   nothing on this page; the platform CLI owns the login
 *   none  nothing configured / not applicable
 */
export function sourceFor({ configured = false, storedSource = '', envPresent = false, supports = 'none' } = {}) {
  if (supports === 'unsupported') return 'none'
  if (configured) {
    const source = String(storedSource ?? '').trim().toLowerCase()
    if (source === 'env' || source === 'config' || source === 'dotenv') return 'env'
    return 'page'
  }
  if (envPresent) return 'env'
  if (supports === 'login') return 'cli'
  return 'none'
}
