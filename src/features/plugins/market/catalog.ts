/**
 * 插件市场目录契约（dsh-market `catalog-served/v1`）。
 *
 * 事实来源：`~/.dsh/dsh-market/catalog-served/v1/<keyHash>.json`（桌面版下载
 * 并缓存的 awesome-dsh-plugin 目录）。顶层信封：
 *   { schema, keyHash, etag, modified, version, data }
 * `data` 是真正的目录：name / url / source / updated / count / categories / plugins。
 * 每个插件条目带 `install`（CLI 安装命令）与 `capabilities`（shell / fs-write /
 * network / env 等），市场 UI 直接读这些字段。
 *
 * 这里只做「结构化 + 校验 + 文案选取」，不发起请求（见 `sources.ts`）。
 */

/** 中英双语文案（市场目录的 description / categories 都是这个形状）。 */
export interface MarketLocalizedText {
  en?: string
  zh?: string
}

/** 目录里的一个插件。 */
export interface MarketPlugin {
  /** 短名（目录主键，安装集合用它）。 */
  name: string
  /** 拥有者（GitHub owner）。 */
  owner: string
  /** 源码地址。 */
  url: string
  /** 市场详情页。 */
  page: string
  /** 分类 id 列表（指向 `categories`）。 */
  category: string[]
  /** 中英描述。 */
  description: MarketLocalizedText
  /** npm 包名（可能为空）。 */
  npm: string | null
  /** 最新版本（可能为空）。 */
  version: string | null
  /** GitHub star 数（可能为空）。 */
  stars: number | null
  /** npm 下载量（可能为空）。 */
  downloads: number | null
  /** 声明的能力（shell / fs-read / fs-write / network / env ...）。 */
  capabilities: string[]
  /** 能力红线（目录标注的禁止项）。 */
  capabilityRedLines: string[]
  /** 安装命令（`dsh plugin --profile <profile> add ...`）。 */
  install: string
  /** 收录日期（YYYY-MM-DD）。 */
  added: string
  /** 图标 URL（可能为空）。 */
  icon: string | null
  /** 截图 URL 列表。 */
  screenshots: string[]
}

/** 一个分类的双语名。 */
export interface MarketCategory {
  en: string
  zh: string
}

/** 目录主体（信封的 `data`）。 */
export interface MarketCatalogData {
  name: string
  url: string
  source: string
  updated: string
  count: number
  categories: Record<string, MarketCategory>
  plugins: MarketPlugin[]
}

/** 本地快照/远端拉取后统一成的目录信封。 */
export interface MarketCatalog {
  schema: string
  /** 快照抓取时间（仅离线快照有）。 */
  capturedAt?: string
  /** 上游元数据（快照里保存，用于说明数据新鲜度）。 */
  upstream?: {
    name: string
    url: string
    updated: string
    count: number
    etag?: string
    modified?: string
  }
  data: MarketCatalogData
}

export const MARKET_CATALOG_SCHEMA = 'dsh-market/catalog-served/v1'

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function asLocalizedText(value: unknown): MarketLocalizedText {
  if (typeof value !== 'object' || value === null) return {}
  const record = value as Record<string, unknown>
  return {
    ...(typeof record.en === 'string' ? { en: record.en } : {}),
    ...(typeof record.zh === 'string' ? { zh: record.zh } : {}),
  }
}

function asCategory(value: unknown): MarketCategory {
  const text = asLocalizedText(value)
  return { en: text.en ?? '', zh: text.zh ?? '' }
}

function asPlugin(value: unknown): MarketPlugin | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const name = asString(record.name)
  const owner = asString(record.owner)
  if (name.length === 0) return null
  const install = asString(record.install)
  return {
    name,
    owner,
    url: asString(record.url),
    page: asString(record.page),
    category: asStringArray(record.category),
    description: asLocalizedText(record.description),
    npm: asNullableString(record.npm),
    version: asNullableString(record.version),
    stars: asNumber(record.stars),
    downloads: asNumber(record.downloads),
    capabilities: asStringArray(record.capabilities),
    capabilityRedLines: asStringArray(record.capabilityRedLines),
    install,
    added: asString(record.added),
    icon: asNullableString(record.icon),
    screenshots: asStringArray(record.screenshots),
  }
}

/**
 * 解析并校验目录。远端拉取的 body 与本地快照都走这里，字段缺失时给出可用默认值，
 * 但 `schema` 不含 `catalog-served` 或 `plugins` 不是数组时抛错（避免把别的 JSON
 * 当成市场目录渲染。
 */
export function parseMarketCatalog(raw: unknown): MarketCatalog {
  if (typeof raw !== 'object' || raw === null) throw new Error('market catalog: 顶层不是对象')
  const envelope = raw as Record<string, unknown>
  const schema = asString(envelope.schema)
  if (!schema.includes('catalog-served')) {
    throw new Error(`market catalog: 无法识别的 schema（${schema || '缺失'}）`)
  }
  const dataRaw = envelope.data
  if (typeof dataRaw !== 'object' || dataRaw === null) {
    throw new Error('market catalog: 缺少 data')
  }
  const record = dataRaw as Record<string, unknown>
  const plugins = Array.isArray(record.plugins)
    ? record.plugins.map(asPlugin).filter((row): row is MarketPlugin => row !== null)
    : []
  const categoriesRaw =
    typeof record.categories === 'object' && record.categories !== null
      ? (record.categories as Record<string, unknown>)
      : {}
  const categories: Record<string, MarketCategory> = {}
  for (const [id, value] of Object.entries(categoriesRaw)) {
    categories[id] = asCategory(value)
  }
  const upstreamRaw = envelope.upstream
  const upstream =
    typeof upstreamRaw === 'object' && upstreamRaw !== null
      ? (() => {
          const row = upstreamRaw as Record<string, unknown>
          return {
            name: asString(row.name),
            url: asString(row.url),
            updated: asString(row.updated),
            count: typeof row.count === 'number' ? row.count : 0,
            ...(typeof row.etag === 'string' ? { etag: row.etag } : {}),
            ...(typeof row.modified === 'string' ? { modified: row.modified } : {}),
          }
        })()
      : undefined
  return {
    schema,
    ...(typeof envelope.capturedAt === 'string' ? { capturedAt: envelope.capturedAt } : {}),
    ...(upstream !== undefined ? { upstream } : {}),
    data: {
      name: asString(record.name),
      url: asString(record.url),
      source: asString(record.source),
      updated: asString(record.updated),
      count: typeof record.count === 'number' ? record.count : plugins.length,
      categories,
      plugins,
    },
  }
}

/** 按当前 locale 选取文案，缺失时退回另一语言，再缺失退回空串。 */
export function pickMarketText(text: MarketLocalizedText, locale: string): string {
  if (locale === 'zh') return text.zh || text.en || ''
  return text.en || text.zh || ''
}

/** 分类显示名（当前 locale 优先）。 */
export function categoryLabel(
  id: string,
  categories: Record<string, MarketCategory>,
  locale: string,
): string {
  const row = categories[id]
  if (row === undefined) return id
  const text = pickMarketText(row, locale)
  return text.length > 0 ? text : id
}

/** 列表搜索：名称 / 拥有者 / 描述 / 分类显示名。 */
export function matchesMarketPlugin(
  plugin: MarketPlugin,
  query: string,
  categories: Record<string, MarketCategory>,
  locale: string,
): boolean {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return true
  const haystack = [
    plugin.name,
    plugin.owner,
    plugin.npm ?? '',
    plugin.install,
    plugin.description.en ?? '',
    plugin.description.zh ?? '',
    ...plugin.category.map((id) => categoryLabel(id, categories, locale)),
  ]
    .join('\n')
    .toLowerCase()
  return haystack.includes(needle)
}

/** 分类条的主分类顺序（对齐插件市场顶部的分类 pills）。 */
export const MAIN_CATEGORY_ORDER: readonly string[] = [
  'agi',
  'ui',
  'usage',
  'theme',
  'model',
  'identity',
  'session',
  'memory',
  'tools',
]

/** 分类 id 排序：主分类在前（按上面的顺序），其余按字母，保证分类条稳定。 */
export function orderedCategoryIds(categories: Record<string, MarketCategory>): string[] {
  const rank = new Map(MAIN_CATEGORY_ORDER.map((id, index) => [id, index]))
  return Object.keys(categories).sort((a, b) => {
    const ra = rank.get(a)
    const rb = rank.get(b)
    if (ra !== undefined || rb !== undefined) {
      return (ra ?? Number.MAX_SAFE_INTEGER) - (rb ?? Number.MAX_SAFE_INTEGER)
    }
    return a.localeCompare(b)
  })
}

/** 每个分类的条目数（用于分类条上的数量）。 */
export function countByCategory(plugins: readonly MarketPlugin[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const plugin of plugins) {
    for (const id of plugin.category) counts[id] = (counts[id] ?? 0) + 1
  }
  return counts
}

/** 大数字缩写：95 → 95，148700 → 148.7k，11700000 → 11.7M。 */
export function formatCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value < 1000) return String(value)
  if (value < 1_000_000) {
    const k = value / 1000
    return `${k < 100 ? k.toFixed(1) : Math.round(k).toString()}k`
  }
  return `${(value / 1_000_000).toFixed(1)}M`
}

const CAPABILITY_LABELS: Record<string, string> = {
  shell: 'Shell 执行',
  'fs-read': '文件读取',
  'fs-write': '文件写入',
  fs: '文件系统',
  env: '环境变量',
  network: '网络访问',
  net: '网络访问',
  credentials: '凭据访问',
  llm: '模型调用',
  'dynamic-code': '动态代码',
  'host-runtime': '宿主运行时',
  host: '宿主运行时',
  subagent: '子智能体',
  settings: '设置读写',
  sessions: '会话访问',
  workspace: '工作区访问',
  tools: '工具注册',
  events: '事件订阅',
  webServer: 'HTTP 服务',
}

/** 能力的中文显示名（未声明的能力原样返回）。 */
export function capabilityLabel(id: string): string {
  return CAPABILITY_LABELS[id] ?? id
}

export function capabilityLabels(ids: readonly string[]): string[] {
  return ids.map(capabilityLabel)
}

interface ParsedVersion {
  core: number[]
  pre: string[]
}

function parseVersion(raw: string): ParsedVersion | null {
  const value = raw.trim().replace(/^v/i, '')
  if (!/^\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) return null
  // 构建元数据（`+build`）不参与版本优先级，先剥掉。
  const [coreAndPre] = value.split('+', 2)
  const [corePart, prePart] = coreAndPre.split('-', 2)
  return {
    core: corePart.split('.').map((part) => Number.parseInt(part, 10)),
    pre: prePart !== undefined && prePart.length > 0 ? prePart.split('.') : [],
  }
}

/**
 * 宽松 semver 比较：支持 `v` 前缀、缺省补丁位与预发布段。
 * 无法解析时退回字符串比较（带数字序），保证排序稳定。
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (pa === null || pb === null) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  }
  for (let index = 0; index < 3; index += 1) {
    const delta = (pa.core[index] ?? 0) - (pb.core[index] ?? 0)
    if (delta !== 0) return delta
  }
  // 正式版 > 预发布版。
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  for (let index = 0; index < Math.max(pa.pre.length, pb.pre.length); index += 1) {
    const left = pa.pre[index]
    const right = pb.pre[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right)
      if (delta !== 0) return delta
    } else if (leftNumeric) {
      return -1
    } else if (rightNumeric) {
      return 1
    } else {
      const delta = left.localeCompare(right)
      if (delta !== 0) return delta
    }
  }
  return 0
}

/** 目录里的版本是否比已安装版本更新。 */
export function isNewerVersion(
  installed: string | null,
  available: string | null,
): boolean {
  if (installed === null || available === null) return false
  if (installed.length === 0 || available.length === 0) return false
  return compareVersions(available, installed) > 0
}

export function compareByStars(a: MarketPlugin, b: MarketPlugin): number {
  return (b.stars ?? 0) - (a.stars ?? 0)
}

export function compareByDownloads(a: MarketPlugin, b: MarketPlugin): number {
  return (b.downloads ?? 0) - (a.downloads ?? 0)
}

/** 收录日期倒序（新的在前）；缺失日期排最后。 */
export function compareByAdded(a: MarketPlugin, b: MarketPlugin): number {
  if (a.added.length === 0) return 1
  if (b.added.length === 0) return -1
  return b.added.localeCompare(a.added)
}

/** 「让 AI 猜你喜欢什么插件」：以下载量为主、star 为辅的推荐序。 */
export function recommendedPlugins(
  plugins: readonly MarketPlugin[],
  limit: number,
): MarketPlugin[] {
  return [...plugins]
    .sort((a, b) => compareByDownloads(a, b) || compareByStars(a, b))
    .slice(0, limit)
}

/** 「最近收录」：按收录日期倒序。 */
export function recentPlugins(plugins: readonly MarketPlugin[], limit: number): MarketPlugin[] {
  return [...plugins].sort(compareByAdded).slice(0, limit)
}
