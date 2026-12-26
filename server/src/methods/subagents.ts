/**
 * subagent 域 RPC 方法装配。
 *
 * 形状对齐客户端的 UNARY_VALUE_SCHEMAS（client bundle）：
 *   subagent.list     → { entries, parentAvailable }
 *   subagent.history  → { events, hasMore }
 *   subagent.prompt   → { messageId }
 *   subagent.interrupt→ { accepted: true }
 * 错误码只用 rpcErrorSchema 里已有的 subagent-* 分支，不发明新 code。
 *
 * 接线方式（由调用方在 methods.ts 里调用，本文件不自行注册到全局）：
 *   registerSubagentMethods({ sessions })
 */
import type { SessionService } from '../services/sessions.js'
import { SubagentService, type SubagentMode } from '../services/subagents.js'
import { registerMethods } from '../rpc/router.js'
import { RpcFailure } from '../rpc/protocol.js'
import {
  createSubagentTemplate,
  getSubagentTemplate,
  listSubagentTemplates,
  removeSubagentTemplate,
  updateSubagentTemplate,
} from '../services/subagentTemplates.js'

export interface SubagentMethodDeps {
  sessions: SessionService
  /** 共享的 SubagentService（index.ts 构造，task 工具也用同一份）。 */
  service?: SubagentService
  /** P4-5：domainDeps 注入的键名（与 index.ts 的 subagents 对齐）。 */
  subagents?: SubagentService
}

function requireMode(value: unknown, allowed: SubagentMode[]): SubagentMode {
  if (typeof value !== 'string' || !allowed.includes(value as SubagentMode)) {
    throw new RpcFailure('bad-request', `mode must be one of ${allowed.map((mode) => `"${mode}"`).join(' / ')}`, {
      issues: [`mode must be one of ${allowed.join(', ')}`],
    })
  }
  return value as SubagentMode
}

export function registerSubagentMethods(deps: SubagentMethodDeps): SubagentService {
  // P4-5：优先复用 index.ts 构造的单例；之前只读 deps.service，domainDeps 里
  // 的 subagents 键被忽略，RPC 与 task 工具各持一份实例，控制面看不到子会话。
  const service = deps.service ?? deps.subagents ?? new SubagentService(deps.sessions)

  registerMethods({
    'subagent.list': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? '')
      return service.list(parentSessionId)
    },

    'subagent.history': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? '')
      const childSessionId = String(payload?.childSessionId ?? '')
      const mode = requireMode(payload?.mode, ['one-shot', 'continuable'])
      return service.history(parentSessionId, childSessionId, mode, {
        ...(typeof payload?.beforeSeq === 'number' ? { beforeSeq: payload.beforeSeq } : {}),
        ...(typeof payload?.maxMessages === 'number' ? { maxMessages: payload.maxMessages } : {}),
      })
    },

    'subagent.prompt': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? '')
      const childSessionId = String(payload?.childSessionId ?? '')
      const mode = requireMode(payload?.mode, ['continuable'])
      return service.prompt(
        parentSessionId,
        childSessionId,
        mode,
        Array.isArray(payload?.content) ? payload.content : [],
        typeof payload?.clientTimeZone === 'string' ? payload.clientTimeZone : undefined,
      )
    },

    'subagent.interrupt': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? '')
      const childSessionId = String(payload?.childSessionId ?? '')
      requireMode(payload?.mode, ['continuable'])
      return service.interrupt(parentSessionId, childSessionId)
    },

    'subagent.trace': async (payload) => {
      const childSessionId = String(payload?.childSessionId ?? '')
      return service.trace(childSessionId)
    },
    'subagent.promote': async (payload) => {
      const childSessionId = String(payload?.childSessionId ?? '')
      return service.promote(childSessionId)
    },
    // P4-5：控制面（list / send / report / usage）。
    'subagent.descendants': async (payload) => {
      return service.listDescendants(String(payload?.parentSessionId ?? ''))
    },
    'subagent.send': async (payload) => {
      return service.send(
        String(payload?.parentSessionId ?? ''),
        String(payload?.childSessionId ?? ''),
        Array.isArray(payload?.content) ? payload.content : [],
      )
    },
    'subagent.report': async (payload) => {
      return service.report(String(payload?.childSessionId ?? ''), String(payload?.text ?? ''))
    },
    'subagent.usage': async (payload) => {
      return service.usageBySubagent(String(payload?.parentSessionId ?? ''))
    },
    // 委派卡实时详情读面与成组停止（走共享 SubagentService 单例，自定义 RPC 不走严格 list schema）。
    'subagent.details': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? payload?.sessionId ?? '')
      return service.details(parentSessionId)
    },
    'subagent.interruptMany': async (payload) => {
      const parentSessionId = String(payload?.parentSessionId ?? payload?.sessionId ?? '')
      const rawIds: unknown = (payload as Record<string, unknown> | null)?.childSessionIds
      const ids = Array.isArray(rawIds)
        ? rawIds.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
        : []
      let count = 0
      for (const childSessionId of ids) {
        try {
          service.interrupt(parentSessionId, childSessionId)
          count += 1
        } catch {
          /* 子会话已结束或已被清理：幂等跳过 */
        }
      }
      return { accepted: true, count }
    },

    // ---------------------------------------------------------- 子智能体模板
    'subagentTemplate.list': async () => ({ templates: listSubagentTemplates() }),
    'subagentTemplate.create': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const template = createSubagentTemplate({
        name: String(record.name ?? ''),
        ...(typeof record.description === 'string' ? { description: record.description } : {}),
        prompt: String(record.prompt ?? ''),
        ...(Array.isArray(record.tools) ? { tools: record.tools.filter((tool): tool is string => typeof tool === 'string') } : {}),
      })
      return { template }
    },
    'subagentTemplate.get': async (payload) => {
      const name = String((payload as { name?: unknown } | null)?.name ?? '')
      return { template: getSubagentTemplate(name) ?? null }
    },
    'subagentTemplate.update': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const id = String(record.id ?? '').trim()
      if (id.length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      const template = updateSubagentTemplate(id, {
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
        ...(typeof record.description === 'string' ? { description: record.description } : {}),
        ...(typeof record.prompt === 'string' ? { prompt: record.prompt } : {}),
        ...(Array.isArray(record.tools) ? { tools: record.tools.filter((tool): tool is string => typeof tool === 'string') } : {}),
        ...(Array.isArray(record.writeScope) ? { writeScope: record.writeScope.filter((item): item is string => typeof item === 'string') } : {}),
        ...(record.sandbox === 'none' || record.sandbox === 'workspace' || record.sandbox === 'full'
          ? { sandbox: record.sandbox }
          : {}),
      })
      return { template: template ?? null }
    },
    'subagentTemplate.remove': async (payload) => {
      const id = (payload as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      return { removed: removeSubagentTemplate(id.trim()) }
    },
  })

  return service
}
