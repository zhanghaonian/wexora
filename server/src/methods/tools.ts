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
import { dataFile } from '../store/paths.js'
import type { ToolRegistry } from '../tools/registry.js'
import {
  describeToolPermissions,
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
  toolPermissionView,
  type PermissionRuleEffect,
  type PermissionRuleField,
  type ToolPermissionMode,
} from '../services/toolPermissions.js'
import { RpcFailure } from '../rpc/protocol.js'
import { auditLog } from '../services/audit.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface ToolMethodDeps {
  tools: ToolRegistry
}

const STATE_FILE = 'tool-permissions.json'
const RULES_FILE = 'tool-rules.json'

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
}

/** 原子写：先写临时文件再 rename，避免半截 JSON 被下次启动读坏。 */
function persist(): void {
  safeAtomicWriteFileSync(dataFile(STATE_FILE), serializeToolPermissionState(), 'tool-permissions')
}

function persistRules(): void {
  safeAtomicWriteFileSync(dataFile(RULES_FILE), serializePermissionRules(), 'tool-rules')
}

export function registerToolMethods(deps: ToolMethodDeps): string[] {
  const { tools } = deps
  restore()

  const table: Record<string, MethodHandler> = {
    // ---------------------------------------------------------- tool（读面 + 启停）
    'tool.list': async () => ({ tools: tools.listWithPermissions() }),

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

    // ---------------------------------------------------------- 参数级规则
    // 工具级审批太粗：`run_command` 一旦放行就能执行任意命令。规则按
    // 命令 / 路径 / URL / 查询词做 allow / ask / deny，deny 永远优先。
    'toolPermission.listRules': async () => ({ rules: listPermissionRules() }),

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
        ['command', 'path', 'url', 'query', 'any'].includes(fieldRaw)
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
