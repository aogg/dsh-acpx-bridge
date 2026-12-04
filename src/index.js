/**
 * dsh-acpx-bridge
 *
 * A DeepSeek Harness (dsh) plugin that registers an `acpx_delegate` tool,
 * letting the in-harness model drive other coding agents through the `acpx`
 * headless ACP client.
 *
 *   model (inside dsh)  --calls-->  acpx_delegate tool  --spawns-->  acpx <agent> exec "<task>"
 *
 * It also registers an LLM adapter so configured models appear in dsh's model
 * selector and real calls go to an OpenAI-compatible endpoint (see config.js),
 * plus the HTTP surface behind the browser settings page (see api.js).
 *
 * Persistence split (deliberate):
 *   - model/endpoint/parameter preferences -> `<DSH_HOME>/storages/acpx-bridge/prefs.json`
 *     (own JSON document, atomic write; never the profile's cordis.patch.yml);
 *   - the API key -> the harness credential seam only (`ACPX_BRIDGE_API_KEY`),
 *     so it is never written into a settings file and never returned to a browser.
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  API_KEY_ENV,
  Config,
  PROVIDER,
  allModelIds,
  endpointInfo,
  readConfigValue,
  resolveConfig,
  toWireModel,
} from './config.js'
import { AcpxBridgeAdapter } from './llm-adapter.js'
import {
  DEFAULT_PREFS,
  PrefsStore,
  TIMEOUT_DEFAULT_MS,
  TIMEOUT_MAX_MS,
  TIMEOUT_MIN_MS,
  enabledModelIds,
  isModelDisabled,
  isPlaceholderModel,
  modelDisplayName,
} from './prefs.js'
import {
  ACPX_CHECK_TIMEOUT_MS,
  buildState,
  checkAcpx,
  createApiHandlers,
  verifyConnection,
} from './api.js'
import { AGENTS, MAX_MODEL_HINT_CHARS, maskKey, probeAgent } from './agents.js'
import { createAgentHandlers } from './agent-api.js'
import { readAgentSecrets, redactSecretsList } from './agent-keys.js'
import { createJobStore } from './agent-jobs.js'
import { KNOWN_AGENTS, PLATFORMS, credentialRefFor, getPlatform, platformEnvFor } from './platforms.js'
import { buildPlatformsPayload, createPlatformHandlers } from './platform-api.js'

const execFileAsync = promisify(execFile)

export const name = 'acpx-bridge'
export const inject = ['tools', 'llm']
export { Config }

// ---------------------------------------------------------------------------
// Configuration (env-overridable; no credentials stored here)
// ---------------------------------------------------------------------------

const ACPX_BIN = process.env.ACPX_BIN || 'acpx'
const DEFAULT_AGENT = process.env.ACPX_DEFAULT_AGENT || 'codex'
const DEFAULT_FORMAT = 'quiet' // quiet | json | text
const DEFAULT_APPROVE = 'reads' // reads | all | none
const MAX_STDOUT_CHARS = 200_000
const MAX_RENDER_CHARS = 12_000
/** How long one acpx probe answer is reused before `--version` runs again. */
const ACPX_CACHE_MS = 10_000
/** How long the seven-platform authorization probe is cached. */
const AGENTS_CACHE_MS = 30_000

/** Read this package's version for the settings page. */
function readPluginVersion(logger) {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed?.version === 'string' ? parsed.version : '0.0.0'
  } catch (error) {
    logger?.warn?.(`[acpx-bridge] unable to read package.json version: ${error?.message ?? error}`)
    return '0.0.0'
  }
}

// ---------------------------------------------------------------------------
// Pure command builder (unit-testable without acpx installed)
// ---------------------------------------------------------------------------

/**
 * Build the argv for a one-shot or named-session acpx invocation.
 * Global flags go before the agent subcommand, matching the acpx CLI.
 */
export function buildAcpxArgs({
  agent = DEFAULT_AGENT,
  task,
  cwd,
  mode = 'exec',
  session,
  approve = DEFAULT_APPROVE,
  format = DEFAULT_FORMAT,
  model,
} = {}) {
  if (!task || typeof task !== 'string') {
    throw new TypeError('buildAcpxArgs: `task` must be a non-empty string')
  }
  if (!agent || typeof agent !== 'string') {
    throw new TypeError('buildAcpxArgs: `agent` must be a non-empty string')
  }

  const args = ['--format', format]

  if (approve === 'all') args.push('--approve-all')
  else if (approve === 'none') args.push('--deny-all')
  else args.push('--approve-reads') // default

  if (model) args.push('--model', model)
  if (cwd) args.push('--cwd', cwd)

  args.push(agent)

  if (mode === 'session') {
    if (!session) {
      throw new TypeError('buildAcpxArgs: `session` is required when mode=session')
    }
    args.push('-s', session)
  } else {
    args.push('exec')
  }

  args.push(task)
  return args
}

/** Build argv for creating a named persistent session. */
export function buildSessionNewArgs(agent, session) {
  if (!agent || !session) {
    throw new TypeError('buildSessionNewArgs: agent and session are required')
  }
  return [agent, 'sessions', 'new', '--name', session]
}

function clip(text, max) {
  const s = String(text ?? '')
  return s.length > max ? s.slice(0, max) + `\n… [truncated ${s.length - max} chars]` : s
}

function truncateForStore(text) {
  return clip(text, MAX_STDOUT_CHARS)
}

// ---------------------------------------------------------------------------
// Tool-argument validation (pure; unit-tested without spawning acpx)
// ---------------------------------------------------------------------------

/**
 * Pick the model for one `acpx_delegate` run.
 *
 * The call argument wins. When it is absent, the per-platform default model
 * saved on the settings page (`prefs.platforms[agent].model`) applies. This is
 * selection only — the caller still runs the disabled-model check on the
 * result, whichever source produced it.
 *
 * @returns `{ model, source }`; `source` is `'arg'`, `'platform'` or `''`.
 */
export function effectiveDelegateModel({ argModel = '', platformModel = '' } = {}) {
  const fromArg = typeof argModel === 'string' ? argModel.trim() : ''
  if (fromArg) return { model: fromArg, source: 'arg' }
  const fromPage = typeof platformModel === 'string' ? platformModel.trim() : ''
  if (fromPage) return { model: fromPage, source: 'platform' }
  return { model: '', source: '' }
}

/**
 * Validate the `acpx_delegate` agent/model pair.
 *
 * The tool's `agent` parameter is a free string because the schema cannot carry
 * a live enum, so this is the enforcement point. The allowed set is the union
 * of the configured command tools and the built-in acpx profiles — an
 * unconfigured but known platform is allowed (only a model needs a tool row).
 *
 * `allowUnlistedModel` marks a model that came from the settings page rather
 * than from the call arguments: that value is authoritative and may name an
 * agent or a model the `tools` list does not carry (that is exactly what the
 * per-platform default model is for). An explicitly passed model keeps the
 * original rule — its agent must have a tool row with a matching model.
 *
 * @returns '' when usable, else a Chinese diagnostic for the model.
 */
export function agentArgProblem({
  agent,
  agentChoices = KNOWN_AGENTS,
  model = '',
  toolModels = new Map(),
  allowUnlistedModel = false,
} = {}) {
  const allowedAgents = [...new Set([...agentChoices, ...KNOWN_AGENTS])]
  if (!allowedAgents.includes(agent)) {
    return `未知的 agent「${agent}」。可用：${allowedAgents.join(', ')}`
  }
  if (!model) return ''
  if (allowUnlistedModel) return ''
  const models = toolModels instanceof Map
    ? toolModels
    : new Map(Object.entries(toolModels ?? {}))
  if (!models.has(agent)) {
    return `该平台未配置模型：agent「${agent}」不在 tools 配置里，不能传 model。`
      + '请到设置页「模型显示」或 profile 的 Config.tools 里配置模型后再试'
  }
  const allowed = models.get(agent) ?? []
  if (allowed.length > 0 && !allowed.includes(model)) {
    return `model "${model}" is not configured for agent "${agent}" (allowed: ${allowed.join(', ')})`
  }
  return ''
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export async function apply(ctx, config = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-acpx-bridge') : (ctx.logger ?? console)
  const version = readPluginVersion(logger)

  // Own preference document, loaded once; every later read is a snapshot.
  const store = new PrefsStore({ logger })
  await store.load()

  const options = resolveConfig(config)
  const tools = options.tools
  const agentChoices = tools.length ? tools.map(tool => tool.name) : KNOWN_AGENTS
  const defaultAgent = agentChoices[0] || DEFAULT_AGENT
  const modelIds = allModelIds(tools)

  /** The credential seam is optional: the plugin works with Config only. */
  const getCredentials = () => (typeof ctx.get === 'function' ? ctx.get('credentials') : undefined)

  /** API key precedence: Config (may be env-injected) > credential store > ''. */
  async function resolveApiKey() {
    const current = resolveConfig(config)
    if (current.apiKey) return current.apiKey
    const credentials = getCredentials()
    if (!credentials || typeof credentials.resolve !== 'function') return ''
    try {
      const resolved = await credentials.resolve(API_KEY_ENV)
      return typeof resolved?.value === 'string' ? resolved.value : ''
    } catch (error) {
      logger?.warn?.(`[acpx-bridge] credential resolve failed: ${error?.message ?? error}`)
      return ''
    }
  }

  /**
   * Resolve the environment variables for one platform's page configuration.
   *
   * Precedence: the page's per-platform override wins over the registry default
   * (effectivePlatform does that); the secret comes from the credential store
   * reference for that platform. A platform with no stored key yields `{}` — an
   * old install behaves exactly as before. Any failure is contained: the child
   * process starts with no extra variables instead of failing the tool call.
   *
   * @returns `{ env, secrets }`; `secrets` feeds stdout/stderr redaction and is
   *   never logged.
   */
  async function platformEnvForAgent(agentId) {
    const empty = { env: {}, secrets: [] }
    try {
      const spec = getPlatform(agentId)
      if (spec === undefined) return empty
      const prefs = store.read()
      const overrides = prefs.platforms && prefs.platforms[spec.id] ? prefs.platforms[spec.id] : {}
      let secret = ''
      const credentials = getCredentials()
      if (credentials && typeof credentials.resolve === 'function') {
        const ref = credentialRefFor(spec.id)
        const resolved = await credentials.resolve(ref)
        if (typeof resolved?.value === 'string') secret = resolved.value.trim()
      }
      const env = platformEnvFor({
        id: spec.id,
        overrides,
        secret,
        baseURL: overrides.baseURL || '',
      })
      const names = Object.keys(env)
      if (names.length > 0) {
        // Only variable NAMES and a mask: a value must never reach a log.
        logger?.info?.(
          `[acpx-bridge][平台凭据][注入] agent=${spec.id} 平台, vars=${names.join(',')} 变量名, `
          + `secret=${secret ? maskKey(secret) : '-'} 掩码`,
        )
      }
      return { env, secrets: secret ? [secret] : [] }
    } catch (error) {
      logger?.warn?.(`[acpx-bridge][平台凭据][注入] agent=${agentId} 平台, 解析失败: ${error?.message ?? error}`)
      return empty
    }
  }

  /**
   * Presence-only credential view for the page (never the value):
   * `{ ref, configured, source, writable }`.
   */
  async function credentialView() {
    const view = { ref: API_KEY_ENV, configured: false, source: '', writable: true }
    const credentials = getCredentials()
    if (credentials && typeof credentials.describe === 'function') {
      try {
        const info = await credentials.describe(API_KEY_ENV)
        view.configured = info?.configured === true
        view.source = typeof info?.source === 'string' ? info.source : ''
        view.writable = info?.writable !== false
      } catch (error) {
        logger?.warn?.(`[acpx-bridge] credential describe failed: ${error?.message ?? error}`)
      }
    }
    // A key injected through the cordis config (usually `!!js process.env.…`)
    // cannot be edited from the browser: the config layer wins over the store.
    const configKey = readConfigValue(config.apiKey)
    const envKey = typeof process.env[API_KEY_ENV] === 'string' ? process.env[API_KEY_ENV] : ''
    if (typeof configKey === 'string' && configKey) {
      view.configured = true
      view.source = 'config'
      view.writable = false
    } else if (envKey) {
      view.configured = true
      if (!view.source) view.source = 'env'
      view.writable = false
    }
    if (!view.configured) view.source = ''
    return view
  }

  /**
   * Effective endpoint + where it came from; the page override wins.
   * `fallback` is what applies once the override is cleared, so the page can
   * tell the user which endpoint "reset to default" actually returns to.
   */
  function endpointView(prefs) {
    const base = endpointInfo(config)
    if (prefs.baseURLOverride) {
      return { effective: prefs.baseURLOverride, source: 'prefs', fallback: base.effective }
    }
    return base
  }

  let acpxCache = { at: 0, value: null }

  /** Cached `acpx --version` probe; `force` bypasses the cache. */
  async function acpxStatus({ force = false } = {}) {
    const now = Date.now()
    if (!force && acpxCache.value && now - acpxCache.at < ACPX_CACHE_MS) return acpxCache.value
    const probed = await checkAcpx({ bin: ACPX_BIN, timeoutMs: ACPX_CHECK_TIMEOUT_MS })
    const value = { bin: ACPX_BIN, ...probed }
    acpxCache = { at: Date.now(), value }
    return value
  }

  /** One `/state` body: everything the settings page renders. */
  async function snapshot() {
    const current = resolveConfig(config)
    const prefs = store.read()
    return buildState({
      version,
      provider: PROVIDER,
      entryId: name,
      endpoint: endpointView(prefs),
      credential: await credentialView(),
      acpx: await acpxStatus(),
      prefs,
      wireModels: current.wireModels ?? {},
      notes: {
        configSource: 'profile cordis 配置（cordis.patch.yml / --patch）',
        docs: 'docs/设置页.md',
      },
      tools: current.tools,
    })
  }

  // -------------------------------------------------------------------------
  // Command-tool authorization (the seven installed platform CLIs)
  // -------------------------------------------------------------------------

  // One child process per interactive authorization. The job Map lives in this
  // apply() closure on purpose: a plugin unload cannot leave a CLI waiting for
  // input forever, and no two login jobs can exist for the same platform.
  const loginJobs = createJobStore({ logger })
  ctx.effect(() => () => loginJobs.killAll(), 'dsh-acpx-bridge: login job cleanup')

  let agentsCache = { at: 0, value: null }
  /** One probe batch at a time: a second request reuses the running batch. */
  let agentsInFlight = null

  /**
   * Probe the seven platform CLIs concurrently. One slow or absent CLI cannot
   * delay the others: each probe owns its timeout and returns a result object
   * instead of throwing. Results are cached for {@link AGENTS_CACHE_MS}; a
   * credential write invalidates the cache and `?force=1` bypasses it.
   *
   * Overlapping requests are de-duplicated (the settings page and the plugins
   * card both mount on load), so at most one batch of 7 subprocesses runs at a
   * time, and a double-clicked 「全部检测」 reuses the batch already running.
   */
  async function agentsStatus({ force = false } = {}) {
    const startedAt = Date.now()
    if (!force && agentsCache.value !== null && startedAt - agentsCache.at < AGENTS_CACHE_MS) {
      return agentsCache.value
    }
    if (agentsInFlight !== null) return agentsInFlight
    agentsInFlight = (async () => {
      const probed = await Promise.all(AGENTS.map(async spec => {
        try {
          return await probeAgent(spec, { logger })
        } catch (error) {
          // probeAgent is documented as non-throwing; this is the last line of
          // defence so one broken CLI cannot blank the whole page.
          logger?.warn?.(`[acpx-bridge] agent probe ${spec.id} threw: ${error?.message ?? error}`)
          return {
            id: spec.id,
            name: spec.name,
            bin: spec.bin,
            installed: false,
            version: '',
            state: 'unknown',
            method: spec.auth?.kind ?? 'unknown',
            detail: `探测异常：${error?.message ?? error}`,
            actions: [],
            models: null,
            modelCount: 0,
            modelIds: [],
            modelsState: 'error',
            modelsHint: String(error?.message ?? error).slice(0, MAX_MODEL_HINT_CHARS),
            docs: spec.docs ?? '',
            error: String(error?.message ?? error),
          }
        }
      }))
      const value = { ok: true, agents: probed, probedAt: Date.now() }
      agentsCache = { at: Date.now(), value }
      return value
    })()
    try {
      return await agentsInFlight
    } finally {
      agentsInFlight = null
    }
  }

  /** A credential write/removal makes the cached probe stale. */
  function invalidateAgents() {
    agentsCache = { at: 0, value: null }
  }

  /**
   * One raw `/platforms` status batch: registry rows + preference overrides +
   * credential presence. Contains no credential value by construction (the
   * describe API returns presence/source/writability only).
   */
  async function platformStatus() {
    const prefs = store.read()
    const credentials = getCredentials()
    const views = {}
    for (const spec of PLATFORMS) {
      const view = { configured: false, source: '', writable: true }
      if (credentials && typeof credentials.describe === 'function') {
        try {
          const info = await credentials.describe(credentialRefFor(spec.id))
          view.configured = info?.configured === true
          view.source = typeof info?.source === 'string' ? info.source : ''
          view.writable = info?.writable !== false
        } catch (error) {
          logger?.warn?.(
            `[acpx-bridge][平台凭据][状态] describe ${spec.id} 平台失败: ${error?.message ?? error}`,
          )
        }
      }
      views[spec.id] = view
    }
    return buildPlatformsPayload({ prefs, credentials: views, env: process.env })
  }

  /** Set once the platform route exists; lets a prefs write invalidate its cache. */
  let platformCacheInvalidator = null

  /**
   * Tell the host's model catalogue to re-read the adapters, so the model
   * selector reflects a just-toggled model without a reload.
   * `llm/adapters-updated` is what this dsh build actually forwards to the
   * client; `llm/models-updated` is emitted as the task-level compatibility
   * name for external watchers.
   */
  function announceModels() {
    ctx.emit('llm/adapters-updated')
    ctx.emit('llm/models-updated', PROVIDER)
  }

  // Register the LLM adapter so configured models appear in dsh's model selector.
  const adapter = new AcpxBridgeAdapter({
    tools: () => resolveConfig(config).tools,
    prefs: () => store.read(),
    resolveConnection: async () => {
      const current = resolveConfig(config)
      const prefs = store.read()
      return {
        baseURL: prefs.baseURLOverride || current.baseURL,
        apiKey: await resolveApiKey(),
        wireModels: current.wireModels ?? {},
      }
    },
  })
  ctx.llm.registerAdapter([PROVIDER], adapter)
  announceModels()
  ctx.on('loader/volatile-update', () => announceModels())

  ctx.tools.register(defineTool({
    name: 'acpx_delegate',
    description:
      'Delegate a coding task to another AI coding agent through acpx (headless ACP client). ' +
      'Use this to parallelise work or hand a task to a specialised agent. ' +
      `Available agents: ${[...new Set([...agentChoices, ...KNOWN_AGENTS])].join(', ')}. ` +
      `Agent → models: ${tools.map(tool => `${tool.name}=[${(tool.models ?? []).join(', ')}]`).join('; ') || 'none'}. ` +
      'Models may be switched off on the acpx-bridge settings page; a switched-off model is refused here. ' +
      'When `model` is omitted, the platform\'s default model from the settings page (if any) is passed to acpx. ' +
      'Pass a self-contained task description — the child agent cannot see this conversation. ' +
      'For a throwaway run keep mode=exec; use mode=session with a `session` name to keep ' +
      'a persistent, resumable conversation scoped to the repo. ' +
      'Set format=json to get structured ACP events (tool calls, diffs), quiet for final text only.',
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: 'A complete, self-contained task description for the child agent.',
      },
      agent: {
        type: 'string',
        description:
          'acpx agent profile. Available: '
          + [...new Set([...agentChoices, ...KNOWN_AGENTS])].join(', ')
          + `. Defaults to the settings-page default, else ${defaultAgent}.`,
      },
      model: {
        type: 'string',
        enum: modelIds,
        description: `Optional model id for this agent, passed to acpx as --model and taking precedence over the settings page's default model. Choices: ${modelIds.join(', ') || 'none'}.`,
      },
      cwd: {
        type: 'string',
        description: 'Absolute working directory for the child agent (its repo root). Defaults to the dsh workspace.',
      },
      mode: {
        type: 'string',
        enum: ['exec', 'session'],
        description: 'exec = one-shot stateless run; session = persistent named conversation. Defaults to the settings-page default.'
      },
      session: {
        type: 'string',
        description: 'Session name (required for mode=session, e.g. "backend", "pr-842").',
      },
      approve: {
        type: 'string',
        enum: ['reads', 'all', 'none'],
        description: 'Permission policy: reads (auto-approve reads), all (auto-approve everything), none (deny all tool calls). Defaults to the settings-page default, else reads.',
      },
      format: {
        type: 'string',
        enum: ['quiet', 'json', 'text'],
        description: 'Output format: quiet (final assistant text), json (NDJSON ACP events), text (human readable). Defaults to the settings-page default, else quiet.',
      },
      timeoutMs: {
        type: 'number',
        description: `Timeout in milliseconds (${TIMEOUT_MIN_MS}..${TIMEOUT_MAX_MS}). Default ${TIMEOUT_DEFAULT_MS}, or the settings-page default.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          agent: { type: 'string' },
          mode: { type: 'string' },
          session: { type: 'string' },
          command: { type: 'string' },
          exitCode: { type: 'number' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          durationMs: { type: 'number' },
          diagnostic: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const head = value.ok
          ? `acpx → ${value.agent} (${value.mode})${value.session ? ` session=${value.session}` : ''} exited ${value.exitCode}`
          : `acpx → ${value.agent} FAILED: ${value.diagnostic || `exit ${value.exitCode}`}`
        const body = clip(value.stdout || '', MAX_RENDER_CHARS)
        return [{ type: 'text', text: body ? `${head}\n\n${body}` : head }]
      },
    },
    async execute(args, exec) {
      const started = Date.now()
      const prefs = store.read()
      const settingsDefaults = prefs.defaults ?? DEFAULT_PREFS.defaults
      const configuredAgent = settingsDefaults.agent && agentChoices.includes(settingsDefaults.agent)
        ? settingsDefaults.agent
        : defaultAgent
      const {
        task,
        agent = configuredAgent,
        model,
        cwd,
        mode = settingsDefaults.mode,
        session,
        approve = settingsDefaults.approve,
        format = settingsDefaults.format,
        timeoutMs = settingsDefaults.timeoutMs,
      } = args

      const base = {
        agent,
        mode,
        session: session || '',
        command: '',
        exitCode: -1,
        stdout: '',
        stderr: '',
        durationMs: 0,
      }

      // The settings page's per-platform default model applies when the caller
      // passes no `model`; an explicit argument always wins. A switched-off
      // model is refused here, whichever source named it: the tool's `enum`
      // cannot be updated live, so execution is the enforcement point.
      const platformPatch = prefs.platforms
        && typeof prefs.platforms === 'object'
        && prefs.platforms[agent]
        ? prefs.platforms[agent]
        : {}
      const chosenModel = effectiveDelegateModel({
        argModel: model,
        platformModel: platformPatch.model,
      })
      const effectiveModel = chosenModel.model
      const modelFromPlatform = chosenModel.source === 'platform'
      if (effectiveModel && isModelDisabled(prefs, effectiveModel)) {
        return {
          ...base,
          ok: false,
          diagnostic: `${modelFromPlatform ? '设置页默认模型' : 'model'} "${effectiveModel}" 已在 acpx-bridge 设置页停用（模型显示 → 开关）；请换用其它模型或在设置页重新启用`,
          durationMs: Date.now() - started,
        }
      }

      const configuredModels = new Map(
        resolveConfig(config).tools.map(tool => [tool.name, tool.models ?? []]),
      )
      const problem = agentArgProblem({
        agent,
        agentChoices,
        model: effectiveModel,
        toolModels: configuredModels,
        allowUnlistedModel: modelFromPlatform,
      })
      if (problem) {
        return { ...base, ok: false, diagnostic: problem, durationMs: Date.now() - started }
      }
      const platformEnv = await platformEnvForAgent(agent)

      // For session mode, best-effort create the named session first.
      if (mode === 'session' && session) {
        try {
          await execFileAsync(ACPX_BIN, buildSessionNewArgs(agent, session), {
            timeout: Math.min(Number(timeoutMs), 30_000),
            signal: exec.signal,
            maxBuffer: 1024 * 1024,
            env: { ...process.env, ...platformEnv.env },
          })
        } catch (error) {
          // Session may already exist — the send below still works.
          logger?.debug?.(`[acpx-bridge] session pre-create skipped: ${error?.message ?? error}`)
        }
      }

      let argv
      try {
        argv = buildAcpxArgs({ agent, task, cwd, mode, session, approve, format, model: effectiveModel })
      } catch (err) {
        return {
          ...base,
          ok: false,
          diagnostic: err.message,
          durationMs: Date.now() - started,
        }
      }
      base.command = [ACPX_BIN, ...argv].join(' ')

      try {
        const { stdout, stderr } = await execFileAsync(ACPX_BIN, argv, {
          cwd: cwd || undefined,
          timeout: Number(timeoutMs),
          signal: exec.signal,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, ...platformEnv.env },
        })
        return {
          ...base,
          ok: true,
          exitCode: 0,
          stdout: truncateForStore(redactSecretsList(stdout, platformEnv.secrets)),
          stderr: truncateForStore(redactSecretsList(stderr, platformEnv.secrets)),
          durationMs: Date.now() - started,
        }
      } catch (err) {
        // Let AbortError propagate per dsh tool contract.
        if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw err

        const timedOut = err?.killed || err?.code === 'ETIMEDOUT'
        const missing = err?.code === 'ENOENT'
        let diagnostic
        if (missing) {
          diagnostic = `acpx executable not found (${ACPX_BIN}). Install it with: npm install -g acpx@latest`
        } else if (timedOut) {
          diagnostic = `acpx timed out after ${timeoutMs}ms`
        } else {
          diagnostic = clip(err?.message || String(err), 1000)
        }
        return {
          ...base,
          ok: false,
          exitCode: err?.code ?? -1,
          stdout: truncateForStore(redactSecretsList(err?.stdout || '', platformEnv.secrets)),
          stderr: truncateForStore(redactSecretsList(err?.stderr || err?.message || '', platformEnv.secrets)),
          diagnostic: redactSecretsList(diagnostic, platformEnv.secrets),
          durationMs: Date.now() - started,
        }
      }
    },
  }))

  // A small companion tool: list configured command tools + their models.
  ctx.tools.register(defineTool({
    name: 'acpx_agents',
    description: 'List configured acpx command tools (agents), their models and whether each model is enabled, plus built-in agent profiles.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          tools: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                models: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      enabled: { type: 'boolean' },
                      placeholder: { type: 'boolean' },
                    },
                    additionalProperties: false,
                  },
                },
                enabledCount: { type: 'number' },
                totalCount: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          known: { type: 'array', items: { type: 'string' } },
          count: { type: 'number' },
          note: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `${value.count} configured tools:\n`
            + value.tools.map(tool =>
              `- ${tool.name} (${tool.enabledCount}/${tool.totalCount} enabled): `
              + (tool.models.length
                ? tool.models.map(model => `${model.enabled ? '✓' : '✗'} ${model.id}`).join(', ')
                : '(no models)'),
            ).join('\n')
            + `\n\nBuilt-in acpx agents: ${value.known.join(', ')}\n\n${value.note}`,
        },
      ],
    },
    async execute() {
      const current = resolveConfig(config).tools
      const prefs = store.read()
      const currentTools = current.map(tool => {
        const models = (tool.models ?? []).map(id => ({
          id,
          name: modelDisplayName(id, current, prefs),
          enabled: !isModelDisabled(prefs, id),
          placeholder: isPlaceholderModel(id),
        }))
        return {
          name: tool.name,
          models,
          enabledCount: models.filter(model => model.enabled).length,
          totalCount: models.length,
        }
      })
      return {
        tools: currentTools,
        known: KNOWN_AGENTS,
        count: currentTools.length,
        note: `Using acpx binary: ${ACPX_BIN}. LLM provider: ${PROVIDER}. Preferences: ${store.file}.`,
      }
    },
  }))

  // -------------------------------------------------------------------------
  // Settings-page HTTP surface (only when this deployment has a Web server)
  // -------------------------------------------------------------------------

  /** Probe the effective endpoint with the effective key. */
  async function verifyCurrentConnection() {
    const current = resolveConfig(config)
    const prefs = store.read()
    const enabled = enabledModelIds(current.tools, prefs)
    const model = enabled[0] ?? allModelIds(current.tools)[0] ?? ''
    if (!model) {
      return { ok: false, latencyMs: 0, model: '', status: 0, error: '没有配置任何模型，无法测试连接' }
    }
    return verifyConnection({
      baseURL: endpointView(prefs).effective,
      apiKey: await resolveApiKey(),
      model: toWireModel(model, current.wireModels),
      logger,
    })
  }

  // The routes live inside Connection's authenticated Fetch registry, not on a
  // bare Web route: the physical `/api` carrier admits a request (Host/Origin
  // fence + browser-session auth) before it ever reaches these handlers.
  ctx.inject(['connection'], (connCtx) => {
    const handlers = createApiHandlers({
      store,
      snapshot,
      verify: verifyCurrentConnection,
      acpxCheck: acpxStatus,
      onPrefsChanged: () => {
        announceModels()
        platformCacheInvalidator?.()
      },
      logger,
    })
    for (const route of handlers.routes) {
      connCtx.effect(
        () => connCtx.connection.fetch.register({
          path: route.path,
          methods: [...route.methods],
          requestBody: route.requestBody,
          fetch: route.fetch,
        }),
        `dsh-acpx-bridge: ${route.path} Fetch route`,
      )
    }

    // The seven-platform authorization surface (see agent-api.js for why the
    // agent id travels in the query/body instead of a `:id` path segment).
    const agentHandlers = createAgentHandlers({
      agentsStatus,
      jobs: loginJobs,
      onChanged: invalidateAgents,
      logger,
      secretsFor: spec => readAgentSecrets(spec, { logger }),
      platformEnvFor: specId => platformEnvForAgent(specId),
    })
    for (const route of agentHandlers.routes) {
      connCtx.effect(
        () => connCtx.connection.fetch.register({
          path: route.path,
          methods: [...route.methods],
          requestBody: route.requestBody,
          fetch: route.fetch,
        }),
        `dsh-acpx-bridge: ${route.path} Fetch route`,
      )
    }

    // The 「平台凭据」 surface: one GET route, 10s cache, invalidated by a
    // successful preference write (a credential write goes through the client
    // remote and re-fetches with ?force=1).
    const platformHandlers = createPlatformHandlers({ status: platformStatus, logger })
    platformCacheInvalidator = platformHandlers.invalidate
    for (const route of platformHandlers.routes) {
      connCtx.effect(
        () => connCtx.connection.fetch.register({
          path: route.path,
          methods: [...route.methods],
          requestBody: route.requestBody,
          fetch: route.fetch,
        }),
        `dsh-acpx-bridge: ${route.path} Fetch route`,
      )
    }
  })
}

export default { name, inject, apply }
