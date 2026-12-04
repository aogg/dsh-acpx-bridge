/**
 * dsh LLM adapter backed by the acpx-bridge OpenAI-compatible endpoint.
 *
 * It advertises every model declared under the configured command tools (minus
 * the ones switched off on the settings page) so the dsh model selector can
 * pick one, then streams calls through the shared openai-stream module.
 *
 * The connection — endpoint (with the settings page override) and the API key
 * resolved from the credential seam — is recomputed on EVERY call instead of
 * being snapshotted at registration: saving a key or editing the endpoint on
 * the settings page must reach the very next request without a plugin restart.
 */

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { toWireModel } from './config.js'
import { getPlatform } from './platforms.js'
import {
  DEFAULT_PREFS,
  enabledModelIds,
  isModelDisabled,
  isPlaceholderModel,
  modelDisplayName,
} from './prefs.js'
import { streamChatCompletion } from './openai-stream.js'

const DEFAULT_CONTEXT_WINDOW = 131072
const DEFAULT_MAX_TOKENS = 8192

/** Shown verbatim inside every guidance message: where the fix lives. */
const SETTINGS_HINT = '左下角「设置」→「acpx-bridge」'

/**
 * Human platform names that declare `model` under a command tool. Uses the
 * registry display name when one exists, otherwise the configured tool name.
 * At most six names; more become "A、B… 等 N 个平台".
 */
export function platformNamesForModel(model, tools) {
  const names = []
  for (const tool of tools ?? []) {
    if (!(tool?.models ?? []).includes(model)) continue
    const name = getPlatform(tool.name)?.name || String(tool.name ?? '').trim()
    if (!name || names.includes(name)) continue
    names.push(name)
  }
  if (names.length === 0) return '所属平台'
  if (names.length > 6) return `${names.slice(0, 6).join('、')} 等 ${names.length} 个平台`
  return names.join('、')
}

/**
 * The pre-flight refusal for one model, or null when it is usable.
 * Order matters: a disabled model must report "disabled" even when it is also
 * the `default` placeholder.
 * @returns `{ code, message }` or null.
 */
export function modelSetupError(model, prefs, tools) {
  if (isModelDisabled(prefs, model)) {
    return {
      code: 'MODEL_DISABLED',
      message:
        `模型「${model}」已在设置页停用。\n`
        + `请打开${SETTINGS_HINT}→「模型显示」，重新启用该模型后回到对话重试。`,
    }
  }
  if (isPlaceholderModel(model)) {
    return {
      code: 'MODEL_UNCONFIGURED',
      message:
        `模型「${model}」还没有配置好：它只是占位模型，所属平台还没有探测到真实模型。\n`
        + `请打开${SETTINGS_HINT}→「平台凭据」或「命令工具授权」，为这些平台完成登录或密钥配置：`
        + `${platformNamesForModel(model, tools)}。\n`
        + '配置完成后回到对话，重新选择模型再试。',
    }
  }
  return null
}

/** Appended to an AUTH failure so the user knows both places to check. */
export const AUTH_ERROR_HINT =
  '请检查 设置 → acpx-bridge → 授权：模型端点 的密钥。'
  + '如果这个模型来自某个平台，请同时到「平台凭据」检查该平台的密钥或登录状态。'

export class AcpxBridgeAdapter extends LlmAdapter {
  /**
   * @param resolved.tools - tool list, or a function returning the current one.
   * @param resolved.prefs - preference document, or a function returning it.
   * @param resolved.baseURL - static endpoint (legacy/plain construction).
   * @param resolved.apiKey - static key (legacy/plain construction).
   * @param resolved.wireModels - static wire mapping.
   * @param resolved.resolveConnection - async () => `{ baseURL, apiKey, wireModels }`;
   *   when present it wins and is awaited per call.
   */
  constructor(resolved = {}) {
    super()
    this.init = resolved
    this.tools = resolved.tools ?? []
    this.prefsSource = resolved.prefs ?? null
    this.connection = {
      baseURL: resolved.baseURL,
      apiKey: resolved.apiKey,
      wireModels: resolved.wireModels ?? {},
    }
  }

  currentTools() {
    return typeof this.tools === 'function' ? this.tools() : this.tools
  }

  currentPrefs() {
    if (typeof this.prefsSource === 'function') return this.prefsSource() ?? DEFAULT_PREFS
    return this.prefsSource ?? DEFAULT_PREFS
  }

  /** The connection for the next request: async because the key resolves per call. */
  async connectionFor() {
    if (typeof this.init.resolveConnection === 'function') return this.init.resolveConnection()
    return this.connection
  }

  providerInfo(provider) {
    return { id: provider, name: 'acpx-bridge' }
  }

  async listModels(provider) {
    const tools = this.currentTools()
    const prefs = this.currentPrefs()
    return enabledModelIds(tools, prefs).map(id => ({
      provider,
      id,
      name: modelDisplayName(id, tools, prefs),
      description: 'acpx-bridge / OpenAI-compatible endpoint',
      inputModalities: ['text'],
    }))
  }

  async resolveModel(provider, model, _signal) {
    const prefs = this.currentPrefs()
    const tools = this.currentTools()
    const problem = modelSetupError(model, prefs, tools)
    if (problem !== null) throw new LlmError(problem.message, problem.code)
    return {
      provider,
      id: model,
      name: modelDisplayName(model, tools, prefs),
      inputModalities: ['text'],
      context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
    }
  }

  /**
   * `stream` keeps the adapter contract (an AsyncIterable returned
   * synchronously) while awaiting the per-call connection inside the generator.
   */
  async *stream(options) {
    // Callers are supposed to run resolveModel first; repeat the check here so
    // a caller that skips it still gets the actionable Chinese guidance.
    const problem = modelSetupError(options.model, this.currentPrefs(), this.currentTools())
    if (problem !== null) throw new LlmError(problem.message, problem.code)
    const connection = await this.connectionFor()
    try {
      yield* streamChatCompletion(
        { ...options, wireModel: toWireModel(options.model, connection.wireModels) },
        connection,
      )
    } catch (error) {
      if (error instanceof LlmError && error.code === 'AUTH') {
        // Wrap, never swallow: the original error stays the cause and the code
        // stays AUTH so routing/retry policy does not change.
        const status = Number.isInteger(error.failure?.status) ? error.failure.status : undefined
        throw new LlmError(`${error.message}\n${AUTH_ERROR_HINT}`, 'AUTH', {
          cause: error,
          ...(status === undefined ? {} : { status }),
        })
      }
      throw error
    }
  }
}
