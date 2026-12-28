/**
 * 「MCP 与技能」页的宿主面：MCP 服务器与本地技能目录的读写入口。
 *
 * 后端方法：
 *   - MCP：`server/src/methods.ts` 的 `mcp.*`（list / create / update /
 *     remove / test / refresh）。记录形状见 `server/src/services/mcp.ts`。
 *   - 技能目录：`skillDir.*`（list / read / remove / path / importDirs /
 *     importZips），目录见 `server/src/services/skillDir.ts`。
 *
 * 传输优先复用框架的 `connection.rpc.call('/api', …)`，没有 connection 时
 * 退回 `fetch(location.origin + '/api/<method>')`（浏览器 dev 模式）。
 */

export type McpTransport = 'stdio' | 'http' | 'sse'

/** 与 `server/src/services/mcp.ts` 的 `McpServerView` 同形。 */
export interface McpServerView {
  id: string
  name: string
  transport: McpTransport
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  enabled: boolean
  /** unknown / ready / error */
  status: string
  tools: McpToolInfo[]
  /** 工具级 allowlist：空数组 = 允许全部（编辑表单回填用）。 */
  allowedTools: string[]
  last_error: string
  note: string
  category: string
  builtin: boolean
  created_at: number
  updated_at: number
  tool_count: number
  /** 仅前端表单预填用：市场条目所需参数与位置。 */
  requiredParams?: MarketParam[]
  auth?: McpAuthInput
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

/** 与 `server/src/services/skillDir.ts` 的 `SkillDirectoryEntry` 同形。 */
export interface SkillDirectoryEntry {
  name: string
  description: string
  source: 'directory' | 'file'
  path: string
}

export interface SkillImportResult {
  imported: string[]
  skipped: Array<{ name: string; reason: string }>
}

export interface McpTestResult {
  ok: boolean
  server: Record<string, unknown>
  error?: string
}

export interface McpRefreshResult {
  tools: McpToolInfo[]
  count: number
}

/** 与 `mcp.resources` 的条目同形。 */
export interface McpResourceInfo {
  uri: string
  name: string
  mimeType?: string
}

/** 与 `mcp.prompts` 的条目同形。 */
export interface McpPromptInfo {
  name: string
  description?: string
  arguments?: Array<{ name: string; required?: boolean }>
}

// ---------------------------------------------------------------- 智能搜索
export type McpSkillsSearchScope = 'all' | 'mcp' | 'skill'

export interface McpSkillsSearchInput {
  query: string
  scope?: McpSkillsSearchScope
  /** 市场来源过滤；默认 all（魔搭 + Hugging Face + 内置技能）。 */
  source?: 'all' | 'modelscope' | 'huggingface' | 'builtin'
  locale?: 'zh' | 'en'
  limit?: number
  /** 默认 true：配置了模型时做语义再排序，否则自动回退市场词面排序。 */
  useAI?: boolean
}

export interface McpSkillsSearchHit {
  kind: 'mcp' | 'skill'
  id: string
  name: string
  description: string
  note: string
  category: string
  tags: string[]
  target: string
  enabled: boolean
  status: string
  toolCount: number
  source?: 'directory' | 'file'
  path?: string
  /** 市场来源与操作元数据：AI 搜索的结果始终来自市场。 */
  marketSource?: string
  detailUrl?: string
  connectable?: boolean
  installable?: boolean
  stars?: number
  marketEntry?: MarketMcpEntry | MarketSkillEntry
  /** 0–1，展示为「匹配 92%」。 */
  score: number
  reasons: string[]
  matchedTerms: string[]
  rankSource?: 'ai' | 'local'
}

export interface McpSkillsSearchResult {
  query: string
  scope: McpSkillsSearchScope
  source?: string
  mode: 'ai' | 'local'
  counts: { mcp: number; skill: number }
  total: number
  tookMs: number
  summary: string
  intent: string
  related: string[]
  concepts: string[]
  results: McpSkillsSearchHit[]
  model?: string
  /** ai-unavailable = 无模型；ai-error = 模型失败；market-partial / market-error = 市场源部分或整体失败。 */
  notice?: 'ai-unavailable' | 'ai-error' | 'market-partial' | 'market-error'
  cached?: boolean
}

// ------------------------------------------------------------------ 市场目录
export interface MarketSourceInfo {
  id: string
  name: string
  description: string
  homepage: string
  kinds: string[]
}

export interface MarketMcpTool {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
}

export interface MarketParam {
  name: string
  description: string
  required: boolean
  location: string
  default?: string
}

export interface MarketMcpEntry {
  id: string
  source: string
  name: string
  displayName: string
  description: string
  category: string
  tags: string[]
  homepage: string
  detailUrl: string
  verified: boolean
  official: boolean
  stars: number
  views: number
  downloads: number
  transport: 'stdio' | 'http' | 'sse' | 'unknown'
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  requiredParams: MarketParam[]
  tools: MarketMcpTool[]
  readme: string
  connectable: boolean
}

export interface MarketSkillEntry {
  id: string
  source: string
  name: string
  owner: string
  description: string
  category: string
  tags: string[]
  version: string
  downloads: number
  likes: number
  detailUrl: string
  fileUrl: string
  installable: boolean
  instruction?: string
  allowed_tools?: string[]
}

export interface MarketPage<T> {
  source: string
  kind: 'mcp' | 'skill'
  query: string
  page: number
  pageSize: number
  total: number
  hasMore: boolean
  items: T[]
  error?: string
  /** 来自后端缓存（可能稍旧），客户端可先渲染再后台刷新。 */
  cached?: boolean
}

export interface InstalledSkill {
  id: string
  name: string
  description: string
  source: string
  category: string
  tags: string[]
  version: string
  marketSource?: string
  marketId?: string
}

export interface MarketListInput {
  source?: string
  query?: string
  page?: number
  pageSize?: number
}

export interface McpAuthInput {
  type: 'none' | 'bearer' | 'oauth2' | 'authorizationCode' | 'device'
  token?: string
  tokenRef?: string
  tokenUrl?: string
  clientId?: string
  clientSecret?: string
  authorizationUrl?: string
  deviceAuthorizationUrl?: string
  scopes?: string[]
}

export interface MarketConnectInput {
  source: string
  id: string
  name?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  auth?: McpAuthInput
}

export interface MarketInstallInput {
  source?: string
  id: string
  name?: string
  replace?: boolean
}

/** 一次 RPC 调用：`method` 是 `mcp.*` / `skillDir.*` 的 wire 名。 */
export type McpSkillsCall = (method: string, payload?: unknown) => Promise<unknown>

let rpcSeq = 0

/** 裸 fetch 版 RPC（与框架的 WebApiClient 同协议）。 */
async function rawCall(apiBase: string, method: string, payload: unknown): Promise<unknown> {
  const rpcId = `wexora-${Date.now()}-${++rpcSeq}`
  const base = apiBase.replace(/\/+$/, '')
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const full = (await response.json()) as {
    rpcId?: string
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
  }
  if (full.rpcId !== rpcId) throw new Error('rpcId mismatch')
  const result = full.result
  if (result === undefined || result.ok !== true) {
    throw new Error(result?.error?.message ?? result?.error?.code ?? '请求失败')
  }
  return result.value
}

/** 从 connection 服务抽出 RPC caller；不可用时返回 null。 */
export function mcpSkillsCallFromConnection(connection: unknown): McpSkillsCall | null {
  const rpc = (connection as { rpc?: { call?: unknown } } | undefined)?.rpc
  if (rpc === undefined || typeof rpc.call !== 'function') return null
  const call = rpc.call.bind(rpc) as (
    channel: string,
    endpoint: string,
    payload: unknown,
  ) => Promise<{ ok?: boolean; value?: unknown; error?: { message?: string } }>
  return async (method, payload) => {
    const result = await call('/api', method, payload)
    if (result?.ok !== true) throw new Error(result?.error?.message ?? `${method} 调用失败`)
    return result.value
  }
}

/** 从 connection 服务或 location.origin 构造 caller。 */
export function mcpSkillsCallFromConnectionOrOrigin(connection: unknown): McpSkillsCall | null {
  const fromConnection = mcpSkillsCallFromConnection(connection)
  if (fromConnection !== null) return fromConnection
  const base = (connection as { api?: { resolveBase?: () => string } } | undefined)?.api
  const resolved = base?.resolveBase?.()
  const origin = resolved ?? (typeof location === 'undefined' ? '' : location.origin)
  if (origin.length === 0) return null
  return (method, payload) => rawCall(`${origin}/api`, method, payload)
}

/** 页面用到的全部宿主操作。 */
export interface McpSkillsHost {
  listMcp(): Promise<McpServerView[]>
  createMcp(input: McpCreateInput): Promise<McpServerView>
  updateMcp(id: string, patch: Partial<McpUpdatePatch>): Promise<McpServerView>
  removeMcp(id: string): Promise<void>
  testMcp(id: string): Promise<McpTestResult>
  refreshMcp(id: string): Promise<McpRefreshResult>
  /** 详情弹层：`resources/list`。 */
  listMcpResources(id: string): Promise<{ resources: McpResourceInfo[] }>
  /** 详情弹层：`prompts/list`。 */
  listMcpPrompts(id: string): Promise<{ prompts: McpPromptInfo[] }>
  /** 智能搜索：只搜市场（魔搭 / Hugging Face / 内置技能）+ 可选模型语义重排。 */
  searchMcpSkills(input: McpSkillsSearchInput): Promise<McpSkillsSearchResult>
  // 市场目录（魔搭社区 / Hugging Face / 内置）。
  listMcpMarket(input?: MarketListInput): Promise<MarketPage<MarketMcpEntry>>
  /** 只读后端缓存（不触发网络）；没有缓存时返回 undefined。 */
  peekMcpMarket(input?: MarketListInput): Promise<MarketPage<MarketMcpEntry> | undefined>
  getMcpMarketDetail(source: string, id: string): Promise<MarketMcpEntry>
  connectMcpMarket(input: MarketConnectInput): Promise<McpServerView>
  listSkillMarket(input?: MarketListInput): Promise<MarketPage<MarketSkillEntry>>
  /** 只读后端缓存（不触发网络）；没有缓存时返回 undefined。 */
  peekSkillMarket(input?: MarketListInput): Promise<MarketPage<MarketSkillEntry> | undefined>
  getSkillMarketDetail(source: string, id: string): Promise<{ entry: MarketSkillEntry; markdown?: string }>
  installSkillMarket(input: MarketInstallInput): Promise<InstalledSkill>
  /** 清掉服务端市场缓存并重新拉取。 */
  refreshMarket(kind: 'mcp' | 'skill'): Promise<void>
  listSkills(): Promise<SkillDirectoryEntry[]>
  readSkill(path: string): Promise<{ path: string; content: string }>
  deleteSkill(path: string): Promise<void>
  skillsDirectory(): Promise<string>
  /** 导入：壳侧原生选择器给路径，后端落盘。浏览器模式下返回 null。 */
  importSkills(mode: 'directory' | 'zip'): Promise<SkillImportResult | null>
  /** 在文件管理器里打开技能目录。 */
  openSkillsDirectory(): Promise<void>
}

export interface McpCreateInput {
  name: string
  transport?: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  auth?: McpAuthInput
  enabled?: boolean
  note?: string
  /** 工具级 allowlist：空数组 = 允许全部；非空 = 只注册列表内的工具。 */
  allowedTools?: string[]
}

export interface McpUpdatePatch {
  name?: string
  transport?: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  auth?: McpAuthInput
  enabled?: boolean
  note?: string
  allowedTools?: string[]
}

type BridgeLike = {
  pickDirectory?: (options?: { title?: string; multiSelections?: boolean }) => Promise<{ canceled: boolean; paths: string[] }>
  pickZipFile?: () => Promise<{ canceled: boolean; paths: string[] }>
  openPath?: (target: string) => Promise<boolean>
}

function desktopBridge(): BridgeLike {
  return (typeof window === 'undefined' ? undefined : window.wexora) as BridgeLike | undefined ?? {}
}

/** 组装宿主面。`call` 为 null 时所有操作都会抛「后端未就绪」。 */
export function buildMcpSkillsHost(call: McpSkillsCall | null): McpSkillsHost {
  const guard = (): McpSkillsCall => {
    if (call === null) throw new Error('backend-unavailable')
    return call
  }
  return {
    async listMcp() {
      const value = (await guard()('mcp.list', {})) as { servers?: McpServerView[] } | undefined
      return Array.isArray(value?.servers) ? value.servers : []
    },
    async createMcp(input) {
      const value = (await guard()('mcp.create', input)) as McpServerView | undefined
      if (value === undefined) throw new Error('mcp.create 未返回记录')
      return value
    },
    async updateMcp(id, patch) {
      const value = (await guard()('mcp.update', { id, patch })) as McpServerView | undefined
      if (value === undefined) throw new Error('mcp.update 未返回记录')
      return value
    },
    async removeMcp(id) {
      await guard()('mcp.remove', { id })
    },
    async testMcp(id) {
      return (await guard()('mcp.test', { id })) as McpTestResult
    },
    async refreshMcp(id) {
      return (await guard()('mcp.refresh', { id })) as McpRefreshResult
    },
    async listMcpResources(id) {
      const value = (await guard()('mcp.resources', { id })) as
        | { resources?: McpResourceInfo[] }
        | undefined
      return { resources: Array.isArray(value?.resources) ? value.resources : [] }
    },
    async listMcpPrompts(id) {
      const value = (await guard()('mcp.prompts', { id })) as
        | { prompts?: McpPromptInfo[] }
        | undefined
      return { prompts: Array.isArray(value?.prompts) ? value.prompts : [] }
    },
    async searchMcpSkills(input) {
      const value = (await guard()('mcpSkills.search', input)) as McpSkillsSearchResult | undefined
      if (value === undefined) {
        return {
          query: input.query,
          scope: input.scope ?? 'all',
          mode: 'local',
          counts: { mcp: 0, skill: 0 },
          total: 0,
          tookMs: 0,
          summary: '',
          intent: '',
          related: [],
          concepts: [],
          results: [],
        }
      }
      return value
    },
    async listMcpMarket(input = {}) {
      const value = (await guard()('mcpMarket.list', input)) as MarketPage<MarketMcpEntry> | undefined
      return value ?? { source: 'all', kind: 'mcp', query: '', page: 1, pageSize: 20, total: 0, hasMore: false, items: [] }
    },
    async peekMcpMarket(input = {}) {
      const value = (await guard()('mcpMarket.list', { ...input, cachedOnly: true })) as
        | MarketPage<MarketMcpEntry>
        | undefined
      return value?.cached === true ? value : undefined
    },
    async getMcpMarketDetail(source, id) {
      const value = (await guard()('mcpMarket.detail', { source, id })) as
        | { entry?: MarketMcpEntry }
        | undefined
      if (value?.entry === undefined) throw new Error('mcpMarket.detail 未返回条目')
      return value.entry
    },
    async connectMcpMarket(input) {
      const value = (await guard()('mcpMarket.connect', input)) as
        | { server?: McpServerView }
        | undefined
      if (value?.server === undefined) throw new Error('mcpMarket.connect 未返回服务器')
      return value.server
    },
    async listSkillMarket(input = {}) {
      const value = (await guard()('skillMarket.list', input)) as MarketPage<MarketSkillEntry> | undefined
      return value ?? { source: 'all', kind: 'skill', query: '', page: 1, pageSize: 20, total: 0, hasMore: false, items: [] }
    },
    async peekSkillMarket(input = {}) {
      const value = (await guard()('skillMarket.list', { ...input, cachedOnly: true })) as
        | MarketPage<MarketSkillEntry>
        | undefined
      return value?.cached === true ? value : undefined
    },
    async getSkillMarketDetail(source, id) {
      return (await guard()('skillMarket.detail', { source, id })) as {
        entry: MarketSkillEntry
        markdown?: string
      }
    },
    async installSkillMarket(input) {
      const value = (await guard()('skillMarket.install', input)) as
        | { skill?: InstalledSkill }
        | undefined
      if (value?.skill === undefined) throw new Error('skillMarket.install 未返回技能')
      return value.skill
    },
    async refreshMarket(kind) {
      await guard()(kind === 'mcp' ? 'mcpMarket.refresh' : 'skillMarket.refresh', {})
    },
    async listSkills() {
      const value = (await guard()('skillDir.list', {})) as
        | { skills?: SkillDirectoryEntry[] }
        | undefined
      return Array.isArray(value?.skills) ? value.skills : []
    },
    async readSkill(target) {
      return (await guard()('skillDir.read', { path: target })) as { path: string; content: string }
    },
    async deleteSkill(target) {
      await guard()('skillDir.remove', { path: target })
    },
    async skillsDirectory() {
      const value = (await guard()('skillDir.path', {})) as { path?: string } | undefined
      return value?.path ?? ''
    },
    async importSkills(mode) {
      const bridge = desktopBridge()
      const chosen =
        mode === 'zip'
          ? typeof bridge.pickZipFile === 'function'
            ? await bridge.pickZipFile()
            : null
          : typeof bridge.pickDirectory === 'function'
            ? await bridge.pickDirectory({ title: '导入技能文件夹', multiSelections: true })
            : null
      if (chosen === null) return null
      if (chosen.canceled || chosen.paths.length === 0) return { imported: [], skipped: [] }
      const method = mode === 'zip' ? 'skillDir.importZips' : 'skillDir.importDirs'
      return (await guard()(method, { paths: chosen.paths })) as SkillImportResult
    },
    async openSkillsDirectory() {
      const bridge = desktopBridge()
      const target = await this.skillsDirectory()
      if (typeof bridge.openPath !== 'function' || target.length === 0) return
      await bridge.openPath(target)
    },
  }
}
