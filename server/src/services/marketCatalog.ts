/**
 * 市场目录：把魔搭社区（ModelScope）与 Hugging Face 的公开仓库聚合成本地
 * 可安装 / 可连接的 MCP 与技能条目。
 *
 * 数据源（均为公开接口，无需登录）：
 *   - 魔搭 MCP：`PUT /api/v1/dolphin/mcpServers`，返回体自带 stdio /
 *     streamable-http / sse 配置、工具清单与参数 schema；
 *   - 魔搭技能：`PUT /api/v1/dolphin/skills` 列表 + `GET /api/v1/skills/:owner/:name`
 *     详情（`ReadMeContent` 就是 SKILL.md 正文）；
 *   - HF MCP：全文搜索 `mcpServers` 命中仓库，再读 README 里的 JSON 配置块；
 *   - HF 技能：全文搜索 `SKILL.md` 命中仓库，列文件树找 SKILL.md，按需下载正文。
 *
 * HF 主站不可达时自动退回 `hf-mirror.com`（同一套 API）。所有请求都带超时，
 * 结果按 URL 缓存 5 分钟；单个数据源失败不会拖垮另一个。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { findSkillMarketEntry, listSkillMarket, type SkillMarketEntry } from './skillMarket.js'

export type MarketSource = 'modelscope' | 'huggingface'
export type MarketKind = 'mcp' | 'skill'
export type MarketScope = MarketSource | 'builtin' | 'all'

export interface MarketSourceInfo {
  id: MarketScope
  name: string
  description: string
  homepage: string
  kinds: MarketKind[]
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
  location: 'header' | 'env' | 'query' | 'body' | 'other'
  /** schema 里的默认值，配置表单可据此预填。 */
  default?: string
}

export interface MarketMcpEntry {
  id: string
  source: MarketSource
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
  source: MarketSource | 'builtin'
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
  source: MarketScope
  kind: MarketKind
  query: string
  page: number
  pageSize: number
  total: number
  hasMore: boolean
  items: T[]
  error?: string
  /** 来自本地缓存（可能稍旧），客户端可先渲染再后台刷新。 */
  cached?: boolean
}

const MS_BASE = 'https://modelscope.cn'
const HF_BASES = ['https://huggingface.co', 'https://hf-mirror.com']
const CACHE_TTL = 5 * 60 * 1000
const CACHE_MAX = 200
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 50
const FETCH_TIMEOUT = 15_000
/** 市场页缓存落盘位置：应用重启后先读它，首屏不用等网络。 */
const CACHE_FILE = path.join(ensureDataDir(), 'market-cache.json')

const cache = new Map<string, { at: number; value: unknown }>()
/** 最近一次成功的 HF 站点下标：主站不可达时后续请求直接走镜像。 */
let hfBaseIndex = 0

function isMarketPage(value: unknown): value is MarketPage<unknown> {
  return typeof value === 'object' && value !== null && Array.isArray((value as MarketPage<unknown>).items)
}

function loadCacheFile(): void {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8')
    const parsed = JSON.parse(raw) as { entries?: Array<{ key?: unknown; at?: unknown; value?: unknown }> }
    for (const entry of parsed.entries ?? []) {
      if (typeof entry.key !== 'string' || typeof entry.at !== 'number' || entry.value === undefined) continue
      // 空页不落盘：可能是当时的瞬时失败，别让重启后一直看到空市场。
      if (isMarketPage(entry.value) && entry.value.items.length === 0) continue
      cache.set(entry.key, { at: entry.at, value: entry.value })
    }
  } catch {
    /* 首次运行 / 坏文件：忽略，走网络 */
  }
}

loadCacheFile()

let persistTimer: NodeJS.Timeout | undefined
function schedulePersist(): void {
  if (persistTimer !== undefined) return
  persistTimer = setTimeout(() => {
    persistTimer = undefined
    try {
      const entries = [...cache.entries()].map(([key, entry]) => ({ key, at: entry.at, value: entry.value }))
      fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
      fs.writeFileSync(CACHE_FILE, JSON.stringify({ entries }), 'utf8')
    } catch {
      /* 写缓存失败不影响功能 */
    }
  }, 800)
  persistTimer.unref?.()
}

export function listMarketSources(kind?: MarketKind): MarketSourceInfo[] {
  const sources: MarketSourceInfo[] = [
    {
      id: 'modelscope',
      name: '魔搭社区',
      description: 'ModelScope 魔搭社区的 MCP 广场与技能仓库',
      homepage: 'https://modelscope.cn',
      kinds: ['mcp', 'skill'],
    },
    {
      id: 'huggingface',
      name: 'Hugging Face',
      description: 'Hugging Face 上带 MCP 配置或 SKILL.md 的公开仓库',
      homepage: 'https://huggingface.co',
      kinds: ['mcp', 'skill'],
    },
  ]
  if (kind === undefined || kind === 'skill') {
    sources.push({
      id: 'builtin',
      name: '内置技能',
      description: 'Wexora 自带的技能模板，离线可用',
      homepage: '',
      kinds: ['skill'],
    })
  }
  return sources
}

// ------------------------------------------------------------------ 基础工具
type Json = Record<string, unknown>

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => asString(item)).filter((item) => item.length > 0) : []
}

function asStringMap(value: unknown): Record<string, string> {
  const record = asRecord(value)
  if (record === undefined) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string' && item.length > 0) out[key] = item
  }
  return out
}

function asTags(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value.map((item) => asString(item)).filter((item) => item.length > 0)
    : asString(value).length === 0
      ? []
      : asString(value).split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  return [...new Set(list)]
}

function clampPage(page: number): number {
  return Number.isFinite(page) && page > 0 ? Math.floor(page) : 1
}

function clampPageSize(pageSize: number): number {
  if (!Number.isFinite(pageSize) || pageSize <= 0) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.floor(pageSize))
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpStatusError'
  }
}

async function fetchJson<T>(url: string, init?: RequestInit, timeout = FETCH_TIMEOUT): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'user-agent': 'Wexora/1.0 (market-catalog)',
      accept: 'application/json',
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new HttpStatusError(response.status, `HTTP ${response.status} ${url}`)
  return (await response.json()) as T
}

async function fetchText(url: string, timeout = FETCH_TIMEOUT): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'Wexora/1.0 (market-catalog)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new HttpStatusError(response.status, `HTTP ${response.status} ${url}`)
  return response.text()
}

async function cached<T>(key: string, load: () => Promise<T>, ttl = CACHE_TTL): Promise<T> {
  const hit = cache.get(key)
  if (hit !== undefined && Date.now() - hit.at < ttl) return hit.value as T
  const value = await load()
  // 空页不落缓存：可能是数据源瞬时失败，下次请求应立即重试。
  if (isMarketPage(value) && value.items.length === 0) return value
  cache.set(key, { at: Date.now(), value })
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  schedulePersist()
  return value
}

async function hfJson<T>(path: string, init?: RequestInit): Promise<T> {
  let last: unknown
  for (let offset = 0; offset < HF_BASES.length; offset += 1) {
    const index = (hfBaseIndex + offset) % HF_BASES.length
    try {
      const value = await fetchJson<T>(`${HF_BASES[index]}${path}`, init)
      hfBaseIndex = index
      return value
    } catch (error) {
      // 404 是「这个仓库没有该文件」，换站点也还是 404；直接抛出，避免
      // 每个缺失文件都白等一次主站超时。
      if (error instanceof HttpStatusError && error.status === 404) throw error
      last = error
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

async function hfText(path: string): Promise<string> {
  let last: unknown
  for (let offset = 0; offset < HF_BASES.length; offset += 1) {
    const index = (hfBaseIndex + offset) % HF_BASES.length
    try {
      const value = await fetchText(`${HF_BASES[index]}${path}`)
      hfBaseIndex = index
      return value
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404) throw error
      last = error
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

// ------------------------------------------------------------------ 魔搭 MCP
interface MsMcpItem {
  Id?: number
  Name?: string
  ChineseName?: string
  Abstract?: string
  AbstractCN?: string
  OriginalAbstract?: string
  Category?: string[]
  Tags?: string[]
  Publisher?: string
  Path?: string
  FromSiteUrl?: string
  FromSiteIcon?: string
  Verifed?: boolean
  Stars?: number
  ViewCount?: number
  CallVolume?: number
  Readme?: string
  ReadmeCN?: string
  OriginalReadme?: string
  ServerConfig?: Json[]
  StreamableHTTPServerConfig?: Json[]
  SSEServerConfig?: Json[]
  Tools?: Json[]
  EnvSchema?: Json
  StreamableHTTPParameterSchema?: Json
  SSEParameterSchema?: Json
  SupportedDeployTransportType?: string[]
}

interface MsMcpListResponse {
  Data?: { McpServer?: { TotalCount?: number; McpServers?: MsMcpItem[] } }
}

interface MsMcpDetailResponse {
  Data?: MsMcpItem
}

function firstMcpConfig(configs: Json[] | undefined): Json | undefined {
  for (const group of configs ?? []) {
    const servers = asRecord(group?.mcpServers)
    if (servers === undefined) continue
    for (const value of Object.values(servers)) {
      const config = asRecord(value)
      if (config !== undefined) return config
    }
  }
  return undefined
}

function configFromRecord(config: Json | undefined): {
  transport: MarketMcpEntry['transport']
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
} {
  if (config === undefined) {
    return { transport: 'unknown', command: '', args: [], url: '', headers: {}, env: {} }
  }
  const url = asString(config.url)
  const command = asString(config.command)
  const type = asString(config.type).toLowerCase()
  if (url.length > 0) {
    return {
      transport: type === 'sse' ? 'sse' : 'http',
      command: '',
      args: [],
      url,
      headers: asStringMap(config.headers),
      env: {},
    }
  }
  if (command.length > 0) {
    return {
      transport: 'stdio',
      command,
      args: asStringArray(config.args),
      url: '',
      headers: {},
      env: asStringMap(config.env),
    }
  }
  return { transport: 'unknown', command: '', args: [], url: '', headers: {}, env: {} }
}

function paramsFromSchema(schema: Json | undefined, location: MarketParam['location']): MarketParam[] {
  if (schema === undefined) return []
  const properties = asRecord(schema.properties)
  if (properties === undefined) return []
  const required = new Set(asStringArray(schema.required))
  return Object.entries(properties).map(([name, value]) => {
    const meta = asRecord(value)
    const defaultValue = meta?.default
    return {
      name,
      description: asString(meta?.description),
      required: required.has(name),
      location,
      ...(defaultValue === undefined ? {} : { default: asString(defaultValue) }),
    }
  })
}

function normalizeMsMcp(item: MsMcpItem): MarketMcpEntry {
  const name = asString(item.Name)
  const publisher = asString(item.Publisher)
  const path = asString(item.Path) || publisher.split('/')[0] || 'default'
  const stdio = configFromRecord(firstMcpConfig(item.ServerConfig))
  const http = configFromRecord(firstMcpConfig(item.StreamableHTTPServerConfig))
  const sse = configFromRecord(firstMcpConfig(item.SSEServerConfig))
  const config = stdio.transport !== 'unknown' ? stdio : http.transport !== 'unknown' ? http : sse
  const tools = (item.Tools ?? []).map((tool) => ({
    name: asString(tool.name),
    description: asString(tool.description),
    ...(asRecord(tool.inputSchema) !== undefined ? { inputSchema: asRecord(tool.inputSchema) } : {}),
  })).filter((tool) => tool.name.length > 0)
  const tags = [...new Set([...asStringArray(item.Category), ...asTags(item.Tags)])]
  // id 必须能反解出 `path/name`，否则 `mcpMarket.connect` / `detail` 调用详情接口会失败
  // （同一 Publisher 下的多个 MCP 也会撞 id）。
  const canonicalPath = publisher.includes('/') ? publisher : `${path}/${name}`
  const requiredParams = config.transport === 'stdio'
    ? paramsFromSchema(item.EnvSchema, 'env')
    : config.transport === 'sse'
      ? paramsFromSchema(item.SSEParameterSchema, 'header')
      : config.transport === 'http'
        ? paramsFromSchema(item.StreamableHTTPParameterSchema, 'header')
        : [
            ...paramsFromSchema(item.StreamableHTTPParameterSchema, 'header'),
            ...paramsFromSchema(item.SSEParameterSchema, 'header'),
            ...paramsFromSchema(item.EnvSchema, 'env'),
          ]
  return {
    id: `modelscope:${canonicalPath}`,
    source: 'modelscope',
    name,
    displayName: asString(item.ChineseName) || name,
    description: asString(item.AbstractCN) || asString(item.Abstract) || asString(item.OriginalAbstract),
    category: asString(item.Category?.[0]),
    tags,
    homepage: asString(item.FromSiteUrl),
    detailUrl: `https://modelscope.cn/mcp/servers/${path}/${name}`,
    verified: item.Verifed === true,
    official: asString(item.FromSiteUrl).includes('modelscope.cn'),
    stars: asNumber(item.Stars),
    views: asNumber(item.ViewCount),
    downloads: asNumber(item.CallVolume),
    transport: config.transport,
    command: config.command,
    args: config.args,
    url: config.url,
    headers: config.headers,
    env: config.env,
    requiredParams,
    // 列表响应要控制体积：readme 截断、工具最多 50 条（详情弹层够用）。
    tools: tools.slice(0, 50),
    readme: (asString(item.ReadmeCN) || asString(item.Readme) || asString(item.OriginalReadme)).slice(0, 4000),
    connectable: config.transport !== 'unknown',
  }
}

async function searchModelScopeMcp(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketMcpEntry>> {
  return cached(`ms:mcp:${input.page}:${input.pageSize}:${input.query}`, async () => {
    const data = await fetchJson<MsMcpListResponse>(`${MS_BASE}/api/v1/dolphin/mcpServers`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        PageSize: input.pageSize,
        PageNumber: input.page,
        Query: input.query,
        Criterion: [],
      }),
    })
    const server = data.Data?.McpServer
    const total = asNumber(server?.TotalCount)
    const items = (server?.McpServers ?? []).map(normalizeMsMcp).filter((item) => item.name.length > 0)
    return {
      source: 'modelscope',
      kind: 'mcp',
      query: input.query,
      page: input.page,
      pageSize: input.pageSize,
      total,
      hasMore: input.page * input.pageSize < total,
      items,
    }
  })
}

async function getModelScopeMcp(id: string): Promise<MarketMcpEntry> {
  const [, publisher = ''] = id.split(':')
  const [path = '', name = ''] = publisher.split('/')
  if (name.length === 0) throw new Error(`魔搭 MCP 条目无效：${id}`)
  const data = await cached(`ms:mcp-detail:${path}:${name}`, () =>
    fetchJson<MsMcpDetailResponse>(`${MS_BASE}/api/v1/mcpServers/${encodeURIComponent(path)}/${encodeURIComponent(name)}`),
  )
  if (data.Data === undefined) throw new Error(`魔搭 MCP 条目不存在：${id}`)
  return normalizeMsMcp(data.Data)
}

// ------------------------------------------------------------------ 魔搭技能
interface MsSkillItem {
  Name?: string
  DisplayName?: string
  NickName?: string
  Description?: string
  DescriptionEn?: string
  Path?: string
  Owner?: string
  L1?: { Name?: string; ChineseName?: string }
  L2?: { Name?: string; ChineseName?: string }
  Tags?: string[]
  DownloadCount?: number
  Likes?: number
  ReadMeContent?: string
  SourceURL?: string
  License?: string
}

interface MsSkillListResponse {
  Data?: { TotalCount?: number; SkillCollection?: Array<{ Type?: string; Skill?: MsSkillItem }> }
}

interface MsSkillDetailResponse {
  Data?: MsSkillItem
}

function normalizeMsSkill(item: MsSkillItem): MarketSkillEntry {
  const name = asString(item.Name)
  const owner = asString(item.Path) || asString(item.Owner)
  const category = asString(item.L1?.ChineseName) || asString(item.L1?.Name) || asString(item.L2?.ChineseName)
  return {
    id: `modelscope:${owner}/${name}`,
    source: 'modelscope',
    name,
    owner,
    description: asString(item.Description) || asString(item.DescriptionEn),
    category,
    tags: asTags(item.Tags),
    version: '',
    downloads: asNumber(item.DownloadCount),
    likes: asNumber(item.Likes),
    detailUrl: `https://modelscope.cn/skills/${owner}/${name}`,
    fileUrl: `https://modelscope.cn/skills/${owner}/${name}`,
    installable: true,
  }
}

async function searchModelScopeSkills(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketSkillEntry>> {
  return cached(`ms:skill:${input.page}:${input.pageSize}:${input.query}`, async () => {
    const data = await fetchJson<MsSkillListResponse>(`${MS_BASE}/api/v1/dolphin/skills`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        PageSize: input.pageSize,
        PageNumber: input.page,
        Query: input.query,
        Sort: 'Default',
        Criterion: [],
        WithTopCollection: true,
      }),
    })
    const total = asNumber(data.Data?.TotalCount)
    const items = (data.Data?.SkillCollection ?? [])
      .filter((entry) => entry.Type === 'Skill' && entry.Skill !== undefined)
      .map((entry) => normalizeMsSkill(entry.Skill ?? {}))
      .filter((item) => item.name.length > 0)
    return {
      source: 'modelscope',
      kind: 'skill',
      query: input.query,
      page: input.page,
      pageSize: input.pageSize,
      total,
      hasMore: input.page * input.pageSize < total,
      items,
    }
  })
}

async function getModelScopeSkill(id: string, download: boolean): Promise<{ entry: MarketSkillEntry; markdown?: string }> {
  const [, slug = ''] = id.split(':')
  const [owner = '', name = ''] = slug.split('/')
  if (name.length === 0) throw new Error(`魔搭技能条目无效：${id}`)
  const data = await cached(`ms:skill-detail:${owner}:${name}`, () =>
    fetchJson<MsSkillDetailResponse>(`${MS_BASE}/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`),
  )
  if (data.Data === undefined) throw new Error(`魔搭技能条目不存在：${id}`)
  const entry = normalizeMsSkill(data.Data)
  return { entry, ...(download ? { markdown: asString(data.Data.ReadMeContent) } : {}) }
}

// ------------------------------------------------------------------ HF 公共
interface HfHit {
  name?: string
  type?: string
  likes?: number
  tags?: string
  isReadmeFile?: boolean
  readmeStartLine?: number
}

interface HfSearchResponse {
  estimatedTotalHits?: number
  hits?: HfHit[]
}

interface HfTreeEntry {
  type?: string
  path?: string
  size?: number
}

const HF_TYPES = ['model', 'dataset', 'space'] as const
type HfRepoType = (typeof HF_TYPES)[number]

function repoTypePath(type: HfRepoType): string {
  return type === 'model' ? 'models' : type === 'dataset' ? 'datasets' : 'spaces'
}

async function hfSearch(query: string, limit: number): Promise<{ total: number; hits: HfHit[] }> {
  const hits: HfHit[] = []
  let total = 0
  const perType = Math.max(1, Math.ceil(limit / HF_TYPES.length))
  const results = await Promise.allSettled(
    HF_TYPES.map((type) =>
      hfJson<HfSearchResponse>(
        `/api/search/full-text?q=${encodeURIComponent(query)}&type=${type}&limit=${perType}`,
      ),
    ),
  )
  for (const result of results) {
    if (result.status !== 'fulfilled') continue
    total += asNumber(result.value.estimatedTotalHits)
    hits.push(...(result.value.hits ?? []))
  }
  if (hits.length === 0 && results.every((result) => result.status === 'rejected')) {
    const reason = results.find((result) => result.status === 'rejected')
    if (reason !== undefined && reason.status === 'rejected') throw reason.reason
  }
  return { total, hits: hits.filter((hit) => asString(hit.name).length > 0) }
}

async function hfTree(repo: string, type: HfRepoType): Promise<HfTreeEntry[]> {
  return cached(`hf:tree:${type}:${repo}`, async () => {
    const data = await hfJson<HfTreeEntry[]>(
      `/api/${repoTypePath(type)}/${repo}/tree/main?recursive=true`,
    )
    return Array.isArray(data) ? data : []
  })
}

async function hfReadme(repo: string): Promise<string> {
  return cached(`hf:readme:${repo}`, () => hfText(`/${repo}/resolve/main/README.md`), 10 * 60 * 1000)
}

async function hfSkillFile(repo: string, filePath: string): Promise<string> {
  return cached(`hf:skill:${repo}:${filePath}`, () => hfText(`/${repo}/resolve/main/${filePath}`), 10 * 60 * 1000)
}

/** 从 README 里抽出所有 `mcpServers` JSON 配置块。 */
function extractMcpConfigs(markdown: string): Array<{ name: string; config: Json }> {
  const out: Array<{ name: string; config: Json }> = []
  // 逐行配对围栏：开围栏可能带语言（```json），闭围栏通常只有 ```；
  // 用正则一次匹配会把「闭围栏 + 下一个开围栏」错配成一对。
  let inBlock = false
  let buffer: string[] = []
  const flush = (): void => {
    const text = buffer.join('\n').trim()
    buffer = []
    if (!text.includes('mcpServers')) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    const servers = asRecord(asRecord(parsed)?.mcpServers)
    if (servers === undefined) return
    for (const [name, value] of Object.entries(servers)) {
      const config = asRecord(value)
      if (config !== undefined) out.push({ name, config })
    }
  }
  for (const line of markdown.split(/\r?\n/u)) {
    if (/^\s*```/.test(line)) {
      if (inBlock) {
        inBlock = false
        flush()
      } else {
        inBlock = true
        buffer = []
      }
      continue
    }
    if (inBlock) buffer.push(line)
  }
  return out
}

function firstParagraph(markdown: string): string {
  const lines = markdown
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('```') && !line.startsWith('!['))
  return lines.slice(0, 2).join(' ').slice(0, 240)
}

// ------------------------------------------------------------------ HF MCP
function normalizeHfMcp(hit: HfHit, configs: Array<{ name: string; config: Json }>, readme: string): MarketMcpEntry[] {
  const repo = asString(hit.name)
  const tags = asTags(hit.tags)
  const description = firstParagraph(readme) || tags.slice(0, 3).join(' · ')
  return configs.map(({ name, config }) => {
    const normalized = configFromRecord(config)
    return {
      id: `huggingface:${repo}:${name}`,
      source: 'huggingface',
      name,
      displayName: name,
      description,
      category: tags.includes('mcp-server') ? 'MCP' : '其他',
      tags,
      homepage: `https://huggingface.co/${repo}`,
      detailUrl: `https://huggingface.co/${repo}/blob/main/README.md`,
      verified: false,
      official: repo.startsWith('huggingface/'),
      stars: asNumber(hit.likes),
      views: 0,
      downloads: 0,
      transport: normalized.transport,
      command: normalized.command,
      args: normalized.args,
      url: normalized.url,
      headers: normalized.headers,
      env: normalized.env,
      requiredParams: [],
      tools: [],
      readme: readme.slice(0, 4000),
      connectable: normalized.transport !== 'unknown',
    } satisfies MarketMcpEntry
  }).filter((entry) => entry.name.length > 0)
}

/** 让「真的像 MCP 服务器」的仓库排在前面，减少 README 白读。 */
function mcpHitScore(hit: HfHit): number {
  const tags = asTags(hit.tags).join(' ').toLowerCase()
  const name = asString(hit.name).toLowerCase()
  let score = 0
  if (tags.includes('mcp-server')) score += 6
  if (tags.includes('mcp')) score += 3
  if (tags.includes('model-context-protocol')) score += 2
  if (name.includes('mcp')) score += 1
  score += Math.min(4, Math.log10(Math.max(1, asNumber(hit.likes)) + 1) * 2)
  return score
}

interface HfRepoSummary {
  id?: string
  likes?: number
  tags?: string[]
  sdk?: string
  createdAt?: string
}

async function hfTaggedRepos(kind: 'model' | 'space', limit: number): Promise<HfRepoSummary[]> {
  return cached(`hf:tagged:${kind}:${limit}`, async () => {
    const data = await hfJson<HfRepoSummary[]>(
      `/api/${kind === 'model' ? 'models' : 'spaces'}?filter=mcp-server&limit=${limit}`,
    )
    return Array.isArray(data) ? data : []
  })
}

function normalizeHfTaggedRepo(repo: HfRepoSummary, kind: 'model' | 'space'): MarketMcpEntry {
  const id = asString(repo.id)
  const name = id.split('/').pop() ?? id
  const tags = asStringArray(repo.tags)
  return {
    id: `huggingface:${kind}:${id}`,
    source: 'huggingface',
    name,
    displayName: name,
    description: tags.slice(0, 3).join(' · ') || `Hugging Face ${kind}（mcp-server）`,
    category: 'MCP',
    tags,
    homepage: `https://huggingface.co/${id}`,
    detailUrl: kind === 'space' ? `https://huggingface.co/spaces/${id}` : `https://huggingface.co/${id}`,
    verified: false,
    official: id.startsWith('huggingface/'),
    stars: asNumber(repo.likes),
    views: 0,
    downloads: 0,
    transport: 'unknown',
    command: '',
    args: [],
    url: '',
    headers: {},
    env: {},
    requiredParams: [],
    tools: [],
    readme: '',
    connectable: false,
  }
}

async function fetchHuggingFaceMcp(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketMcpEntry>> {
  const searchQuery = input.query.length > 0 ? `${input.query} mcpServers` : 'mcpServers'
  const { total, hits } = await hfSearch(searchQuery, input.pageSize * 3)
  const start = (input.page - 1) * input.pageSize
  const slice = [...hits]
    .sort((left, right) => mcpHitScore(right) - mcpHitScore(left))
    .slice(start, start + input.pageSize)
  const entries: MarketMcpEntry[] = []
  const results = await Promise.allSettled(
    slice.map(async (hit) => {
      const repo = asString(hit.name)
      const readme = await hfReadme(repo).catch(() => '')
      return normalizeHfMcp(hit, extractMcpConfigs(readme), readme)
    }),
  )
  for (const result of results) {
    if (result.status === 'fulfilled') entries.push(...result.value)
  }
  // 带 `mcp-server` 标签的仓库（Space / Model）只作为补充：有查询词时必须与
  // 查询相关，否则会把同一批通用仓库混进每一次搜索结果里，并挤掉可连接条目。
  const queryTerms = input.query.toLowerCase().split(/\s+/u).filter((term) => term.length >= 2)
  const tagged = queryTerms.length === 0
    ? await Promise.allSettled([
        hfTaggedRepos('space', input.pageSize),
        hfTaggedRepos('model', input.pageSize),
      ])
    : []
  const taggedEntries: MarketMcpEntry[] = []
  for (const [index, result] of tagged.entries()) {
    if (result.status !== 'fulfilled') continue
    const kind = index === 0 ? 'space' : 'model'
    taggedEntries.push(...result.value.map((repo) => normalizeHfTaggedRepo(repo, kind)))
  }
  const seen = new Set(entries.map((entry) => entry.id))
  const merged = [...entries, ...taggedEntries.filter((entry) => !seen.has(entry.id))]
  const items = merged.slice(0, input.pageSize)
  return {
    source: 'huggingface',
    kind: 'mcp',
    query: input.query,
    page: input.page,
    pageSize: input.pageSize,
    total: Math.max(total, start + items.length),
    hasMore: start + input.pageSize < hits.length || merged.length > items.length,
    items,
  }
}

async function searchHuggingFaceMcp(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketMcpEntry>> {
  return cached(`hf:mcp:${input.page}:${input.pageSize}:${input.query}`, () => fetchHuggingFaceMcp(input))
}

async function getHuggingFaceMcp(id: string): Promise<MarketMcpEntry> {
  const [, second = '', third = ''] = id.split(':')
  // 标签来源的 id 形如 `huggingface:space:<repo>` / `huggingface:model:<repo>`，
  // 没有 README 配置；直接回一个不可连接、可「配置」的条目。
  if ((second === 'space' || second === 'model') && third.length > 0) {
    return normalizeHfTaggedRepo({ id: third }, second)
  }
  const repo = second
  const name = third
  if (repo.length === 0) throw new Error(`HF MCP 条目无效：${id}`)
  const readme = await hfReadme(repo)
  const entry = normalizeHfMcp({ name: repo }, extractMcpConfigs(readme), readme).find(
    (item) => item.name === name,
  )
  if (entry === undefined) throw new Error(`HF MCP 条目不存在：${id}`)
  return entry
}

// ------------------------------------------------------------------ HF 技能
function skillNameFromPath(repo: string, filePath: string): { name: string; owner: string } {
  const parts = filePath.split('/').filter((part) => part.length > 0)
  const owner = repo.split('/')[0] ?? ''
  const dir = parts.length > 1 ? parts[parts.length - 2] ?? '' : repo.split('/').pop() ?? ''
  return { name: dir.length > 0 ? dir : repo.split('/').pop() ?? 'skill', owner }
}

function normalizeHfSkill(hit: HfHit, repo: string, type: HfRepoType, filePath: string): MarketSkillEntry {
  const { name, owner } = skillNameFromPath(repo, filePath)
  const tags = asTags(hit.tags)
  return {
    id: `huggingface:${type}:${repo}:${filePath}`,
    source: 'huggingface',
    name,
    owner,
    description: tags.slice(0, 3).join(' · ') || `Hugging Face ${type} 仓库中的 SKILL.md`,
    category: tags.includes('agent-skills') ? 'Agent Skills' : '其他',
    tags,
    version: '',
    downloads: 0,
    likes: asNumber(hit.likes),
    detailUrl: `https://huggingface.co/${repo}/blob/main/${filePath}`,
    fileUrl: `https://huggingface.co/${repo}/resolve/main/${filePath}`,
    installable: true,
  }
}

async function fetchHuggingFaceSkills(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketSkillEntry>> {
  const searchQuery = input.query.length > 0 ? `${input.query} SKILL.md` : 'SKILL.md'
  const { total, hits } = await hfSearch(searchQuery, input.pageSize * 2)
  const start = (input.page - 1) * input.pageSize
  const slice = hits.slice(start, start + input.pageSize)
  const entries: MarketSkillEntry[] = []
  let failed = 0
  const results = await Promise.allSettled(
    slice.map(async (hit) => {
      const repo = asString(hit.name)
      const type = (HF_TYPES.includes(asString(hit.type) as HfRepoType) ? asString(hit.type) : 'model') as HfRepoType
      try {
        const tree = await hfTree(repo, type)
        return {
          failed: false,
          entries: tree
            .filter((entry) => asString(entry.path).toLowerCase().endsWith('skill.md'))
            .map((entry) => normalizeHfSkill(hit, repo, type, asString(entry.path))),
        }
      } catch {
        return { failed: true, entries: [] as MarketSkillEntry[] }
      }
    }),
  )
  for (const result of results) {
    if (result.status === 'fulfilled') {
      entries.push(...result.value.entries)
      if (result.value.failed) failed += 1
    } else {
      failed += 1
    }
  }
  const items = entries.slice(0, input.pageSize)
  return {
    source: 'huggingface',
    kind: 'skill',
    query: input.query,
    page: input.page,
    pageSize: input.pageSize,
    total,
    hasMore: start + input.pageSize < hits.length,
    items,
    ...(items.length === 0 && hits.length > 0 && failed > 0
      ? { error: '无法读取 Hugging Face 仓库文件树（可能触发限流），请稍后重试' }
      : {}),
  }
}

async function searchHuggingFaceSkills(input: {
  query: string
  page: number
  pageSize: number
}): Promise<MarketPage<MarketSkillEntry>> {
  return cached(`hf:skill:${input.page}:${input.pageSize}:${input.query}`, () => fetchHuggingFaceSkills(input))
}

async function getHuggingFaceSkill(id: string, download: boolean): Promise<{ entry: MarketSkillEntry; markdown?: string }> {
  const [, typeText = 'model', repo = '', ...rest] = id.split(':')
  const filePath = rest.join(':')
  if (repo.length === 0 || filePath.length === 0) throw new Error(`HF 技能条目无效：${id}`)
  const type = (HF_TYPES.includes(typeText as HfRepoType) ? typeText : 'model') as HfRepoType
  const entry = normalizeHfSkill({ name: repo }, repo, type, filePath)
  if (!download) return { entry }
  const markdown = await hfSkillFile(repo, filePath)
  return { entry, markdown }
}

// ------------------------------------------------------------------ 内置技能
function normalizeBuiltinSkill(entry: SkillMarketEntry): MarketSkillEntry {
  return {
    id: `builtin:${entry.id}`,
    source: 'builtin',
    name: entry.name,
    owner: 'Wexora',
    description: entry.description,
    category: entry.category,
    tags: [...entry.tags],
    version: entry.version,
    downloads: 0,
    likes: 0,
    detailUrl: '',
    fileUrl: '',
    installable: true,
    instruction: entry.instruction,
    allowed_tools: [...entry.allowed_tools],
  }
}

function searchBuiltinSkills(query: string, page: number, pageSize: number): MarketPage<MarketSkillEntry> {
  const needle = query.trim().toLowerCase()
  const all = listSkillMarket()
    .map(normalizeBuiltinSkill)
    .filter((entry) => {
      if (needle.length === 0) return true
      return `${entry.name} ${entry.description} ${entry.tags.join(' ')} ${entry.category}`
        .toLowerCase()
        .includes(needle)
    })
  const start = (page - 1) * pageSize
  return {
    source: 'builtin',
    kind: 'skill',
    query,
    page,
    pageSize,
    total: all.length,
    hasMore: start + pageSize < all.length,
    items: all.slice(start, start + pageSize),
  }
}

// ------------------------------------------------------------------ 对外 API
function mergePages<T extends { source: string }>(
  pages: MarketPage<T>[],
  input: { source: MarketScope; kind: MarketKind; query: string; page: number; pageSize: number },
): MarketPage<T> {
  // 轮询交错：每个来源先各出一块，避免「全部来源」被单一来源占满。
  const items: T[] = []
  const max = pages.reduce((value, page) => Math.max(value, page.items.length), 0)
  for (let index = 0; index < max; index += 1) {
    for (const page of pages) {
      const item = page.items[index]
      if (item !== undefined) items.push(item)
    }
  }
  const errors = pages.map((page) => page.error).filter((error): error is string => error !== undefined && error.length > 0)
  const total = pages.reduce((sum, page) => sum + page.total, 0)
  return {
    source: input.source,
    kind: input.kind,
    query: input.query,
    page: input.page,
    pageSize: input.pageSize,
    total,
    hasMore: pages.some((page) => page.hasMore),
    items: items.slice(0, input.pageSize),
    ...(errors.length > 0 ? { error: errors.join('；') } : {}),
  }
}

/** 「全部来源」里给慢来源设上限：超时先返回快来源，慢来源下次刷新再补。 */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
}

function emptyPage<T>(
  source: MarketScope,
  kind: MarketKind,
  query: string,
  page: number,
  pageSize: number,
  error: string,
): MarketPage<T> {
  return {
    source,
    kind,
    query,
    page,
    pageSize,
    total: 0,
    hasMore: false,
    items: [],
    error,
  }
}

export async function searchMcpMarket(input: {
  source?: string
  query?: string
  page?: number
  pageSize?: number
}): Promise<MarketPage<MarketMcpEntry>> {
  const source = input.source === 'modelscope' || input.source === 'huggingface' || input.source === 'all'
    ? input.source
    : 'all'
  const query = asString(input.query)
  const page = clampPage(asNumber(input.page))
  const pageSize = clampPageSize(asNumber(input.pageSize))
  const params = { query, page, pageSize }
  if (source === 'modelscope') return searchModelScopeMcp(params)
  if (source === 'huggingface') return searchHuggingFaceMcp(params)
  const results = await Promise.allSettled([
    searchModelScopeMcp(params),
    withTimeout(
      searchHuggingFaceMcp(params),
      6000,
      emptyPage('huggingface', 'mcp', query, page, pageSize, 'Hugging Face 响应超时，请稍后刷新'),
    ),
  ])
  const pages: MarketPage<MarketMcpEntry>[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      pages.push(result.value)
    } else {
      pages.push({
        source: 'all',
        kind: 'mcp',
        query,
        page,
        pageSize,
        total: 0,
        hasMore: false,
        items: [],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
    }
  }
  return mergePages(pages, { source, kind: 'mcp', query, page, pageSize })
}

function peekPage<T>(key: string): MarketPage<T> | undefined {
  const hit = cache.get(key)
  if (hit === undefined || Date.now() - hit.at >= CACHE_TTL) return undefined
  const value = hit.value as MarketPage<T> | undefined
  if (value === undefined || value === null || typeof value !== 'object' || !Array.isArray(value.items)) {
    return undefined
  }
  // 空页当作没有缓存，让调用方走网络重试。
  if (value.items.length === 0) return undefined
  return { ...value, cached: true }
}

function normalizeScope(source: string | undefined, kind: MarketKind): MarketScope {
  if (source === 'modelscope' || source === 'huggingface' || source === 'all') return source
  if (kind === 'skill' && source === 'builtin') return 'builtin'
  return 'all'
}

/** 只读缓存（不触发网络）：客户端首屏用，配合后台刷新。 */
export function peekMcpMarket(input: {
  source?: string
  query?: string
  page?: number
  pageSize?: number
}): MarketPage<MarketMcpEntry> | undefined {
  const source = normalizeScope(input.source, 'mcp')
  const query = asString(input.query)
  const page = clampPage(asNumber(input.page))
  const pageSize = clampPageSize(asNumber(input.pageSize))
  const ms = peekPage<MarketMcpEntry>(`ms:mcp:${page}:${pageSize}:${query}`)
  const hf = peekPage<MarketMcpEntry>(`hf:mcp:${page}:${pageSize}:${query}`)
  if (source === 'modelscope') return ms
  if (source === 'huggingface') return hf
  if (ms === undefined && hf === undefined) return undefined
  return {
    ...mergePages(
      [
        ms ?? emptyPage('modelscope', 'mcp', query, page, pageSize, ''),
        hf ?? emptyPage('huggingface', 'mcp', query, page, pageSize, ''),
      ],
      { source, kind: 'mcp', query, page, pageSize },
    ),
    cached: true,
  }
}

/** 只读缓存（不触发网络）：客户端首屏用，配合后台刷新。 */
export function peekSkillMarket(input: {
  source?: string
  query?: string
  page?: number
  pageSize?: number
}): MarketPage<MarketSkillEntry> | undefined {
  const source = normalizeScope(input.source, 'skill')
  const query = asString(input.query)
  const page = clampPage(asNumber(input.page))
  const pageSize = clampPageSize(asNumber(input.pageSize))
  const builtin = searchBuiltinSkills(query, page, pageSize)
  if (source === 'builtin') return builtin
  const ms = peekPage<MarketSkillEntry>(`ms:skill:${page}:${pageSize}:${query}`)
  const hf = peekPage<MarketSkillEntry>(`hf:skill:${page}:${pageSize}:${query}`)
  if (source === 'modelscope') return ms
  if (source === 'huggingface') return hf
  const pages = [ms, hf, builtin].filter((page): page is MarketPage<MarketSkillEntry> => page !== undefined)
  return {
    ...mergePages(pages, { source, kind: 'skill', query, page, pageSize }),
    cached: true,
  }
}

export async function getMcpMarketEntry(source: string, id: string): Promise<MarketMcpEntry> {
  if (source === 'modelscope') return getModelScopeMcp(id)
  if (source === 'huggingface') return getHuggingFaceMcp(id)
  throw new Error(`未知市场来源：${source}`)
}

export async function searchSkillMarket(input: {
  source?: string
  query?: string
  page?: number
  pageSize?: number
}): Promise<MarketPage<MarketSkillEntry>> {
  const source = input.source === 'modelscope' || input.source === 'huggingface' || input.source === 'builtin' || input.source === 'all'
    ? input.source
    : 'all'
  const query = asString(input.query)
  const page = clampPage(asNumber(input.page))
  const pageSize = clampPageSize(asNumber(input.pageSize))
  const params = { query, page, pageSize }
  if (source === 'modelscope') return searchModelScopeSkills(params)
  if (source === 'huggingface') return searchHuggingFaceSkills(params)
  if (source === 'builtin') return searchBuiltinSkills(query, page, pageSize)
  const results = await Promise.allSettled([
    searchModelScopeSkills(params),
    withTimeout(
      searchHuggingFaceSkills(params),
      6000,
      emptyPage('huggingface', 'skill', query, page, pageSize, 'Hugging Face 响应超时，请稍后刷新'),
    ),
    Promise.resolve(searchBuiltinSkills(query, page, pageSize)),
  ])
  const pages: MarketPage<MarketSkillEntry>[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      pages.push(result.value)
    } else {
      pages.push({
        source: 'all',
        kind: 'skill',
        query,
        page,
        pageSize,
        total: 0,
        hasMore: false,
        items: [],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
    }
  }
  return mergePages(pages, { source, kind: 'skill', query, page, pageSize })
}

/**
 * 启动预热：先把魔搭首屏拉进缓存，HF 在后台慢慢补。
 *
 * 调用方应在 `server.listen` 之后用 `setTimeout` 触发，避免拖慢启动；
 * 预热失败只打日志，不影响后续按需加载。
 */
export function warmMarketCache(): void {
  const started = Date.now()
  void Promise.allSettled([
    searchMcpMarket({ source: 'modelscope', page: 1, pageSize: DEFAULT_PAGE_SIZE }),
    searchSkillMarket({ source: 'modelscope', query: '', page: 1, pageSize: DEFAULT_PAGE_SIZE }),
  ]).then((results) => {
    const ok = results.filter((result) => result.status === 'fulfilled').length
    console.log(`[wexora-server] 市场预热（魔搭）完成：${ok}/${results.length}，${Date.now() - started}ms`)
  })
  void Promise.allSettled([
    searchHuggingFaceMcp({ query: '', page: 1, pageSize: DEFAULT_PAGE_SIZE }),
    searchHuggingFaceSkills({ query: '', page: 1, pageSize: DEFAULT_PAGE_SIZE }),
  ]).then((results) => {
    if (results.every((result) => result.status === 'fulfilled')) {
      console.log('[wexora-server] 市场预热（Hugging Face）完成')
    }
  })
}

export async function getSkillMarketEntry(
  source: string,
  id: string,
  options?: { download?: boolean },
): Promise<{ entry: MarketSkillEntry; markdown?: string }> {
  const download = options?.download === true
  if (source === 'modelscope') return getModelScopeSkill(id, download)
  if (source === 'huggingface') return getHuggingFaceSkill(id, download)
  if (source === 'builtin') {
    const slug = id.replace(/^builtin:/u, '')
    const entry = findSkillMarketEntry(slug)
    if (entry === undefined) throw new Error(`内置技能不存在：${id}`)
    const normalized = normalizeBuiltinSkill(entry)
    return { entry: normalized, ...(download ? { markdown: entry.instruction } : {}) }
  }
  throw new Error(`未知市场来源：${source}`)
}

/** 清理缓存（数据源接口变更 / 用户手动刷新时用）。 */
export function clearMarketCache(): void {
  cache.clear()
}
