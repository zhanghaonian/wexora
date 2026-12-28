/**
 * `mcpSkills.*` 域的方法装配：MCP 与技能**市场**的 AI 智能搜索。
 *
 * 数据源只有市场（魔搭社区 / Hugging Face / 内置技能），不搜索本机已经安装
 * 或已经连接的 MCP 服务器与技能 —— 用户要的是「发现新的可连接 / 可安装条目」。
 *
 * 流程：
 *   1. `analyzeQuery` 理解自然语言意图，调用 `searchMcpMarket` / `searchSkillMarket`
 *      从市场检索候选（单源失败隔离，落盘缓存兜底）；
 *   2. `localSearch` 对市场候选做字段加权排序（中文 bigram / 同义联想 / 拼写容错）；
 *   3. 可选模型 `askModel` 在候选清单内做语义再排序 + 推荐理由，失败时回退排序结果；
 *   4. 每条命中携带 `marketEntry`，前端可直接「连接 / 配置 / 详情 / 安装」。
 *
 * 安全约束：模型只返回候选清单下标，越界 / 清单外条目会被丢弃；15s 超时 +
 * 2 分钟进程内缓存，避免一次慢模型调用或市场抖动拖住页面。
 */
import { createHash } from 'node:crypto'
import { chat } from '../llm/executor.js'
import type { McpService } from '../services/mcp.js'
import type { LlmService } from '../services/llm.js'
import type { SkillService } from '../services/skills.js'
import {
  peekMcpMarket,
  peekSkillMarket,
  searchMcpMarket,
  searchSkillMarket,
  type MarketMcpEntry,
  type MarketSkillEntry,
} from '../services/marketCatalog.js'
import {
  analyzeQuery,
  buildAiSystemPrompt,
  buildSearchCatalog,
  localSearch,
  mergeAiResults,
  parseAiSearchReply,
  summarizeLocal,
  type LocalSearchHit,
  type McpSkillsSearchItem,
  type McpSkillsSearchLocale,
  type McpSkillsSearchScope,
} from '../services/mcpSkillsSearch.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'

export interface McpSkillsSearchDeps {
  mcp?: McpService
  skills?: SkillService
  llm: LlmService
  /** 测试可注入离线市场实现；生产默认用真实市场目录。 */
  market?: {
    searchMcpMarket?: typeof searchMcpMarket
    searchSkillMarket?: typeof searchSkillMarket
    peekMcpMarket?: typeof peekMcpMarket
    peekSkillMarket?: typeof peekSkillMarket
  }
}

const AI_TIMEOUT_MS = 15_000
const MARKET_TIMEOUT_MS = 9_000
const CACHE_TTL_MS = 2 * 60 * 1000
const CACHE_MAX = 80
const CATALOG_MAX = 80

interface CacheEntry {
  at: number
  value: Record<string, unknown>
}

const cache = new Map<string, CacheEntry>()

function readLocale(payload: unknown): McpSkillsSearchLocale {
  return (payload as { locale?: unknown } | null)?.locale === 'en' ? 'en' : 'zh'
}

function readScope(payload: unknown): McpSkillsSearchScope {
  const raw = (payload as { scope?: unknown } | null)?.scope
  if (raw === 'mcp' || raw === 'skill' || raw === 'skills') return raw === 'skills' ? 'skill' : raw
  return 'all'
}

function readSource(payload: unknown): string {
  const raw = (payload as { source?: unknown } | null)?.source
  return raw === 'modelscope' || raw === 'huggingface' || raw === 'builtin' ? raw : 'all'
}

function readLimit(payload: unknown): number {
  const raw = (payload as { limit?: unknown } | null)?.limit
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 20
  return Math.max(1, Math.min(40, value))
}

function cleanDescription(value: string): string {
  return value.replace(/^---[\s\S]*?---\s*/u, '').replace(/\s+/g, ' ').trim().slice(0, 400)
}

/** 列表页的 readme 可能很长，AI 结果卡片只需要元信息，详情走 `mcpMarket.detail`。 */
function compactMcpEntry(entry: MarketMcpEntry): MarketMcpEntry {
  return { ...entry, readme: '' }
}

function mcpToSearchItem(entry: MarketMcpEntry): McpSkillsSearchItem {
  const tools = entry.tools.slice(0, 50)
  return {
    kind: 'mcp',
    id: entry.id,
    name: entry.displayName || entry.name,
    description: cleanDescription(entry.description || entry.readme),
    note: entry.category,
    category: entry.category,
    tags: [
      `source:${entry.source}`,
      `transport:${entry.transport}`,
      ...entry.tags.slice(0, 8),
    ],
    tools: tools.map((tool) => tool.name),
    toolText: tools.map((tool) => `${tool.name} ${tool.description ?? ''}`).join('\n').slice(0, 3000),
    target: entry.transport === 'stdio'
      ? [entry.command, ...entry.args].filter((part) => part.length > 0).join(' ')
      : entry.url.split(/[?#]/u)[0],
    enabled: true,
    status: entry.connectable ? 'ready' : 'unavailable',
    toolCount: entry.tools.length,
    marketSource: entry.source,
    detailUrl: entry.detailUrl,
    connectable: entry.connectable,
    stars: entry.stars,
    marketEntry: compactMcpEntry(entry),
  }
}

function skillToSearchItem(entry: MarketSkillEntry): McpSkillsSearchItem {
  return {
    kind: 'skill',
    id: entry.id,
    name: entry.name,
    description: cleanDescription(entry.description),
    note: entry.owner,
    category: entry.category || 'SKILL.md',
    tags: [`source:${entry.source}`, ...entry.tags.slice(0, 8)],
    tools: [],
    toolText: '',
    target: entry.detailUrl || entry.name,
    enabled: true,
    status: entry.installable ? 'ready' : 'unavailable',
    toolCount: 0,
    marketSource: entry.source,
    detailUrl: entry.detailUrl,
    installable: entry.installable,
    marketEntry: entry,
  }
}

/** 把自然语言查询提炼成市场检索关键词（中文保留原句，英文取核心词）。 */
function marketKeywords(query: string, locale: McpSkillsSearchLocale): string {
  const analysis = analyzeQuery(query, locale)
  const latin = analysis.tokens.filter((token) => /^[a-z0-9][a-z0-9_+.#@/-]*$/u.test(token))
  if (latin.length > 0) return latin.slice(0, 5).join(' ')
  const expandedLatin = analysis.expanded.filter((token) => /^[a-z0-9][a-z0-9_+.#@/-]*$/u.test(token))
  return expandedLatin.length > 0 ? expandedLatin.slice(0, 4).join(' ') : query
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function collectMarket(
  deps: NonNullable<McpSkillsSearchDeps['market']>,
  input: { query: string; scope: McpSkillsSearchScope; source: string; locale: McpSkillsSearchLocale; limit: number },
): Promise<{ items: McpSkillsSearchItem[]; errors: string[] }> {
  const searchMcp = deps.searchMcpMarket ?? searchMcpMarket
  const searchSkill = deps.searchSkillMarket ?? searchSkillMarket
  const peekMcp = deps.peekMcpMarket ?? peekMcpMarket
  const peekSkill = deps.peekSkillMarket ?? peekSkillMarket
  const pageSize = Math.min(20, Math.max(10, input.limit))
  const mcpSource = input.source === 'builtin' ? 'all' : input.source
  const skillSource = input.source
  const wantMcp = input.scope !== 'skill'
  const wantSkill = input.scope !== 'mcp'

  const run = async (query: string): Promise<{ items: McpSkillsSearchItem[]; errors: string[] }> => {
    if (query.length === 0) {
      // 空查询只读缓存：展示热门市场条目，不为了 AI 搜索额外发起网络请求。
      const mcpPage = wantMcp ? peekMcp({ source: mcpSource, query: '', page: 1, pageSize }) : undefined
      const skillPage = wantSkill ? peekSkill({ source: skillSource, query: '', page: 1, pageSize }) : undefined
      return {
        items: [
          ...(mcpPage?.items ?? []).map(mcpToSearchItem),
          ...(skillPage?.items ?? []).map(skillToSearchItem),
        ],
        errors: [],
      }
    }
    const settled = await Promise.all([
      wantMcp
        ? withTimeout(searchMcp({ source: mcpSource, query, page: 1, pageSize }), MARKET_TIMEOUT_MS)
        : Promise.resolve(null),
      wantSkill
        ? withTimeout(searchSkill({ source: skillSource, query, page: 1, pageSize }), MARKET_TIMEOUT_MS)
        : Promise.resolve(null),
    ])
    const errors: string[] = []
    const items: McpSkillsSearchItem[] = []
    for (const page of settled) {
      // null = 该范围未请求；undefined = 请求了但超时，两者不能混为一谈。
      if (page === null) continue
      if (page === undefined) {
        errors.push('市场响应超时')
        continue
      }
      if (page.error !== undefined && page.error.length > 0) errors.push(page.error)
      if (page.kind === 'mcp') items.push(...(page.items as MarketMcpEntry[]).map(mcpToSearchItem))
      else items.push(...(page.items as MarketSkillEntry[]).map(skillToSearchItem))
    }
    // 直接拿市场页缓存兜底：网络失败时仍可展示上一次成功拉取的条目。
    if (items.length === 0) {
      const cachedMcp = wantMcp ? peekMcp({ source: mcpSource, query, page: 1, pageSize }) : undefined
      const cachedSkill = wantSkill ? peekSkill({ source: skillSource, query, page: 1, pageSize }) : undefined
      items.push(
        ...(cachedMcp?.items ?? []).map(mcpToSearchItem),
        ...(cachedSkill?.items ?? []).map(skillToSearchItem),
      )
    }
    return { items, errors }
  }

  const first = await run(input.query)
  if (first.items.length > 0) return first
  // 中文长句在英文源（Hugging Face）命中率低：提炼核心词再试一次。
  const keywords = marketKeywords(input.query, input.locale)
  if (keywords.length === 0 || keywords === input.query) return first
  const second = await run(keywords)
  return second.items.length > 0 ? second : first
}

/** 剥掉内部字段（`nameExact` 不暴露给前端）。 */
function toPublicHit(hit: LocalSearchHit): Record<string, unknown> {
  const { nameExact, ...rest } = hit
  void nameExact
  return rest
}

function cacheGet(key: string): Record<string, unknown> | undefined {
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(key)
    return undefined
  }
  cache.delete(key)
  cache.set(key, entry)
  return { ...entry.value, cached: true }
}

function cacheSet(key: string, value: Record<string, unknown>): void {
  cache.set(key, { at: Date.now(), value })
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** 等模型回复；调用方 abort 或超时都会中断。 */
async function askModel(
  llm: LlmService,
  query: string,
  catalog: string,
  locale: McpSkillsSearchLocale,
  signal: AbortSignal | undefined,
): Promise<{ summary: string; intent: string; related: string[]; hits: ReturnType<typeof parseAiSearchReply>; model: string }> {
  const selection = llm.defaultSelection()
  if (selection === undefined) throw new Error('ai-unavailable')
  const route = llm.resolveRoute(selection.provider)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)
  const forwardAbort = (): void => controller.abort()
  signal?.addEventListener('abort', forwardAbort)
  try {
    const userPrompt = locale === 'zh'
      ? `市场候选清单：\n${catalog}\n\n用户需求：${query}`
      : `Market catalog:\n${catalog}\n\nUser request: ${query}`
    const reply = await chat({
      provider: selection.provider,
      model: selection.model,
      messages: [
        { role: 'system', content: buildAiSystemPrompt(locale) },
        { role: 'user', content: userPrompt },
      ],
      route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
      jsonMode: true,
      signal: controller.signal,
    })
    const parsed = parseAiSearchReply(reply.text)
    return {
      summary: parsed?.summary ?? '',
      intent: parsed?.intent ?? '',
      related: parsed?.related ?? [],
      hits: parsed,
      model: `${selection.provider}/${selection.model}`,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

export function registerMcpSkillsSearchMethods(deps: unknown): string[] {
  const { llm, market } = deps as McpSkillsSearchDeps
  const marketPort = market ?? {}

  const search: MethodHandler = async (payload, signal) => {
    const startedAt = Date.now()
    const rawQuery = typeof (payload as { query?: unknown } | null)?.query === 'string'
      ? String((payload as { query: string }).query)
      : ''
    const query = rawQuery.trim().slice(0, 200)
    const locale = readLocale(payload)
    const scope = readScope(payload)
    const source = readSource(payload)
    const limit = readLimit(payload)
    const useAI = (payload as { useAI?: unknown } | null)?.useAI !== false

    // 缓存键基于市场查询条件（与本机是否连接过任何 MCP 无关）。
    const selection = useAI ? llm.defaultSelection() : undefined
    const aiKey = useAI ? (selection === undefined ? 'none' : `${selection.provider}/${selection.model}`) : 'off'
    const cacheKey = createHash('sha1')
      .update(`${locale}|${scope}|${source}|${useAI ? 'ai' : 'local'}|${limit}|${aiKey}|${query.toLowerCase()}`)
      .digest('hex')
    const cached = cacheGet(cacheKey)
    if (cached !== undefined) return cached

    const collected = await collectMarket(marketPort, { query, scope, source, locale, limit })
    const items = collected.items
    // 按市场条目 id 去重（同一来源可能同时出现在全文与标签列表中）。
    const seen = new Set<string>()
    const uniqueItems = items.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })

    let notice: string | undefined
    let cacheable = true
    if (collected.errors.length > 0 && uniqueItems.length === 0) {
      notice = 'market-error'
      cacheable = false
    } else if (collected.errors.length > 0) {
      notice = 'market-partial'
    }

    const local = localSearch(uniqueItems, query.length > 0 ? query : '', { locale, limit })
    const catalogItems = local.catalog.slice(0, CATALOG_MAX)

    let mode: 'ai' | 'local' = 'local'
    let summary = summarizeLocal(local, locale, scope)
    let intent = local.concepts.join(' / ')
    let related: string[] = []
    let model: string | undefined
    let results = local.hits
    let counts = local.counts

    if (useAI && catalogItems.length > 0) {
      try {
        const reply = await askModel(llm, query, buildSearchCatalog(catalogItems, locale), locale, signal)
        if (reply.hits === null) {
          notice = 'ai-error'
          cacheable = false
        } else {
          const merged = mergeAiResults(local, reply.hits, { locale, limit, catalog: catalogItems })
          results = merged.results
          counts = merged.counts
          mode = 'ai'
          if (reply.summary.length > 0) summary = reply.summary
          if (reply.intent.length > 0) intent = reply.intent
          related = reply.related
          model = reply.model
          if (notice === undefined || notice === 'market-partial') notice = undefined
        }
      } catch (error) {
        const aiNotice = error instanceof Error && error.message === 'ai-unavailable' ? 'ai-unavailable' : 'ai-error'
        // 没配模型是稳定状态；超时 / 网络错误不缓存，方便重试。
        if (aiNotice === 'ai-unavailable' && notice === undefined) notice = aiNotice
        if (aiNotice === 'ai-error') {
          notice = aiNotice
          cacheable = false
        }
        if (signal?.aborted === true) cacheable = false
      }
    }

    const result: Record<string, unknown> = {
      query,
      scope,
      source,
      mode,
      counts,
      total: results.length,
      tookMs: Date.now() - startedAt,
      summary,
      intent,
      related,
      concepts: local.concepts,
      results: results.map(toPublicHit),
      ...(model === undefined ? {} : { model }),
      ...(notice === undefined ? {} : { notice }),
    }
    if (cacheable) cacheSet(cacheKey, result)
    return result
  }

  registerMethods({ 'mcpSkills.search': search })
  return ['mcpSkills.search']
}
