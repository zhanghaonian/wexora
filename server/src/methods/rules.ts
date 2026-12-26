/**
 * rules 域 RPC：规则与指令文件总览（链 + .wexora/rules + 生效预览）、保存与删除。
 *
 * 形状约定（不注册进 UNARY_VALUE_SCHEMAS，前端直接按此结构解析）：
 *   rules.overview    → ProjectRulesSnapshot
 *   rules.saveFile    → { saved: true, path: string, overview: ProjectRulesSnapshot }
 *   rules.deleteRule  → { deleted: boolean, path: string, overview: ProjectRulesSnapshot }
 * 错误只用既有 `bad-request` + `details.issues`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods, type MethodHandler } from '../rpc/router.js'
import {
  buildProjectRulesSnapshot,
  deleteModularRulePayload,
  saveRulePayload,
} from '../services/rules.js'

export interface RulesMethodDeps {
  sessions?: { cwdOf(id: string): string | undefined }
}

function cwdFromPayload(deps: RulesMethodDeps, payload: unknown): string {
  const record = (payload ?? {}) as Record<string, unknown>
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  if (sessionId.length > 0 && deps.sessions !== undefined) {
    const c = deps.sessions.cwdOf(sessionId)
    if (typeof c === 'string' && c.trim().length > 0) return path.resolve(c)
  }
  const explicit = typeof record.cwd === 'string' ? record.cwd.trim() : ''
  if (explicit.length > 0) {
    const resolved = path.resolve(explicit)
    let okDir = false
    try {
      okDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
    } catch {
      okDir = false
    }
    if (!okDir) {
      throw new RpcFailure('bad-request', `目录不存在或不是文件夹：${explicit}`, {
        issues: [`目录不存在或不是文件夹：${explicit}`],
      })
    }
    return resolved
  }
  throw new RpcFailure('bad-request', '缺少会话工作目录，请先打开一个对话会话或在上方输入目录加载', {
    issues: ['缺少会话工作目录（请打开一个对话会话，或在上方手动输入项目目录路径后加载）'],
  })
}

export function registerRulesMethods(deps: RulesMethodDeps): string[] {
  const table: Record<string, MethodHandler> = {
    'rules.overview': async (payload) => {
      const cwd = cwdFromPayload(deps, payload)
      const promptText = typeof (payload as { promptText?: unknown })?.promptText === 'string' ? String((payload as { promptText: string }).promptText) : ''
      return buildProjectRulesSnapshot(cwd, promptText)
    },

    'rules.saveFile': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const cwd = (() => {
        try {
          return cwdFromPayload(deps, payload)
        } catch (err) {
          if (record.kind === 'user') return ''
          throw err
        }
      })()
      const savedPath = saveRulePayload({ ...record, kind: record.kind, cwd: (cwd || undefined) as unknown as string })
      return {
        saved: true,
        path: savedPath,
        overview: cwd.length > 0 ? buildProjectRulesSnapshot(cwd) : null,
      }
    },

    'rules.deleteRule': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const cwd = cwdFromPayload(deps, payload)
      const result = deleteModularRulePayload(cwd, record.fileName)
      return { ...result, overview: buildProjectRulesSnapshot(cwd) }
    },
  }
  registerMethods(table)
  return Object.keys(table)
}
