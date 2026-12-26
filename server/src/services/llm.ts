/**
 * llm 域：提供方目录、模型目录、端点发现。
 *
 * 数据来源两层：
 *   - 内置 catalog（`llm/catalog.ts`）：框架风格的 route 清单；
 *   - 用户配置（settings 命名空间 `llm-pi-ai`）：`{ providers: { [id]: profile } }`。
 *
 * `llm.providers` 返回两者的并集（用户声明但内置没有的 route 也会出现，
 * 否则配置面无法编辑它）；`llm.discoverModels` 走网络，支持 anthropic-messages，
 * 这正是官方 pi-ai 在 Wexora 设置页报「has no model listing」的补足点。
 */
import type { SettingsService } from './settings.js'
import type { CredentialsService } from './credentials.js'
import {
  allBuiltinProviders,
  builtinProvider,
  readProviderCatalogOverrides,
  saveProviderCatalogOverrides,
  type CatalogModel,
  type CatalogProvider,
} from '../llm/catalog.js'
import { discover, isListable, type DiscoveredModel, type DiscoverRequest } from '../llm/protocols.js'
import { arrayNode, compileSchema, dictNode, leaves, objectNode, unionNode } from '../settings/schema.js'
import type { SchemaNode } from '../settings/schema.js'
import { RpcFailure } from '../rpc/protocol.js'

export const LLM_SETTINGS_NS = 'llm-pi-ai'

/** 设置里的一个提供方 profile（用户层）。 */
export interface StoredProfile {
  displayName?: string
  apiKeyEnv?: string
  api?: string
  baseURL?: string
  models?: DiscoveredModel[]
  modelOverrides?: Record<string, unknown>
  retryPolicy?: unknown
  [key: string]: unknown
}

/** llm.providers 的一行。 */
export interface ConfigurableProvider {
  provider: string
  displayName: string
  settingsNs: string
  settingsPath: string[]
  active: boolean
  declared?: boolean
  /** L-13：最近一次 llm.health 探测结果（未探测过则缺省）。 */
  lastHealth?: { ok: boolean; latencyMs: number; checkedAt: number; error?: string }
}

export interface ModelCatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: { efforts: string[]; defaultEffort?: string }
}

export interface ModelProviderGroup {
  id: string
  name: string
  models: ModelCatalogModel[]
}

export interface ModelCatalogFailure {
  id: string
  name: string
  message: string
}

interface LlmSettingsShape {
  providers?: Record<string, StoredProfile>
}

export class LlmService {
  private readonly lastProbe = new Map<string, { ok: boolean; latencyMs: number; checkedAt: number; error?: string }>()

  constructor(
    private readonly settings: SettingsService,
    private readonly credentials: CredentialsService,
  ) {
    this.registerNamespace()
  }

  /** 注册 `llm-pi-ai` 命名空间（schema 供设置页渲染，base 为空）。 */
  private registerNamespace(): void {
    this.settings.register({
      ns: LLM_SETTINGS_NS,
      schema: compileSchema(objectNode({ providers: dictNode(profileSchema()) })),
      base: { providers: {} },
      applies: 'live',
      secretPaths: [],
    })
  }

  /** 读取用户配置的 providers（原样）。 */
  private storedProviders(): Record<string, StoredProfile> {
    const value = this.settings.value<LlmSettingsShape>(LLM_SETTINGS_NS)
    const providers = value.providers
    return isPlainObject(providers) ? (providers as Record<string, StoredProfile>) : {}
  }

  /** 一个 route 的合并 profile：内置兜底 + 用户覆盖。 */
  private resolveProfile(provider: string, stored: StoredProfile | undefined): { displayName: string; api: string; baseURL: string; models: DiscoveredModel[] } {
    const builtin = builtinProvider(provider)
    const displayName = stored?.displayName ?? builtin?.name ?? provider
    const api = stored?.api ?? builtin?.api ?? 'openai-completions'
    const baseURL = stored?.baseURL ?? builtin?.baseUrl ?? ''
    // 空数组表示「用户没有显式登记模型」，应回退到内置目录；只有非空数组
    // 才整体替换。否则「添加提供方只填 API 密钥」会写成 models: []，
    // 该 route 在模型选择器里凭空消失（用户反馈的「只能显示一个」）。
    const models = stored?.models !== undefined && stored.models.length > 0
      ? stored.models
      : builtin?.models ?? []
    return { displayName, api, baseURL, models }
  }

  /** llm.providers：内置目录 + 用户声明的 route。 */
  providers(): ConfigurableProvider[] {
    const stored = this.storedProviders()
    const entries = new Map<string, ConfigurableProvider>()
    for (const provider of allBuiltinProviders()) {
      const lastHealth = this.lastProbe.get(provider.id)
      entries.set(provider.id, {
        provider: provider.id,
        displayName: provider.name,
        settingsNs: LLM_SETTINGS_NS,
        settingsPath: ['providers', provider.id],
        active: this.isActive(provider.id),
        declared: false,
        ...(lastHealth === undefined ? {} : { lastHealth }),
      })
    }
    for (const [id, profile] of Object.entries(stored)) {
      const builtin = builtinProvider(id)
      const lastHealth = this.lastProbe.get(id)
      entries.set(id, {
        provider: id,
        displayName: profile.displayName ?? builtin?.name ?? id,
        settingsNs: LLM_SETTINGS_NS,
        settingsPath: ['providers', id],
        active: this.isActive(id),
        declared: builtin === undefined,
        ...(lastHealth === undefined ? {} : { lastHealth }),
      })
    }
    return [...entries.values()]
  }

  /** route 是否可用：有模型（内置或已登记）且凭据满足。 */
  private isActive(provider: string): boolean {
    const stored = this.storedProviders()
    const profile = this.resolveProfile(provider, stored[provider])
    if (profile.models.length === 0) return false
    // 与 resolveRoute 同一条凭据解析链：用户没写 apiKeyEnv 的内置 route
    // 回退到内置 envKey，否则「已登记 + 环境变量有 key」仍被判为不可用。
    const ref = stored[provider]?.apiKeyEnv ?? builtinProvider(provider)?.envKey
    if (ref === undefined) return true
    return this.credentials.resolve(ref) !== undefined
  }

  /**
   * route 是否「已登记」：只有用户在设置里显式添加过（有 profile）才算。
   *
   * 环境变量只作为凭据来源，不再自动把内置 provider 登记进模型列表 ——
   * 否则机器上存在 DEEPSEEK_API_KEY 时，对话里就会凭空冒出 deepseek 模型。
   * 内置目录只是「可以添加的候选」，设置页照旧列出全部候选供添加。
   */
  private isRegistered(provider: string): boolean {
    return this.storedProviders()[provider] !== undefined
  }

  /** 供会话层判断「这个 route 是不是用户登记过的」。 */
  registered(provider: string): boolean {
    return this.isRegistered(provider)
  }

  /**
   * 已登记且可用的第一个 route 的默认模型。
   *
   * 会话没选模型时兜底用它，而不是写死的 deepseek —— 否则用户登记了提供方，
   * 对话页仍停在「当前模型不可用，请先选择模型」的死锁里。
   */
  defaultSelection(): { provider: string; model: string; reasoningEffort?: string } | undefined {
    for (const entry of this.providers()) {
      if (!entry.active || !this.isRegistered(entry.provider)) continue
      const profile = this.resolveProfile(entry.provider, this.storedProviders()[entry.provider])
      const first = profile.models[0]
      if (first === undefined) continue
      return { provider: entry.provider, model: first.id }
    }
    return undefined
  }

  /** llm.models：每个「已登记」route 的模型分组。
   *
   * 这里不再要求凭据已配置：模型选择器要能把用户登记过的全部 route 与模型
   * 都列出来（缺密钥的 route 由运行时给出明确错误，而不是在目录里凭空消失）。
   * 只有「登记了但没有模型」的 route 才进 failures。
   */
  models(): { groups: ModelProviderGroup[]; failures: ModelCatalogFailure[] } {
    const stored = this.storedProviders()
    const groups: ModelProviderGroup[] = []
    const failures: ModelCatalogFailure[] = []
    for (const entry of this.providers()) {
      if (!this.isRegistered(entry.provider)) continue
      const profile = this.resolveProfile(entry.provider, stored[entry.provider])
      const models: ModelCatalogModel[] = profile.models.map((model) => toCatalogModel(model))
      if (models.length === 0) {
        failures.push({ id: entry.provider, name: entry.displayName, message: '未登记模型' })
        continue
      }
      groups.push({ id: entry.provider, name: entry.displayName, models })
    }
    return { groups, failures }
  }

  /** L-13：从 URL 拉取目录 JSON 并合并写入 `<dataDir>/provider-catalog.json`（用户/企业覆盖）。 */
  async importCatalogFromUrl(rawUrl: string): Promise<{ imported: number; total: number; file: string }> {
    const trimmed = rawUrl.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new RpcFailure('bad-request', '目录 URL 非法', { issues: ['url'] })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new RpcFailure('bad-request', '目录 URL 仅支持 http/https', { issues: ['url'] })
    }
    const res = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new RpcFailure('bad-request', `目录下载失败（HTTP ${res.status}）`)
    const payload = (await res.json()) as { providers?: unknown }
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.providers) ? payload.providers : []
    const valid = list.filter(
      (item): item is CatalogProvider =>
        item !== null && typeof item === 'object' &&
        typeof (item as CatalogProvider).id === 'string' && (item as CatalogProvider).id.length > 0 &&
        typeof (item as CatalogProvider).baseUrl === 'string' &&
        typeof (item as CatalogProvider).api === 'string' &&
        Array.isArray((item as CatalogProvider).models),
    )
    if (valid.length === 0) throw new RpcFailure('bad-request', '目录 JSON 未包含合法 providers（需 id / baseUrl / api / models）')
    const merged = [...readProviderCatalogOverrides()]
    for (const item of valid) {
      const idx = merged.findIndex((p) => p.id === item.id)
      const next = { ...item, name: item.name || item.id } as CatalogProvider
      if (idx >= 0) merged[idx] = next
      else merged.push(next)
    }
    saveProviderCatalogOverrides(merged)
    const { providerCatalogOverrideFile } = await import('../llm/catalog.js')
    return { imported: valid.length, total: allBuiltinProviders().length, file: providerCatalogOverrideFile() }
  }

  /**
   * 模型健康检查（P1-19）：对每个已登记的 provider 做一次模型发现，
   * 返回可用性 / 延迟 / 错误。只读，不发起对话。
   */
  async health(): Promise<{
    providers: Array<{ id: string; name: string; ok: boolean; latencyMs: number; error?: string }>
  }> {
    const out: Array<{ id: string; name: string; ok: boolean; latencyMs: number; error?: string }> = []
    for (const entry of this.providers()) {
      if (!entry.active || !this.isRegistered(entry.provider)) continue
      const started = Date.now()
      try {
        const route = this.resolveRoute(entry.provider)
        if (route.apiKey === undefined || route.apiKey.length === 0) {
          throw new Error('缺少 API Key')
        }
        await this.discoverModels(
          { settingsNs: 'llm-pi-ai', provider: entry.provider },
          AbortSignal.timeout(8_000),
        )
        const okRow = { id: entry.provider, name: entry.displayName, ok: true, latencyMs: Date.now() - started }
        out.push(okRow)
        this.lastProbe.set(entry.provider, { ok: true, latencyMs: okRow.latencyMs, checkedAt: Date.now() })
      } catch (error) {
        const failRow = {
          id: entry.provider,
          name: entry.displayName,
          ok: false,
          latencyMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        }
        out.push(failRow)
        this.lastProbe.set(entry.provider, { ok: false, latencyMs: failRow.latencyMs, checkedAt: Date.now(), error: failRow.error })
      }
    }
    return { providers: out }
  }

  /**
   * llm.discoverModels：设置页「获取可用模型」的语义。
   *
   * 端点解析顺序：表单当前显示的 baseURL → 该 route 已配置的 baseURL →
   * 内置目录的默认端点。都没有才回退到已安装模型（只读场景），再不行报错。
   * 表单没填 baseURL 不代表不能发现：内置 route 的端点是已知的。
   */
  async discoverModels(request: DiscoverRequest, signal?: AbortSignal): Promise<{ models: DiscoveredModel[] }> {
    const stored = this.storedProviders()
    const provider = request.provider
    const profile = provider !== undefined ? this.resolveProfile(provider, stored[provider]) : undefined
    const baseURL = request.baseURL?.trim() || profile?.baseURL || ''
    const hasEndpoint = baseURL.length > 0
    if (!hasEndpoint) {
      if (provider !== undefined && provider.length > 0) {
        const installed = profile?.models ?? []
        if (installed.length > 0) return { models: installed.map((model) => ({ ...model })) }
      }
      throw new RpcFailure('model-discovery-failed', '请先填写 API 地址', {
        settingsNs: request.settingsNs,
      })
    }
    const api = request.api ?? profile?.api ?? 'openai-completions'
    if (!isListable(api)) {
      throw new RpcFailure(
        'model-discovery-failed',
        `协议 "${api}" 不支持模型清单读取，请手动登记模型`,
        { settingsNs: request.settingsNs },
      )
    }
    // 表单没带密钥时用已保存的凭据，否则已配置的 key 每次都要重填才能发现。
    const apiKey = request.apiKey ?? (provider !== undefined
      ? this.credentials.resolve(stored[provider]?.apiKeyEnv ?? builtinProvider(provider)?.envKey)
      : undefined)
    const result = await discover({
      settingsNs: request.settingsNs,
      provider,
      baseURL,
      api,
      apiKey,
    }, undefined, signal)
    if (!result.ok) {
      throw new RpcFailure('model-discovery-failed', result.error ?? '未获取到模型列表', {
        settingsNs: request.settingsNs,
        ...(request.baseURL === undefined ? {} : { baseURL: request.baseURL }),
      })
    }
    return { models: result.models }
  }

  /** 供会话层使用：解析 route 的端点与凭据。 */
  resolveRoute(provider: string): {
    api: string
    baseURL: string
    apiKey: string | undefined
    models: DiscoveredModel[]
    /**
     * G-3 / L-5：用户为该 provider 配置的重试策略（`retryPolicy` 此前是死字段，
     * 全仓无消费者）。字段非法时由 `normalizeRetryPolicy()` 兜底。
     */
    retryPolicy?: Partial<{ maxRetries: number; initialDelayMs: number; maxDelayMs: number; jitterRatio: number }>
    /** L-2：该 provider 的默认单次输出上限（`defaultMaxTokens`，此前是死配置）。 */
    defaultMaxTokens?: number
  } {
    const stored = this.storedProviders()
    const profile = this.resolveProfile(provider, stored[provider])
    // 用户登记时没填 apiKeyEnv 的内置 provider：回退到内置 envKey，
    // 否则设置页显示「已登记」、对话时 apiKey 却是 undefined。
    const apiKey = this.credentials.resolve(stored[provider]?.apiKeyEnv ?? builtinProvider(provider)?.envKey)
    const raw = stored[provider]?.retryPolicy
    const retryPolicy =
      typeof raw === 'object' && raw !== null
        ? (raw as Partial<{ maxRetries: number; initialDelayMs: number; maxDelayMs: number; jitterRatio: number }>)
        : undefined
    const defaultMaxTokens = this.readPositiveNumber(stored[provider]?.defaultMaxTokens)
    return {
      api: profile.api,
      baseURL: profile.baseURL,
      apiKey,
      models: profile.models,
      retryPolicy,
      ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
    }
  }

  /**
   * L-2 / L-3：某个 `(provider, model)` 的上下文窗口与单次输出上限。
   *
   * 解析优先级（用户显式值永远压过内置目录）：
   *   1. `modelOverrides[model]`（设置页里给单个模型改的上下文 / 输出上限）；
   *   2. `stored.models[]`（用户登记模型时填的值）；
   *   3. `profile.defaultContextWindow` / `profile.defaultMaxTokens`；
   *   4. 内置目录 `BUILTIN_PROVIDERS` 的模型条目；
   *   5. 都没有 → 返回 `undefined`（调用方各自兜底：窗口 128K、输出不设限）。
   *
   * 之前 `sessions.ts` 只查 `BUILTIN_PROVIDERS`，用户在设置里把某个模型改成
   * 1,048,576 窗口完全不生效：长上下文模型被过早摘要，32K 模型则被允许喂
   * 102K 历史后必然撞上游 400。`defaultMaxTokens` 更是全仓无消费者。
   */
  limits(provider: string, model: string): { contextWindow?: number; maxTokens?: number } {
    const stored = this.storedProviders()
    const profile = stored[provider]
    const overrides = profile?.modelOverrides
    if (typeof overrides === 'object' && overrides !== null) {
      const override = (overrides as Record<string, unknown>)[model]
      if (typeof override === 'object' && override !== null) {
        const record = override as Record<string, unknown>
        const contextWindow = this.readPositiveNumber(record.contextWindow)
        const maxTokens = this.readPositiveNumber(record.maxTokens)
        if (contextWindow !== undefined || maxTokens !== undefined) {
          return {
            ...(contextWindow === undefined ? {} : { contextWindow }),
            ...(maxTokens === undefined ? {} : { maxTokens }),
          }
        }
      }
    }
    const registered = profile?.models?.find((item) => item.id === model)
    const contextWindow =
      this.readPositiveNumber(registered?.contextWindow) ?? this.readPositiveNumber(profile?.defaultContextWindow)
    const maxTokens = this.readPositiveNumber(registered?.maxTokens) ?? this.readPositiveNumber(profile?.defaultMaxTokens)
    const builtin = builtinProvider(provider)?.models.find((item) => item.id === model)
    const resolvedWindow = contextWindow ?? builtin?.contextWindow
    const resolvedMax = maxTokens ?? builtin?.maxTokens
    return {
      ...(resolvedWindow === undefined ? {} : { contextWindow: resolvedWindow }),
      ...(resolvedMax === undefined ? {} : { maxTokens: resolvedMax }),
    }
  }

  /** 只接受 > 0 的有限数字；设置页允许留空 / 填 0 表示「不限制」。 */
  private readPositiveNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
  }
}

function toCatalogModel(model: DiscoveredModel): ModelCatalogModel {
  return {
    id: model.id,
    name: model.name ?? model.id,
    ...(model.contextWindow === undefined ? {} : { description: formatContextLabel(model.contextWindow) }),
  }
}

function formatContextLabel(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return `上下文 ${tokens}`
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `上下文 ${Number.isInteger(m) ? m : Number(m.toFixed(2))}M`
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000
    return `上下文 ${Number.isInteger(k) ? k : Number(k.toFixed(1))}K`
  }
  return `上下文 ${tokens}`
}

/**
 * 一个提供方 profile 的 schema（对齐 `llm-pi-ai` 的 profile 段）。
 *
 * `models` 是模型清单：空数组表示「用该 route 的内置目录」，非空则整体替换。
 * `api` 是协议并集 —— 设置页的「API 协议」下拉就是读这个 union 的常量值。
 */
function profileSchema(): SchemaNode {
  const modelEntry = objectNode({
    id: leaves.string(),
    name: leaves.string(),
    contextWindow: leaves.number({ step: 1, min: 1 }),
    maxTokens: leaves.number({ step: 1, min: 1 }),
  })
  const modelOverride = objectNode({
    name: leaves.string(),
    contextWindow: leaves.number({ step: 1, min: 1 }),
    maxTokens: leaves.number({ step: 1, min: 1 }),
  })
  return objectNode({
    apiKeyEnv: { type: 'string', meta: { role: 'credential-ref' } },
    displayName: leaves.string(),
    api: unionNode([
      leaves.const('openai-completions'),
      leaves.const('openai-responses'),
      leaves.const('anthropic-messages'),
      leaves.const('ollama'),
      // P1-6：Gemini / Azure / Bedrock。
      leaves.const('gemini-generateContent'),
      leaves.const('azure-openai'),
      leaves.const('bedrock-converse'),
    ]),
    baseURL: leaves.string(),
    models: arrayNode(modelEntry),
    modelOverrides: dictNode(modelOverride),
    defaultContextWindow: leaves.number({ step: 1, min: 1, default: 262_144 }),
    defaultMaxTokens: leaves.number({ step: 1, min: 1, default: 32_768 }),
    headers: dictNode(leaves.string()),
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 供 catalog 类型引用（避免未使用告警）。 */
export type { CatalogModel }
