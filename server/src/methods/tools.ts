/**
 * tool / toolPermission 域的方法装配：`registerToolMethods(deps)`。
 *
 * 为什么单独一个文件：与 `methods/memory.ts` / `methods/agentExtras.ts` 同构，
 * 由 `methods.ts` 的 `DOMAIN_METHOD_MODULES` 自动发现调用（deps 传 `{ tools }`），
 * 不污染主会话维护的 `methods.ts`。
 *
 * 依赖 `ToolRegistry` 实例（`index.ts` 构造后传进来）与模块级的
 * `services/toolPermissions.ts`（执行闸门的同一份状态，读面 / 写面共用）。
 *
 * 形状约定：
 *   - tool.list      → { tools: ToolView[] }（含 enabled，停用工具也列出）
 *   - tool.get       → { tool: ToolView }
 *   - tool.setEnabled→ { tool: ToolView }
 *   - toolPermission.list   → { permissions: ToolPermissionView[] }
 *   - toolPermission.get    → { permission: ToolPermissionView }
 *   - toolPermission.set    → { permission: ToolPermissionView }
 *   - toolPermission.reset  → { permission: ToolPermissionView }
 *   - toolPermission.describe → { categories, modes, approvals, defaultMode, known }
 *   其中 ToolView = { name, description, inputSchema, category, approval,
 *   reason, enabled }；ToolPermissionView 见 services/toolPermissions.ts。
 *
 * 持久化：启用/停用与审批档位覆盖落 `<dataDir>/tool-permissions.json`。
 * 文件 IO 放在本模块（而不是 toolPermissions.ts），是为了让
 * `tools/registry.ts` 的依赖图保持纯净 —— `verify-tools.mjs` 会把
 * registry + toolPermissions 用 esbuild 打进 data: URL 模块，那里
 * `store/paths.ts` 的 `import.meta.url` 不是 file: URL，会直接抛错。
 *
 * 错误码：一律 `bad-request` + `{ issues }`（与 goals / memory / agentExtras 同惯例）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataFile } from '../store/paths.js'
import { unifiedDiff } from '../utils/diff.js'
import type { ToolRegistry } from '../tools/registry.js'
import {
  describeToolPermissions,
  applyPermissionTemplate,
  listPermissionTemplates,
  listToolPermissions,
  listPermissionRules,
  removePermissionRule,
  resetToolPermission,
  restorePermissionRules,
  restoreToolPermissionState,
  serializePermissionRules,
  serializeToolPermissionState,
  setPermissionRule,
  setToolEnabled,
  setToolPermission,
  suggestPermissionRule,
  toolPermissionView,
  type PermissionRuleEffect,
  type PermissionRuleField,
  type ToolPermissionMode,
} from '../services/toolPermissions.js'
import { RpcFailure } from '../rpc/protocol.js'
import { auditLog } from '../services/audit.js'
import { listToolStats, listToolTokenUsage, resetToolStats, toolHealth } from '../services/toolStats.js'
import {
  circuitSnapshot,
  getRetryConfig,
  listRetryConfigs,
  resetCircuit,
  resetRetryConfig,
  setRetryConfig,
} from '../services/toolRetry.js'
import {
  getNetworkAllowlist,
  restoreNetworkPolicy,
  serializeNetworkPolicy,
  setNetworkAllowlist,
} from '../services/networkPolicy.js'
import { cacheClear, cacheStats } from '../services/toolCache.js'
import {
  listRemoteAgents,
  restoreRemoteAgents,
  serializeRemoteAgents,
  setRemoteAgents,
} from '../services/remoteAgents.js'
import {
  createMacro,
  listMacros,
  removeMacro,
  runMacro,
} from '../services/toolMacros.js'
import {
  createCustomTool,
  customToolDefinitions,
  listCustomTools,
  removeCustomTool,
} from '../services/customTools.js'
import { runWithAccessModeSession, type PermissionCategory } from '../services/toolPermissions.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface ToolMethodDeps {
  tools: ToolRegistry
}

const STATE_FILE = 'tool-permissions.json'
const RULES_FILE = 'tool-rules.json'
const NETWORK_FILE = 'network-allowlist.json'
const REMOTE_AGENTS_FILE = 'remote-agents.json'

function nameOf(payload: unknown): string {
  const value = (payload as { name?: unknown } | null)?.name
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', 'name is required', { issues: ['name is required'] })
  }
  return value.trim()
}

/** 工具必须已在注册表里（未注册的工具无从启用 / 读取）。 */
function requireTool(tools: ToolRegistry, name: string): void {
  if (!tools.has(name)) {
    throw new RpcFailure('bad-request', `unknown tool "${name}"`, { issues: [`unknown tool "${name}"`] })
  }
}

function restore(): void {
  try {
    restoreToolPermissionState(fs.readFileSync(dataFile(STATE_FILE), 'utf8'))
  } catch {
    /* 无持久化文件 / 不可读：按内置默认 */
  }
  try {
    restorePermissionRules(fs.readFileSync(dataFile(RULES_FILE), 'utf8'))
  } catch {
    /* 无规则文件 / 不可读：空规则 */
  }
  try {
    restoreNetworkPolicy(fs.readFileSync(dataFile(NETWORK_FILE), 'utf8'))
  } catch {
    /* 无网络 allowlist 文件：不限制 */
  }
  try {
    restoreRemoteAgents(fs.readFileSync(dataFile(REMOTE_AGENTS_FILE), 'utf8'))
  } catch {
    /* 无远程 agent 配置：空列表 */
  }
}

/** 原子写：先写临时文件再 rename，避免半截 JSON 被下次启动读坏。 */
function persist(): void {
  safeAtomicWriteFileSync(dataFile(STATE_FILE), serializeToolPermissionState(), 'tool-permissions')
}

function persistRules(): void {
  safeAtomicWriteFileSync(dataFile(RULES_FILE), serializePermissionRules(), 'tool-rules')
}

function persistNetworkPolicy(): void {
  safeAtomicWriteFileSync(dataFile(NETWORK_FILE), serializeNetworkPolicy(), 'network-allowlist')
}

function persistRemoteAgents(): void {
  safeAtomicWriteFileSync(dataFile(REMOTE_AGENTS_FILE), serializeRemoteAgents(), 'remote-agents')
}

export function registerToolMethods(deps: ToolMethodDeps): string[] {
  const { tools } = deps
  restore()

  const table: Record<string, MethodHandler> = {
    // ---------------------------------------------------------- tool（读面 + 启停）
    'tool.list': async (payload) => {
      const group = (payload as { group?: unknown } | null)?.group
      const all = tools.listWithPermissions()
      return {
        tools:
          typeof group === 'string' && group.trim().length > 0
            ? all.filter((tool) => tool.group === group.trim())
            : all,
      }
    },
    'tool.groups': async () => ({ groups: tools.groups() }),

    'tool.get': async (payload) => {
      const name = nameOf(payload)
      requireTool(tools, name)
      const tool = tools.listWithPermissions().find((entry) => entry.name === name)
      if (tool === undefined) {
        throw new RpcFailure('bad-request', `unknown tool "${name}"`, { issues: [`unknown tool "${name}"`] })
      }
      return { tool }
    },

    'tool.setEnabled': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const name = nameOf(record)
      requireTool(tools, name)
      const enabled = record.enabled
      if (typeof enabled !== 'boolean') {
        throw new RpcFailure('bad-request', 'enabled must be a boolean', { issues: ['enabled must be a boolean'] })
      }
      setToolEnabled(name, enabled)
      persist()
      const tool = tools.listWithPermissions().find((entry) => entry.name === name)
      if (tool === undefined) {
        throw new RpcFailure('bad-request', `unknown tool "${name}"`, { issues: [`unknown tool "${name}"`] })
      }
      return { tool }
    },

    // ---------------------------------------------------------- toolPermission（读面 + 写面）
    'toolPermission.list': async () => ({ permissions: listToolPermissions() }),

    'toolPermission.get': async (payload) => {
      const name = nameOf(payload)
      requireTool(tools, name)
      return { permission: toolPermissionView(name) }
    },

    'toolPermission.set': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const name = nameOf(record)
      requireTool(tools, name)
      const mode = record.mode
      if (mode !== 'default' && mode !== 'allow' && mode !== 'ask' && mode !== 'deny') {
        throw new RpcFailure('bad-request', 'mode must be one of default | allow | ask | deny', {
          issues: ['mode must be one of default | allow | ask | deny'],
        })
      }
      const permission = setToolPermission(name, mode as ToolPermissionMode)
      persist()
      return { permission }
    },

    'toolPermission.reset': async (payload) => {
      const name = nameOf(payload)
      requireTool(tools, name)
      const permission = resetToolPermission(name)
      persist()
      return { permission }
    },

    'toolPermission.describe': async () => describeToolPermissions(),
    'toolPermission.templates': async () => ({ templates: listPermissionTemplates() }),
    'toolPermission.applyTemplate': async (payload) => {
      const template = (payload as { template?: unknown } | null)?.template
      if (
        template !== 'dev' &&
        template !== 'office' &&
        template !== 'readonly' &&
        template !== 'audit'
      ) {
        throw new RpcFailure('bad-request', 'template must be dev | office | readonly | audit', {
          issues: ['template must be dev | office | readonly | audit'],
        })
      }
      const result = applyPermissionTemplate(template)
      persist()
      auditLog.record({
        type: 'permission.template-applied',
        actor: 'user',
        target: template,
        outcome: 'ok',
        data: { applied: result.applied },
      })
      return result
    },

    // ---------------------------------------------------------- 工具统计
    'toolStats.list': async () => ({ stats: listToolStats() }),
    // X-6：按工具聚合的结果 token 排行（含 Top sessions）。
    'tool.tokenUsage': async (payload) => {
      const limit = Number((payload as { limit?: unknown } | null)?.limit ?? 10)
      const rows = listToolTokenUsage(Number.isFinite(limit) ? limit : 10)
      return { tools: rows, items: rows }
    },
    'toolStats.health': async () => toolHealth(),
    'toolStats.reset': async () => ({ reset: resetToolStats() }),
    'toolStats.circuits': async () => ({ circuits: circuitSnapshot() }),
    'toolStats.resetCircuit': async (payload) => {
      const name = (payload as { name?: unknown } | null)?.name
      return { reset: resetCircuit(typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined) }
    },

    // ---------------------------------------------------------- 工具重试配置
    'toolRetry.list': async () => ({ configs: listRetryConfigs() }),
    'toolRetry.get': async (payload) => {
      const name = nameOf(payload)
      return { name, config: getRetryConfig(name) }
    },
    'toolRetry.set': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const name = nameOf(record)
      const patch: Record<string, number> = {}
      for (const field of ['maxAttempts', 'backoffMs', 'circuitThreshold', 'circuitWindowMs', 'circuitOpenMs']) {
        const value = record[field]
        if (value !== undefined) {
          const parsed = Number(value)
          if (!Number.isFinite(parsed) || parsed < 0) {
            throw new RpcFailure('bad-request', `${field} must be a non-negative number`, {
              issues: [`${field} must be a non-negative number`],
            })
          }
          patch[field] = parsed
        }
      }
      return { name, config: setRetryConfig(name, patch) }
    },
    'toolRetry.reset': async (payload) => {
      const name = (payload as { name?: unknown } | null)?.name
      return { reset: resetRetryConfig(typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined) }
    },

    // ---------------------------------------------------------- 预检 / diff
    'tool.dryRun': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const name = nameOf(record)
      const args = (record.args ?? {}) as Record<string, unknown>
      return tools.dryRun(name, args)
    },
    'tool.diff': async (payload) => {      const record = (payload ?? {}) as Record<string, unknown>
      const name = nameOf(record)
      const args = (record.args ?? {}) as Record<string, unknown>
      const cwd = typeof record.cwd === 'string' && record.cwd.trim().length > 0 ? record.cwd : process.cwd()
      if (name !== 'write_file' && name !== 'edit_file') {
        return { supported: false, reason: `tool.diff 只支持 write_file / edit_file，收到 ${name}` }
      }
      const target = path.resolve(cwd, String(args.path ?? ''))
      let before = ''
      try {
        if (fs.existsSync(target)) before = fs.readFileSync(target, 'utf8')
      } catch {
        return { supported: false, reason: `无法读取目标文件：${target}` }
      }
      let after = before
      if (name === 'write_file') {
        const content = typeof args.content === 'string' ? args.content : ''
        after = args.append === true ? `${before}${content}` : content
      } else {
        const oldText = typeof args.old_string === 'string' ? args.old_string : ''
        const newText = typeof args.new_string === 'string' ? args.new_string : ''
        if (oldText.length === 0) {
          return { supported: false, reason: 'edit_file 需要 old_string' }
        }
        if (args.replace_all === true) {
          after = before.split(oldText).join(newText)
        } else {
          const index = before.indexOf(oldText)
          if (index < 0) return { supported: false, reason: 'old_string 未命中' }
          after = `${before.slice(0, index)}${newText}${before.slice(index + oldText.length)}`
        }
      }
      return { supported: true, path: target, ...unifiedDiff(before, after) }
    },

    // ---------------------------------------------------------- 网络 allowlist
    'networkPolicy.get': async () => ({ allowlist: getNetworkAllowlist() }),
    'networkPolicy.set': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      if (!Array.isArray(record.allowlist)) {
        throw new RpcFailure('bad-request', 'allowlist must be an array of domains', {
          issues: ['allowlist must be an array of domains'],
        })
      }
      const allowlist = setNetworkAllowlist(record.allowlist.map((item) => String(item)))
      persistNetworkPolicy()
      auditLog.record({
        type: 'network.allowlist-set',
        actor: 'user',
        target: 'network',
        outcome: 'ok',
        data: { allowlist },
      })
      return { allowlist }
    },

    // ---------------------------------------------------------- 远程 agent（P4-8）
    'remoteAgent.list': async () => ({ agents: listRemoteAgents() }),
    'remoteAgent.set': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      if (!Array.isArray(record.agents)) {
        throw new RpcFailure('bad-request', 'agents must be an array', { issues: ['agents must be an array'] })
      }
      const agents = setRemoteAgents(
        record.agents
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
          .map((item) => ({
            id: String(item.id ?? ''),
            name: String(item.name ?? item.id ?? ''),
            baseUrl: String(item.baseUrl ?? ''),
            ...(typeof item.tokenRef === 'string' ? { tokenRef: item.tokenRef } : {}),
            ...(typeof item.timeoutMs === 'number' ? { timeoutMs: item.timeoutMs } : {}),
          })),
      )
      persistRemoteAgents()
      auditLog.record({
        type: 'remote-agent.set',
        actor: 'user',
        target: 'remote-agents',
        outcome: 'ok',
        data: { count: agents.length },
      })
      return { agents }
    },

    // ---------------------------------------------------------- 读缓存
    'toolCache.stats': async () => cacheStats(),
    'toolCache.clear': async () => ({ cleared: cacheClear() }),

    // ---------------------------------------------------------- 工具宏
    'toolMacro.list': async () => ({ macros: listMacros() }),
    'toolMacro.create': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      if (!Array.isArray(record.steps)) {
        throw new RpcFailure('bad-request', 'steps must be an array', { issues: ['steps must be an array'] })
      }
      const macro = createMacro({
        name: String(record.name ?? ''),
        ...(typeof record.description === 'string' ? { description: record.description } : {}),
        steps: record.steps.map((step) => {
          const row = (step ?? {}) as Record<string, unknown>
          return {
            tool: String(row.tool ?? ''),
            args: (row.args ?? {}) as Record<string, unknown>,
          }
        }),
      })
      return { macro }
    },
    'toolMacro.remove': async (payload) => {
      const id = (payload as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      return { removed: removeMacro(id.trim()) }
    },
    'toolMacro.run': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const id = String(record.id ?? '')
      if (id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      return runMacro(id.trim(), {
        run: (name, args) => tools.run(name, args),
      }, { continueOnError: record.continueOnError === true })
    },

    // ---------------------------------------------------------- 自定义 HTTP 工具
    'customTool.list': async () => ({ tools: listCustomTools() }),
    'customTool.create': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const category = typeof record.category === 'string' ? record.category.trim() : undefined
      if (category !== undefined && !['read', 'write', 'exec', 'network', 'meta'].includes(category)) {
        throw new RpcFailure('bad-request', `invalid category "${category}"`, { issues: ['invalid category'] })
      }
      try {
        const tool = createCustomTool({
          name: String(record.name ?? ''),
          ...(typeof record.description === 'string' ? { description: record.description } : {}),
          ...(typeof record.method === 'string' ? { method: record.method } : {}),
          url: String(record.url ?? ''),
          ...(record.headers !== null && typeof record.headers === 'object'
            ? { headers: Object.fromEntries(Object.entries(record.headers as Record<string, unknown>).map(([key, value]) => [key, String(value)])) }
            : {}),
          ...(typeof record.bodyTemplate === 'string' ? { bodyTemplate: record.bodyTemplate } : {}),
          ...(record.inputSchema !== null && typeof record.inputSchema === 'object'
            ? { inputSchema: record.inputSchema as Record<string, unknown> }
            : {}),
          ...(category !== undefined ? { category: category as PermissionCategory } : {}),
        })
        // 确保 RPC 创建后立即可经 registry.run（含审批 / 只读闸门）调用。
        if (!tools.has(tool.name)) {
          const def = customToolDefinitions().find((item) => item.name === tool.name)
          if (def !== undefined) tools.register(def)
        }
        return { tool }
      } catch (error) {
        throw new RpcFailure('bad-request', error instanceof Error ? error.message : String(error), { issues: [String(error)] })
      }
    },
    'customTool.remove': async (payload) => {
      const id = (payload as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      const removedTool = listCustomTools().find((item) => item.id === id.trim())
      const removed = removeCustomTool(id.trim())
      if (removed && removedTool !== undefined) tools.unregister(removedTool.name)
      return { removed }
    },
    'customTool.run': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const id = String(record.id ?? '')
      if (id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      const custom = listCustomTools().find((item) => item.id === id.trim() || item.name === id.trim())
      if (custom === undefined) {
        throw new RpcFailure('bad-request', `custom tool not found: ${id}`, { issues: ['custom tool not found'] })
      }
      // T-10：不再直调 runCustomTool 绕过闸门；统一走 ToolRegistry.run 过
      // 参数校验、会话访问模式（read-only / plan-mode）、权限规则与人工审批。
      if (!tools.has(custom.name)) {
        const def = customToolDefinitions().find((item) => item.name === custom.name)
        if (def !== undefined) tools.register(def)
      }
      const args = (record.args ?? {}) as Record<string, unknown>
      const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim().length > 0
        ? record.sessionId.trim()
        : undefined
      if (sessionId !== undefined) {
        return runWithAccessModeSession(sessionId, () => tools.run(custom.name, args, { sessionId }))
      }
      return tools.run(custom.name, args)
    },

    // ---------------------------------------------------------- 参数级规则
    // 工具级审批太粗：`run_command` 一旦放行就能执行任意命令。规则按
    // 命令 / 路径 / URL / 查询词做 allow / ask / deny，deny 永远优先。
    'toolPermission.listRules': async () => ({ rules: listPermissionRules() }),

    // P0-4：从一次实际调用生成规则（审批 UI 的「记住这次选择」）。
    // 返回建议的规则体，不落库；用户确认后由 `toolPermission.setRule` 写入。
    'toolPermission.suggestRule': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const tool = typeof record.tool === 'string' ? record.tool.trim() : ''
      const effect = record.effect
      if (tool.length === 0) {
        throw new RpcFailure('bad-request', 'tool is required', { issues: ['tool is required'] })
      }
      if (effect !== 'allow' && effect !== 'ask' && effect !== 'deny') {
        throw new RpcFailure('bad-request', 'effect must be one of allow | ask | deny', {
          issues: ['effect must be one of allow | ask | deny'],
        })
      }
      const args = typeof record.args === 'object' && record.args !== null ? (record.args as Record<string, unknown>) : undefined
      return { suggestion: suggestPermissionRule(tool, args, effect) ?? null }
    },

    'toolPermission.setRule': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const tool = typeof record.tool === 'string' ? record.tool.trim() : ''
      const effect = record.effect
      const pattern = typeof record.pattern === 'string' ? record.pattern.trim() : ''
      if (tool.length === 0) {
        throw new RpcFailure('bad-request', 'tool is required', { issues: ['tool is required'] })
      }
      if (effect !== 'allow' && effect !== 'ask' && effect !== 'deny') {
        throw new RpcFailure('bad-request', 'effect must be one of allow | ask | deny', {
          issues: ['effect must be one of allow | ask | deny'],
        })
      }
      if (pattern.length === 0) {
        throw new RpcFailure('bad-request', 'pattern is required', { issues: ['pattern is required'] })
      }
      const fieldRaw = record.field
      const field =
        typeof fieldRaw === 'string' &&
        ['command', 'commandName', 'flag', 'path', 'pathPrefix', 'url', 'urlHost', 'query', 'any'].includes(fieldRaw)
          ? (fieldRaw as PermissionRuleField)
          : undefined
      const rule = setPermissionRule({
        tool,
        effect: effect as PermissionRuleEffect,
        pattern,
        ...(field === undefined ? {} : { field }),
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      })
      persistRules()
      auditLog.record({
        type: 'permission.rule-set',
        actor: 'user',
        target: `${rule.tool}:${rule.effect}`,
        outcome: 'ok',
        data: { id: rule.id, pattern: rule.pattern, field: rule.field },
      })
      return { rule }
    },

    'toolPermission.removeRule': async (payload) => {
      const id = (payload as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      const removed = removePermissionRule(id.trim())
      if (removed) persistRules()
      auditLog.record({
        type: 'permission.rule-remove',
        actor: 'user',
        target: id.trim(),
        outcome: removed ? 'ok' : 'not-found',
      })
      return { removed }
    },
  }

  registerMethods(table)
  return Object.keys(table)
}
