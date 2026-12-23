/**
 * memory 域的 RPC 方法装配：`registerMemoryMethods(deps)`。
 *
 * 为什么单独一个文件：`server/src/methods.ts` 与 `index.ts` 由主会话的接线人
 * 维护，这里只导出一个「注册函数」，由 `methods.ts` 的 `DOMAIN_METHOD_MODULES`
 * 自动发现调用（deps 传 `{ memory }`）。
 *
 * 形状约定（文件头写清楚，避免后面有人发明新 code）：
 *   - 本文件的返回值**自带** `UNARY_VALUE_SCHEMAS` 同风格的形状：
 *       memory.list     → { items: MemoryEntry[], total: number }
 *       memory.get      → { item: MemoryEntry }
 *       memory.remember → { item: MemoryEntry }
 *       memory.update   → { item: MemoryEntry }
 *       memory.forget   → { forgotten: true }
 *       memory.search   → { items: MemoryEntry[], tokens: number }
 *       memory.prompt   → { prompt: string, tokens: number }
 *       memory.sessionState → { item: MemoryEntry }
 *       memory.resetStats  → { reset: number }
 *     `MemoryEntry` = { id, text, scope, scopeId, tags, source, untrusted,
 *     weight, createdAt, updatedAt, lastUsedAt, hitCount }（camelCase，与
 *     框架各域的 view 一致；服务层的 snake_case 只留在进程内）。
 *   - **不新增错误码**：服务层只抛 `rpcErrorSchema` 里的既有 code。
 *     `memory-not-found` 不在框架的判别集合里，所以它只作为**服务层抛给
 *     进程内调用方**的错误存在；`memory.get` 的 RPC handler 会把它翻译成
 *     `bad-request` + `details.issues`（与 goals / agentPreset 同惯例），
 *     线上永远不会出现集合外的 code。`memory.forget` 找不到 id 时返回
 *     `{ forgotten: false }` 而不是报错 —— 删一条不存在的记忆是幂等操作。
 *   - 新造方法不进框架的 `UNARY_VALUE_SCHEMAS`（那里是客户端校验的
 *     白名单），前端按上面的形状直接解析即可。
 */
import type { MemoryService, MemoryFact, MemoryScope } from '../services/memory.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'

// ------------------------------------------------------------------ 视图

/** RPC 层的一条记忆（camelCase）。 */
export interface MemoryEntry {
  id: string
  text: string
  scope: MemoryScope
  scopeId: string
  tags: string[]
  source: string
  untrusted: boolean
  weight: number
  createdAt: number
  updatedAt: number
  lastUsedAt: number
  hitCount: number
}

export function toMemoryEntry(fact: MemoryFact): MemoryEntry {
  return {
    id: fact.id,
    text: fact.text,
    scope: fact.scope,
    scopeId: fact.scopeId,
    tags: [...fact.tags],
    source: fact.source,
    untrusted: fact.untrusted,
    weight: fact.weight,
    createdAt: fact.created_at,
    updatedAt: fact.updated_at,
    lastUsedAt: fact.last_used_at,
    hitCount: fact.hit_count,
  }
}

// ------------------------------------------------------------------ 入参

/** `memory.list` / `memory.search` 的作用域入参。 */
export interface MemoryScopePayload {
  scope?: MemoryScope
  scopeId?: string
  limit?: number
}

function scopeOf(payload: unknown): MemoryScope {
  const value = (payload as { scope?: unknown } | null)?.scope
  if (value === 'global' || value === 'workspace' || value === 'session') return value
  if (value === undefined || value === null || String(value).length === 0) return 'global'
  throw new RpcFailure('bad-request', `unknown memory scope "${String(value)}"`, { issues: [`unknown memory scope "${String(value)}"`] })
}

function scopeIdOf(payload: unknown): string | undefined {
  const value = (payload as { scopeId?: unknown } | null)?.scopeId
  return value === undefined || value === null ? undefined : String(value)
}

function limitOf(payload: unknown, fallback: number): number {
  const value = (payload as { limit?: unknown } | null)?.limit
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new RpcFailure('bad-request', 'limit must be a positive number', { issues: ['limit must be a positive number'] })
  }
  return Math.floor(parsed)
}

function tagsOf(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new RpcFailure('bad-request', 'tags must be an array of strings', { issues: ['tags must be an array of strings'] })
  return value.map((item) => String(item))
}

function idOf(payload: unknown): string {
  const value = (payload as { id?: unknown } | null)?.id
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', 'memory id is required', { issues: ['memory id is required'] })
  }
  return value
}

/**
 * 取一条记忆；服务层的 `memory-not-found` 不在框架的 rpcErrorSchema 判别
 * 集合里，这里翻译成集合内的 `bad-request`（`details.issues`）。
 */
function getExisting(memory: MemoryService, id: string) {
  try {
    return memory.get(id)
  } catch {
    throw new RpcFailure('bad-request', `memory "${id}" not found`, { issues: [`memory "${id}" not found`] })
  }
}

function textOf(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown> | null)?.[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', `${field} must be a non-empty string`, { issues: [`${field} must be a non-empty string`] })
  }
  return value.trim()
}

function optionalString(payload: unknown, field: string): string | undefined {
  const value = (payload as Record<string, unknown> | null)?.[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new RpcFailure('bad-request', `${field} must be a string`, { issues: [`${field} must be a string`] })
  }
  return value
}

// ------------------------------------------------------------------ 注册

/** `memory.*` 的依赖（index.ts 只需把 `MemoryService` 实例传进来）。 */
export interface MemoryMethodDeps {
  memory: MemoryService
}

/**
 * 注册 `memory.*` 方法。返回注册的 methodName 清单（便于日志/测试断言）。
 *
 * 接线（**已由主会话完成**，这里只记录现状）：
 *   - `src/index.ts` 的 `OPTIONAL_SERVICE_MODULES.memory` 会动态装载
 *     `./services/memory.js` 的 `MemoryService` 并 `new`；
 *   - `src/methods.ts` 的 `DOMAIN_METHOD_MODULES` 里已有
 *     `{ key: 'memory', file: './methods/memory.js', requires: ['memory'] }`，
 *     由 `registerAllMethods` 自动调用本函数。
 * 因此**不需要**再手改 index.ts / methods.ts。
 */
export function registerMemoryMethods(deps: MemoryMethodDeps): string[] {
  const { memory } = deps

  // 每个 handler 都包成 async：框架的 handler 契约是 `Promise<unknown>`。
  const table: Record<string, MethodHandler> = {
    // ------------------------------------------------------------ 读
    'memory.list': async (payload) => {
      const record = (payload ?? {}) as MemoryScopePayload
      const result = memory.list(scopeOf(record), scopeIdOf(record), limitOf(record, 200))
      return { items: result.facts.map(toMemoryEntry), total: result.total }
    },

    'memory.get': async (payload) => ({ item: toMemoryEntry(getExisting(memory, idOf(payload))) }),

    /**
     * 检索（打分 + 预算裁剪，不注入）。`text` 缺省时按新鲜度 + 权重排序，
     * 相当于「最近的记忆」。
     */
    'memory.search': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const result = memory.retrieve({
        sessionId: optionalString(record, 'sessionId'),
        workspaceId: optionalString(record, 'workspaceId'),
        text: optionalString(record, 'text'),
        skillTags: tagsOf(record.skillTags),
        limit: record.limit === undefined ? undefined : limitOf(record, 12),
        budgetTokens: record.budgetTokens === undefined ? undefined : Number(record.budgetTokens),
        globalOnly: record.globalOnly === true,
      })
      return { items: result.facts.map(toMemoryEntry), score: result.score, tokens: result.tokens }
    },

    // ------------------------------------------------------------ 写
    'memory.remember': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const scope = scopeOf(record)
      const scopeId = scopeIdOf(record)
      if (scope === 'workspace' && (scopeId === undefined || scopeId.length === 0)) {
        throw new RpcFailure('bad-request', 'workspace scope requires scopeId', { issues: ['workspace scope requires scopeId'] })
      }
      const fact = memory.remember({
        text: textOf(record, 'text'),
        scope,
        scopeId,
        tags: tagsOf(record.tags),
        ...(optionalString(record, 'source') === undefined ? {} : { source: optionalString(record, 'source')! }),
        untrusted: record.untrusted === true,
        ...(record.weight === undefined ? {} : { weight: Number(record.weight) }),
      })
      return { item: toMemoryEntry(fact) }
    },

    'memory.update': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const fact = memory.update(idOf(record), {
        ...(record.text === undefined ? {} : { text: textOf(record, 'text') }),
        ...(record.tags === undefined ? {} : { tags: tagsOf(record.tags) }),
        ...(optionalString(record, 'source') === undefined ? {} : { source: optionalString(record, 'source')! }),
        ...(record.untrusted === undefined ? {} : { untrusted: record.untrusted === true }),
        ...(record.weight === undefined ? {} : { weight: Number(record.weight) }),
      })
      return { item: toMemoryEntry(fact) }
    },

    /**
     * 删一条记忆（会话态快照也走这里删）。
     * 找不到 id 不算失败：删一条不存在的记忆是幂等操作。
     */
    'memory.forget': async (payload) => {
      try {
        return memory.forget(idOf(payload))
      } catch {
        return { forgotten: false }
      }
    },

    /** 会话态快照（pinned；不持久化，24h 过期）。 */
    'memory.sessionState': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const sessionId = optionalString(record, 'sessionId')
      if (sessionId === undefined) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const fact = memory.rememberSessionState(sessionId, textOf(record, 'text'), {
        ...(optionalString(record, 'source') === undefined ? {} : { source: optionalString(record, 'source')! }),
        ...(record.tags === undefined ? {} : { tags: tagsOf(record.tags) }),
      })
      return { item: toMemoryEntry(fact) }
    },

    'memory.resetStats': async () => memory.resetStats(),

    // ------------------------------------------------------------ P2-3 记忆中心
    'memory.stats': async () => memory.stats(),
    'memory.merge': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const ids = Array.isArray(record.ids) ? record.ids.filter((item): item is string => typeof item === 'string') : []
      return { item: memory.merge(ids, String(record.text ?? '')) }
    },
    'memory.split': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const texts = Array.isArray(record.texts) ? record.texts.filter((item): item is string => typeof item === 'string') : []
      return { items: memory.split(String(record.id ?? ''), texts) }
    },
    'memory.promote': async (payload) => {
      const record = (payload ?? {}) as MemoryScopePayload & { id?: unknown }
      return { item: memory.promote(String(record.id ?? ''), scopeOf(record), scopeIdOf(record)) }
    },
    'memory.audit': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.audit(record.limit === undefined ? 50 : limitOf(record, 50))
    },

    // ------------------------------------------------------------ 维护 / 画像
    'memory.prune': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.prune(
        record.maxAgeDays === undefined ? 30 : Number(record.maxAgeDays),
        record.minImportance === undefined ? 0.3 : Number(record.minImportance),
      )
    },
    'memory.export': async (payload) => {
      const record = (payload ?? {}) as MemoryScopePayload
      return memory.exportFacts(scopeOf(record), scopeIdOf(record))
    },
    'memory.import': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      if (!Array.isArray(record.facts)) {
        throw new RpcFailure('bad-request', 'facts must be an array', { issues: ['facts must be an array'] })
      }
      return memory.importFacts(record.facts)
    },
    'memory.profile': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.profile(record.limit === undefined ? 20 : limitOf(record, 20))
    },
    'memory.extract': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const messages = Array.isArray(record.messages)
        ? record.messages
            .filter((item): item is { role: string; content: string } => {
              return (
                item !== null &&
                typeof item === 'object' &&
                typeof (item as { role?: unknown }).role === 'string' &&
                typeof (item as { content?: unknown }).content === 'string'
              )
            })
            .map((item) => ({ role: item.role, content: item.content }))
        : []
      return memory.extractFromTranscript(messages)
    },
    // ------------------------------------------------------------ 知识库 / 仓库索引
    'memory.ingestDocument': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.ingestDocument(
        textOf(record, 'title'),
        textOf(record, 'text'),
        optionalString(record, 'workspaceId'),
      )
    },
    'memory.ingestFile': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.ingestFile(textOf(record, 'path'), optionalString(record, 'workspaceId'))
    },
    'memory.indexWorkspace': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      return memory.indexWorkspace(textOf(record, 'path'), {
        ...(record.maxFiles === undefined ? {} : { maxFiles: Number(record.maxFiles) }),
        ...(record.maxChunks === undefined ? {} : { maxChunks: Number(record.maxChunks) }),
      })
    },

    // ------------------------------------------------------------ 注入
    /**
     * 直接产出系统提示片段（调试用；会话装配走 `memoryPrompt` 回调，
     * 不经过 RPC，省一次往返）。
     */
    'memory.prompt': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const prompt = memory.buildPrompt({
        sessionId: optionalString(record, 'sessionId'),
        workspaceId: optionalString(record, 'workspaceId'),
        text: optionalString(record, 'text'),
        skillTags: tagsOf(record.skillTags),
        limit: record.limit === undefined ? undefined : limitOf(record, 12),
        budgetTokens: record.budgetTokens === undefined ? undefined : Number(record.budgetTokens),
        globalOnly: record.globalOnly === true,
      })
      return { prompt, tokens: Math.ceil(prompt.length / 3), injected: prompt.length > 0 }
    },
  }

  registerMethods(table)
  return Object.keys(table)
}
