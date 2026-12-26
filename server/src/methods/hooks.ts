/**
 * hooks 域 RPC：生命周期钩子（PreToolUse / PostToolUse）快照、保存与单次测试运行。
 *
 * 形状约定（不注册进 UNARY_VALUE_SCHEMAS，前端按此结构解析）：
 *   hooks.get   → HooksSnapshot
 *   hooks.save  → { saved: true, file: string, hooks: HookRule[], snapshot: HooksSnapshot }
 *   hooks.test  → { exitCode, durationMs, timedOut, stdout, stderr, block, reason? }
 * 错误统一用 `bad-request` + `details.issues`（RpcFailure），由 dispatch 转成失败帧。
 */
import fs from 'node:fs'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'
import {
  getHooksSnapshot,
  isHooksGlobalEnabled,
  saveHooksPayload,
  testRunHook,
  type HooksSnapshot,
} from '../services/hooks.js'

export interface HooksMethodDeps {
  sessions?: { cwdOf(id: string): string | undefined }
  settings?: { value<T = unknown>(ns: string): T }
}

function unwrap(payload: unknown): Record<string, unknown> {
  const rec = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const args = rec.args
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    return { ...rec, ...(args as Record<string, unknown>) }
  }
  return rec
}

function badRequest(message: string): RpcFailure {
  return new RpcFailure('bad-request', message, { issues: [message] })
}

function globalEnabledFrom(deps: HooksMethodDeps): boolean {
  try {
    if (deps.settings !== undefined && typeof deps.settings.value === 'function') {
      const cfg = deps.settings.value<{ enabled?: boolean } | undefined>('wexora-hooks')
      if (cfg !== undefined && typeof cfg.enabled === 'boolean') return cfg.enabled
    }
  } catch {
    /* 命名空间未注册时回退到进程内 provider */
  }
  return isHooksGlobalEnabled()
}

function resolveCwd(deps: HooksMethodDeps, rec: Record<string, unknown>, required: boolean): string {
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : ''
  if (sessionId.length > 0 && deps.sessions !== undefined) {
    try {
      const c = deps.sessions.cwdOf(sessionId)
      if (typeof c === 'string' && c.trim().length > 0) return path.resolve(c)
    } catch {
      /* session 不存在时继续尝试显式 cwd */
    }
  }
  const explicit = typeof rec.cwd === 'string' ? rec.cwd.trim() : ''
  if (explicit.length > 0) {
    const resolved = path.resolve(explicit)
    let okDir = false
    try {
      okDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
    } catch {
      okDir = false
    }
    if (!okDir) throw badRequest(`目录不存在或不是文件夹：${explicit}`)
    return resolved
  }
  if (required) {
    throw badRequest('缺少项目目录：请先打开一个对话会话，或在上方手动输入项目目录后加载')
  }
  return ''
}

export function registerHooksMethods(deps: HooksMethodDeps): string[] {
  const table: Record<string, MethodHandler> = {
    'hooks.get': async (payload) => {
      const rec = unwrap(payload)
      const cwd = resolveCwd(deps, rec, false)
      const globalEnabled = globalEnabledFrom(deps)
      return getHooksSnapshot({ ...(cwd.length > 0 ? { cwd } : {}), globalEnabled }) satisfies HooksSnapshot
    },

    'hooks.save': async (payload) => {
      const rec = unwrap(payload)
      const scope = rec.scope === 'user' ? 'user' : rec.scope === 'project' ? 'project' : String(rec.scope ?? '')
      const cwd = resolveCwd(deps, rec, scope === 'project')
      try {
        const saved = saveHooksPayload({
          scope,
          ...(cwd.length > 0 ? { cwd } : {}),
          hooks: rec.hooks,
        })
        const globalEnabled = globalEnabledFrom(deps)
        return {
          ...saved,
          snapshot: getHooksSnapshot({ ...(cwd.length > 0 ? { cwd } : {}), globalEnabled }),
        }
      } catch (error) {
        if (error instanceof RpcFailure) throw error
        throw badRequest(error instanceof Error ? error.message : String(error))
      }
    },

    'hooks.test': async (payload) => {
      const rec = unwrap(payload)
      const cwd = resolveCwd(deps, rec, false)
      const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim().length > 0 ? rec.sessionId.trim() : undefined
      try {
        return await testRunHook({
          command: rec.command,
          ...(rec.timeoutMs === undefined ? {} : { timeoutMs: rec.timeoutMs }),
          ...(rec.event === undefined ? {} : { event: rec.event }),
          ...(rec.toolName === undefined ? {} : { toolName: rec.toolName }),
          ...(cwd.length > 0 ? { cwd } : {}),
          ...(sessionId === undefined ? {} : { sessionId }),
        })
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : String(error))
      }
    },
  }
  registerMethods(table)
  return Object.keys(table)
}
