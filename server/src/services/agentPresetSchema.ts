/**
 * Agent 预设 schema v2 + 官方 `agent.cordis.yml` 兼容层（P1-1 / P1-3）。
 *
 * 两种文档形态：
 *   1. `wexora.agent-preset/v2`：Wexora 的组装单元（模型 / 工具 / 权限 / 技能 /
 *      MCP / 插件 / 提示词层 / 预算 / eval / 兼容性）。YAML 映射。
 *   2. 官方 Cordis 组装：顶层是插件行列表（`- plugin: ...`）。目录名即 id，
 *      展示文本放在旁边的 `preset.yml`。我们保留原文，并在 `resolve()` 里
 *      给出 `format: 'cordis'`，不尝试把插件行翻译成 v2 字段。
 *
 * 解析失败不抛：返回 `broken` 原因，让 `list()` 能列出坏预设而不是静默跳过。
 */
import yaml from 'js-yaml'
import semver from 'semver'

export const PRESET_SCHEMA = 'wexora.agent-preset/v2'
export const PRESET_COMPOSITION_FILE = 'agent.cordis.yml'
export const PRESET_METADATA_FILE = 'preset.yml'
export const PRESET_DOCUMENT_FILE = 'prompt.md'

/** 目录名即 id；也是路径段，因此是包含边界而非风格约定。 */
export const PRESET_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

export type PresetTrust = 'system' | 'user'
export type PresetFormat = 'cordis' | 'wexora-v2' | 'legacy'
export type PresetSandboxProfile = 'none' | 'workspace' | 'full'

export interface AgentPresetModelConfig {
  default?: string
  fallback?: string[]
  temperature?: number
  thinkingBudget?: number
  contextBudget?: number
}

export interface AgentPresetToolsConfig {
  allow?: string[]
  deny?: string[]
  requireApproval?: string[]
}

export interface AgentPresetPermissionsConfig {
  sandbox?: PresetSandboxProfile
  writeScope?: string[]
  network?: string | string[]
}

export interface AgentPresetApprovalConfig {
  policy?: string
  timeoutMs?: number
}

export interface AgentPresetSkillsConfig {
  include?: string[]
  exclude?: string[]
  allowedTools?: string[]
}

export interface AgentPresetMcpConfig {
  servers?: string[]
}

export interface AgentPresetPluginsConfig {
  enable?: string[]
  disable?: string[]
}

export interface AgentPresetMemoryConfig {
  scope?: string
  recall?: number
}

export interface AgentPresetSubagentsConfig {
  templates?: string[]
  maxConcurrent?: number
}

export interface AgentPresetWorkflowConfig {
  id?: string
  maxTurns?: number
}

export interface AgentPresetLimitsConfig {
  maxTurns?: number
  maxCostUsd?: number
}

export interface AgentPresetEvalConfig {
  suite?: string
}

export interface AgentPresetCompatibilityConfig {
  minWexoraVersion?: string
  dsh?: string
}

export interface AgentPresetConfig {
  schema: typeof PRESET_SCHEMA
  id?: string
  name?: string
  description?: string
  version?: number
  trust?: PresetTrust
  model?: AgentPresetModelConfig
  tools?: AgentPresetToolsConfig
  permissions?: AgentPresetPermissionsConfig
  approval?: AgentPresetApprovalConfig
  skills?: AgentPresetSkillsConfig
  mcp?: AgentPresetMcpConfig
  plugins?: AgentPresetPluginsConfig
  promptLayers?: string[]
  memory?: AgentPresetMemoryConfig
  subagents?: AgentPresetSubagentsConfig
  workflow?: AgentPresetWorkflowConfig
  limits?: AgentPresetLimitsConfig
  eval?: AgentPresetEvalConfig
  compatibility?: AgentPresetCompatibilityConfig
  /** 前向兼容：未知顶层字段原样保留。 */
  [key: string]: unknown
}

export interface ParsedPresetDocument {
  id: string
  format: PresetFormat
  config: AgentPresetConfig
  /** 原文（Cordis 组装或 v2 YAML），`read()` 逐字返回。 */
  composition: string
  /** 运行时注入的提示词正文（v2 按 promptLayers 顺序拼接）。 */
  prompt: string
  layers: Record<string, string>
  issues: string[]
  broken?: string
  compatible: boolean
}

const KNOWN_KEYS = new Set([
  'schema',
  'id',
  'name',
  'description',
  'version',
  'trust',
  'model',
  'tools',
  'permissions',
  'approval',
  'skills',
  'mcp',
  'plugins',
  'promptLayers',
  'memory',
  'subagents',
  'workflow',
  'limits',
  'eval',
  'compatibility',
])

const V2_HINTS = new Set([
  'model',
  'tools',
  'permissions',
  'approval',
  'skills',
  'mcp',
  'plugins',
  'promptLayers',
  'memory',
  'subagents',
  'workflow',
  'limits',
  'eval',
  'compatibility',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  const number = asNumber(value)
  return number !== undefined && Number.isInteger(number) && number > 0 ? number : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  const number = asNumber(value)
  return number !== undefined && number > 0 ? number : undefined
}

function asTrust(value: unknown): PresetTrust | undefined {
  return value === 'system' || value === 'user' ? value : undefined
}

function asSandbox(value: unknown): PresetSandboxProfile | undefined {
  return value === 'none' || value === 'workspace' || value === 'full' ? value : undefined
}

function normalizeModel(value: unknown, issues: string[]): AgentPresetModelConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetModelConfig = {}
  const fallback = asStringArray(value.fallback)
  if (fallback !== undefined) out.fallback = fallback
  const temperature = asNumber(value.temperature)
  if (temperature !== undefined) {
    if (temperature < 0 || temperature > 2) issues.push('model.temperature 应在 0..2 之间')
    else out.temperature = temperature
  }
  const thinkingBudget = asPositiveInt(value.thinkingBudget)
  if (thinkingBudget !== undefined) out.thinkingBudget = thinkingBudget
  const contextBudget = asPositiveInt(value.contextBudget)
  if (contextBudget !== undefined) out.contextBudget = contextBudget
  const fallbackDefault = asNonEmptyString(value.default)
  if (fallbackDefault !== undefined) out.default = fallbackDefault
  return out
}

function normalizeTools(value: unknown, issues: string[]): AgentPresetToolsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetToolsConfig = {}
  for (const key of ['allow', 'deny', 'requireApproval'] as const) {
    const list = asStringArray(value[key])
    if (list !== undefined) out[key] = list
  }
  return out
}

function normalizePermissions(value: unknown, issues: string[]): AgentPresetPermissionsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetPermissionsConfig = {}
  const sandbox = asSandbox(value.sandbox)
  if (sandbox !== undefined) out.sandbox = sandbox
  else if (value.sandbox !== undefined) issues.push('permissions.sandbox 只能是 none / workspace / full')
  const writeScope = asStringArray(value.writeScope)
  if (writeScope !== undefined) out.writeScope = writeScope
  const network = asNonEmptyString(value.network)
  if (network !== undefined) out.network = network
  else {
    const networkList = asStringArray(value.network)
    if (networkList !== undefined && networkList.length > 0) out.network = networkList
  }
  return out
}

function normalizeApproval(value: unknown, issues: string[]): AgentPresetApprovalConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetApprovalConfig = {}
  const policy = asNonEmptyString(value.policy)
  if (policy !== undefined) out.policy = policy
  const timeoutMs = asPositiveInt(value.timeoutMs)
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs
  return out
}

function normalizeSkills(value: unknown, issues: string[]): AgentPresetSkillsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetSkillsConfig = {}
  for (const key of ['include', 'exclude', 'allowedTools'] as const) {
    const list = asStringArray(value[key])
    if (list !== undefined) out[key] = list
  }
  return out
}

function normalizeMcp(value: unknown, issues: string[]): AgentPresetMcpConfig {
  if (!isRecord(value)) return {}
  const servers = asStringArray(value.servers)
  return servers === undefined ? {} : { servers }
}

function normalizePlugins(value: unknown, issues: string[]): AgentPresetPluginsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetPluginsConfig = {}
  const enable = asStringArray(value.enable)
  const disable = asStringArray(value.disable)
  if (enable !== undefined) out.enable = enable
  if (disable !== undefined) out.disable = disable
  return out
}

function normalizeMemory(value: unknown, issues: string[]): AgentPresetMemoryConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetMemoryConfig = {}
  const scope = asNonEmptyString(value.scope)
  if (scope !== undefined) out.scope = scope
  const recall = asPositiveInt(value.recall)
  if (recall !== undefined) out.recall = recall
  return out
}

function normalizeSubagents(value: unknown, issues: string[]): AgentPresetSubagentsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetSubagentsConfig = {}
  const templates = asStringArray(value.templates)
  if (templates !== undefined) out.templates = templates
  const maxConcurrent = asPositiveInt(value.maxConcurrent)
  if (maxConcurrent !== undefined) out.maxConcurrent = maxConcurrent
  return out
}

function normalizeWorkflow(value: unknown, issues: string[]): AgentPresetWorkflowConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetWorkflowConfig = {}
  const id = asNonEmptyString(value.id)
  if (id !== undefined) out.id = id
  const maxTurns = asPositiveInt(value.maxTurns)
  if (maxTurns !== undefined) out.maxTurns = maxTurns
  return out
}

function normalizeLimits(value: unknown, issues: string[]): AgentPresetLimitsConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetLimitsConfig = {}
  const maxTurns = asPositiveInt(value.maxTurns)
  if (maxTurns !== undefined) out.maxTurns = maxTurns
  const maxCostUsd = asPositiveNumber(value.maxCostUsd)
  if (maxCostUsd !== undefined) out.maxCostUsd = maxCostUsd
  return out
}

function normalizeEval(value: unknown, issues: string[]): AgentPresetEvalConfig {
  if (!isRecord(value)) return {}
  const suite = asNonEmptyString(value.suite)
  return suite === undefined ? {} : { suite }
}

function normalizeCompatibility(value: unknown, issues: string[]): AgentPresetCompatibilityConfig {
  if (!isRecord(value)) return {}
  const out: AgentPresetCompatibilityConfig = {}
  const minWexoraVersion = asNonEmptyString(value.minWexoraVersion)
  if (minWexoraVersion !== undefined) {
    if (!semver.valid(minWexoraVersion)) issues.push(`compatibility.minWexoraVersion 不是合法 semver：${minWexoraVersion}`)
    else out.minWexoraVersion = minWexoraVersion
  }
  const dsh = asNonEmptyString(value.dsh)
  if (dsh !== undefined) out.dsh = dsh
  return out
}

/**
 * 把任意 YAML 对象收敛成 v2 config。未知字段保留，类型错误只记 issue，
 * 不把整个预设判死（展示 / 删除仍然需要这一行）。
 */
export function normalizePresetConfig(raw: unknown, fallbackId = ''): { config: AgentPresetConfig; issues: string[] } {
  const issues: string[] = []
  const config: AgentPresetConfig = { schema: PRESET_SCHEMA }
  if (!isRecord(raw)) {
    issues.push('preset 配置必须是 YAML 映射')
    return { config, issues }
  }
  const id = asNonEmptyString(raw.id) ?? fallbackId
  if (id.length > 0) {
    if (!PRESET_ID_PATTERN.test(id)) issues.push(`id 不符合 ${PRESET_ID_PATTERN}：${id}`)
    config.id = id
  }
  const name = asNonEmptyString(raw.name)
  if (name !== undefined) config.name = name
  const description = asString(raw.description)
  if (description !== undefined) config.description = description
  const version = asPositiveInt(raw.version)
  if (version !== undefined) config.version = version
  const trust = asTrust(raw.trust)
  if (trust !== undefined) config.trust = trust

  if (raw.model !== undefined) config.model = normalizeModel(raw.model, issues)
  if (raw.tools !== undefined) config.tools = normalizeTools(raw.tools, issues)
  if (raw.permissions !== undefined) config.permissions = normalizePermissions(raw.permissions, issues)
  if (raw.approval !== undefined) config.approval = normalizeApproval(raw.approval, issues)
  if (raw.skills !== undefined) config.skills = normalizeSkills(raw.skills, issues)
  if (raw.mcp !== undefined) config.mcp = normalizeMcp(raw.mcp, issues)
  if (raw.plugins !== undefined) config.plugins = normalizePlugins(raw.plugins, issues)
  if (raw.promptLayers !== undefined) {
    const layers = asStringArray(raw.promptLayers)
    if (layers !== undefined && layers.length > 0) config.promptLayers = layers
    else issues.push('promptLayers 必须是非空字符串数组')
  }
  if (raw.memory !== undefined) config.memory = normalizeMemory(raw.memory, issues)
  if (raw.subagents !== undefined) config.subagents = normalizeSubagents(raw.subagents, issues)
  if (raw.workflow !== undefined) config.workflow = normalizeWorkflow(raw.workflow, issues)
  if (raw.limits !== undefined) config.limits = normalizeLimits(raw.limits, issues)
  if (raw.eval !== undefined) config.eval = normalizeEval(raw.eval, issues)
  if (raw.compatibility !== undefined) config.compatibility = normalizeCompatibility(raw.compatibility, issues)

  for (const [key, value] of Object.entries(raw)) {
    if (KNOWN_KEYS.has(key) || value === undefined) continue
    config[key] = value
  }
  return { config, issues }
}

export function defaultPresetConfig(id: string, name?: string, description?: string): AgentPresetConfig {
  return {
    schema: PRESET_SCHEMA,
    id,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    promptLayers: [PRESET_DOCUMENT_FILE],
  }
}

function isV2Mapping(value: Record<string, unknown>): boolean {
  if (value.schema === PRESET_SCHEMA) return true
  for (const hint of V2_HINTS) {
    if (value[hint] !== undefined) return true
  }
  return false
}

/**
 * 解析一份预设文档。
 *
 * `layers` 是目录里除 `agent.cordis.yml` 外的提示词层文件（`role.md` 等）。
 * v2 的 `promptLayers` 按顺序拼接；Cordis 列表保留原文，提示词回退到
 * `legacyContent`（旧 JSON 的 content）。
 */
export function parsePresetDocument(
  text: string,
  options: { id: string; trust: PresetTrust; layers?: Record<string, string>; legacyContent?: string; currentVersion?: string },
): ParsedPresetDocument {
  const layers = options.layers ?? {}
  const legacyContent = options.legacyContent ?? ''
  const base: ParsedPresetDocument = {
    id: options.id,
    format: 'legacy',
    config: defaultPresetConfig(options.id, undefined, undefined),
    composition: text,
    prompt: legacyContent,
    layers,
    issues: [],
    compatible: true,
  }
  if (text.trim().length === 0) {
    return { ...base, broken: 'agent.cordis.yml 为空' }
  }

  let parsed: unknown
  try {
    parsed = yaml.load(text)
  } catch (error) {
    return {
      ...base,
      broken: `YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
      issues: ['YAML 解析失败'],
    }
  }

  if (Array.isArray(parsed)) {
    // 官方 Cordis 组装：顶层必须是具名插件行。
    const invalid = parsed.findIndex((row) => !isRecord(row) || (asNonEmptyString(row.plugin) === undefined && asNonEmptyString(row.name) === undefined))
    if (invalid >= 0) {
      return { ...base, broken: `第 ${invalid + 1} 行不是具名插件行`, issues: ['Cordis 组装行格式错误'] }
    }
    return {
      ...base,
      format: 'cordis',
      config: { ...base.config, trust: options.trust },
      // 官方预设没有「正文」概念：提示词由插件注入。用户自己放的
      // prompt.md / role.md 仍然要能用，否则兼容目录等于半可用。
      prompt: legacyContent.length > 0
        ? legacyContent
        : (layers[PRESET_DOCUMENT_FILE] ?? Object.values(layers)[0] ?? ''),
    }
  }

  // 纯文本 / 标量 YAML：整份当旧版 markdown 正文，不判死（旧预设仍能打开）。
  if (!isRecord(parsed)) {
    const legacyText = typeof parsed === 'string' && parsed.trim().length > 0 ? parsed : text
    return {
      ...base,
      format: 'legacy',
      prompt: legacyText.trim().length > 0 ? legacyText : legacyContent,
      issues: ['legacy 文档：整份作为提示词正文'],
    }
  }

  if (isV2Mapping(parsed)) {
    const { config, issues } = normalizePresetConfig(parsed, options.id)
    config.trust = config.trust ?? options.trust
    const promptLayers = config.promptLayers ?? [PRESET_DOCUMENT_FILE]
    const prompt = promptLayers
      .map((layer) => layers[layer] ?? '')
      .filter((layer) => layer.trim().length > 0)
      .join('\n\n')
    const compatible = isCompatible(config, options.currentVersion)
    return {
      id: options.id,
      format: 'wexora-v2',
      config,
      composition: text,
      prompt: prompt.length > 0 ? prompt : legacyContent,
      layers,
      issues,
      ...(compatible.ok ? {} : { broken: compatible.reason }),
      compatible: compatible.ok,
    }
  }

  // 旧版：整份文档就是 markdown 正文。
  return {
    ...base,
    format: 'legacy',
    prompt: text,
    issues: ['legacy 文档：整份作为提示词正文'],
  }
}

function isCompatible(config: AgentPresetConfig, currentVersion: string | undefined): { ok: boolean; reason?: string } {
  const min = config.compatibility?.minWexoraVersion
  if (min === undefined) return { ok: true }
  if (currentVersion === undefined || !semver.valid(currentVersion)) return { ok: true }
  if (!semver.valid(min)) return { ok: false, reason: `compatibility.minWexoraVersion 不是合法 semver：${min}` }
  if (semver.gte(currentVersion, min)) return { ok: true }
  return { ok: false, reason: `需要 Wexora >= ${min}，当前 ${currentVersion}` }
}

/** 运行时有效配置：空数组语义为「不限制」，未声明字段给安全默认值。 */
export function effectivePresetConfig(config: AgentPresetConfig | undefined): AgentPresetConfig {
  if (config === undefined) return defaultPresetConfig('')
  return {
    ...config,
    model: config.model ?? {},
    tools: {
      allow: config.tools?.allow ?? [],
      deny: config.tools?.deny ?? [],
      requireApproval: config.tools?.requireApproval ?? [],
    },
    permissions: {
      sandbox: config.permissions?.sandbox ?? 'workspace',
      writeScope: config.permissions?.writeScope ?? ['.'],
      network: config.permissions?.network ?? 'loopback',
    },
    approval: config.approval ?? {},
    skills: config.skills ?? { include: [], exclude: [], allowedTools: [] },
    mcp: config.mcp ?? { servers: [] },
    plugins: config.plugins ?? { enable: [], disable: [] },
    promptLayers: config.promptLayers ?? [PRESET_DOCUMENT_FILE],
    memory: config.memory ?? {},
    subagents: config.subagents ?? {},
    workflow: config.workflow ?? {},
    limits: config.limits ?? {},
    eval: config.eval ?? {},
    compatibility: config.compatibility ?? {},
  }
}

/** 深度合并（数组替换、对象递归）；用于 composeFrom / 预设补丁。 */
export function mergePresetConfig(base: AgentPresetConfig, patch: unknown): AgentPresetConfig {
  if (!isRecord(patch)) return base
  const merged: AgentPresetConfig = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = merged[key]
    if (isRecord(current) && isRecord(value)) {
      merged[key] = { ...current, ...value }
    } else {
      merged[key] = value
    }
  }
  return merged
}

/** 渲染 v2 YAML（`promptLayers` 只写文件名，正文在目录里的层文件中）。 */
export function renderPresetDocument(config: AgentPresetConfig): string {
  const clean = Object.fromEntries(
    Object.entries({ ...config, schema: PRESET_SCHEMA }).filter(([, value]) => value !== undefined),
  )
  return yaml.dump(clean, { noRefs: true, lineWidth: -1, sortKeys: false })
}

/** 渲染 `preset.yml` 展示元数据。 */
export function renderPresetMetadata(config: AgentPresetConfig): string | undefined {
  const metadata: Record<string, unknown> = {}
  if (config.name !== undefined && config.name.trim().length > 0) metadata.name = config.name
  if (config.description !== undefined && config.description.trim().length > 0) metadata.description = config.description
  if (typeof config.order === 'number') metadata.order = config.order
  return Object.keys(metadata).length === 0 ? undefined : yaml.dump(metadata, { noRefs: true, lineWidth: -1 })
}

/** 读取 `preset.yml` 展示元数据；任何失败都退化为空。 */
export function parsePresetMetadata(text: string): { name?: string; description?: string; order?: number } {
  try {
    const parsed = yaml.load(text)
    if (!isRecord(parsed)) return {}
    return {
      ...(asNonEmptyString(parsed.name) === undefined ? {} : { name: asNonEmptyString(parsed.name) }),
      ...(asString(parsed.description) === undefined ? {} : { description: asString(parsed.description) }),
      ...(asNumber(parsed.order) === undefined ? {} : { order: asNumber(parsed.order) }),
    }
  } catch {
    return {}
  }
}

/** 校验一份待导入 / 待保存的配置。 */
export function validatePresetConfig(
  raw: unknown,
  options: { id?: string; currentVersion?: string } = {},
): { ok: boolean; config: AgentPresetConfig; issues: string[] } {
  const { config, issues } = normalizePresetConfig(raw, options.id ?? '')
  const compatible = isCompatible(config, options.currentVersion)
  if (!compatible.ok && compatible.reason !== undefined) issues.push(compatible.reason)
  return { ok: issues.length === 0, config, issues }
}
