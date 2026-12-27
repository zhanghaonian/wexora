/**
 * `mcpSkills.*` 域的方法装配：MCP 与技能页的智能搜索。
 *
 * 两个来源：
 *   - 本地：`McpService.list()` + `SkillService.listDirectorySkills()`；
 *   - 可选模型：`LlmService.defaultSelection()`（用户登记过的第一个可用 route）。
 *
 * 设计取舍：
 *   - 本地排序永远先跑，模型只负责「语义再排序 + 一句推荐结论」，失败时静默
 *     回退到本地（`notice: ai-unavailable / ai-error`），页面不会不可用；
 *   - 模型只返回候选清单下标，越界 / 清单外条目会被丢弃，不能注入新条目；
 *   - 15s 超时 + 10 分钟进程内缓存，避免一次慢模型调用拖住页面。
 */
import { createHash } from 'node:crypto'
import { chat } from '../llm/executor.js'
import type { McpService } from '../services/mcp.js'
import type { LlmService } from '../services/llm.js'
import type { SkillService } from '../services/skills.js'
import {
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
  mcp: McpService
  skills: SkillService
  llm: LlmService
}

const AI_TIMEOUT_MS = 15_000
const CACHE_TTL_MS = 10 * 60 * 1000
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

function readLimit(payload: unknown): number {
  const raw = (payload as { limit?: unknown } | null)?.limit
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 20
  return Math.max(1, Math.min(40, value))
}

/** MCP 服务器 → 可搜索条目。工具名 / 工具说明都参与匹配。 */
function toSearchItems(mcp: McpService, skills: SkillService, scope: McpSkillsSearchScope): McpSkillsSearchItem[] {
  const items: McpSkillsSearchItem[] = []
  if (scope !== 'skill') {
    for (const server of mcp.list()) {
      const tools = server.tools.map((tool) => tool.name)
      const toolText = server.tools
        .map((tool) => `${tool.name} ${tool.description ?? ''}`)
        .join('\n')
      const target = server.transport === 'stdio'
        ? [server.command, ...server.args].filter((part) => part.length > 0).join(' ')
        // URL 里的 query / hash 可能带 token；搜索只用来源路径，避免把凭据
        // 顺手送进模型提示词。
        : server.url.split(/[?#]/u)[0]
      items.push({
        kind: 'mcp',
        id: server.id,
        name: server.name,
        description: server.note,
        note: server.note,
        category: server.category,
        tags: [
          `transport:${server.transport}`,
          ...(server.builtin ? ['builtin'] : []),
        ],
        tools,
        toolText: toolText.slice(0, 3000),
        target,
        enabled: server.enabled,
        status: server.status,
        toolCount: server.tool_count,
      })
    }
  }
  if (scope !== 'mcp') {
    for (const entry of skills.listDirectorySkills()) {
      items.push({
        kind: 'skill',
        id: entry.path,
        name: entry.name,
        description: entry.description,
        note: '',
        category: entry.source === 'directory' ? 'SKILL.md' : '.md',
        tags: [],
        tools: [],
        toolText: '',
        // 路径只用于前端打开技能；发给模型的 target 用名称，避免暴露本机用户名 / 目录结构。
        target: entry.name,
        enabled: true,
        status: 'ready',
        toolCount: 0,
        source: entry.source,
        path: entry.path,
      })
    }
  }
  return items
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
  // 命中缓存时刷新插入顺序，避免频繁查询被过早淘汰。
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
      ? `候选清单：\n${catalog}\n\n用户需求：${query}`
      : `Catalog:\n${catalog}\n\nUser request: ${query}`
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
  const { mcp, skills, llm } = deps as McpSkillsSearchDeps

  const search: MethodHandler = async (payload, signal) => {
    const startedAt = Date.now()
    const rawQuery = typeof (payload as { query?: unknown } | null)?.query === 'string'
      ? String((payload as { query: string }).query)
      : ''
    const query = rawQuery.trim().slice(0, 200)
    const locale = readLocale(payload)
    const scope = readScope(payload)
    const limit = readLimit(payload)
    const useAI = (payload as { useAI?: unknown } | null)?.useAI !== false

    if (query.length === 0) {
      return {
        query,
        scope,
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

    // 索引签名：增删 / 启停 / 刷新工具都会改变签名，缓存自动失效，
    // 否则「刚添加的服务器搜不到」会持续整个 TTL。
    const items = toSearchItems(mcp, skills, scope)
    const signature = createHash('sha1')
      .update(items.map((item) => `${item.kind}:${item.id}:${item.enabled ? 1 : 0}:${item.status}:${item.toolCount}:${item.name}`).join('|'))
      .digest('hex')
      .slice(0, 16)
    // 模型配置变化也要让缓存失效：刚配置好模型时不能继续吐「本地联想」的旧结果。
    const selection = useAI ? llm.defaultSelection() : undefined
    const aiKey = useAI ? (selection === undefined ? 'none' : `${selection.provider}/${selection.model}`) : 'off'
    const cacheKey = `${locale}|${scope}|${useAI ? 'ai' : 'local'}|${limit}|${signature}|${aiKey}|${query.toLowerCase()}`
    const cached = cacheGet(cacheKey)
    if (cached !== undefined) return cached

    const local = localSearch(items, query, { locale, limit })
    const catalogItems = local.catalog.slice(0, CATALOG_MAX)

    let mode: 'ai' | 'local' = 'local'
    let summary = summarizeLocal(local, locale, scope)
    let intent = local.concepts.join(' / ')
    let related: string[] = []
    let model: string | undefined
    let notice: string | undefined
    let results = local.hits
    let counts = local.counts
    // AI 失败的结果不缓存：用户点「重试」应该真的重新请求模型。
    let cacheable = true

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
        }
      } catch (error) {
        notice = error instanceof Error && error.message === 'ai-unavailable' ? 'ai-unavailable' : 'ai-error'
        // 「没配模型」是稳定状态，可以缓存；超时 / 网络错误不缓存，方便重试。
        if (notice === 'ai-error' || signal?.aborted === true) cacheable = false
      }
    }

    const result: Record<string, unknown> = {
      query,
      scope,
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
