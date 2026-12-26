/**
 * 回退、审阅与支线会话 RPC 路由（A1 / A2 / A3）。
 *
 *   - `session.rollbackPreview`    只读：预览回退会移除多少对话/工具事件、会恢复/删除哪些文件；
 *   - `session.rollbackScoped`     写：三选回退（conversation 仅对话 / files 仅文件 / both 一起回），带预览序号一致性校验；
 *   - `diff.revertEdit`            写：撤销单段 Diff（或撤销新建文件），仅当当前文件精确匹配时回写，冲突明确拒绝；
 *   - `session.turnChanges`        只读：某回合的文件变更清单（优先 Git 快照差集，含 shell 命令产生的改动；否则按工具调用事件兜底）；
 *   - `session.forkForSideChat`    写：为 Side Chat 创建继承上下文的支线会话（复用 `forkAt` 截断语义）。
 *
 * 所有改文件 / 改会话的路由都检查会话 `read-only` 权限档位与工作区路径边界。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { MethodHandler } from '../rpc/router.js'
import type { SessionService } from '../services/sessions.js'
import { sessionSnapshotPrefix } from '../services/sessions.js'
import { RpcFailure } from '../rpc/protocol.js'
import { getSessionAccessMode } from '../services/toolPermissions.js'
import { canDeleteCreatedFile, reverseEditContent } from '../services/editReview.js'
import {
  currentWorktreeTree,
  diffTrees,
  isGitRepo,
  listTurnSnapshots,
  readTreeFile,
} from '../services/git.js'

interface CheckpointReviewDeps {
  sessions: SessionService
}

const MAX_TEXT_BYTES = 512 * 1024
const MAX_FILES = 100
const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'apply_patch', 'write', 'edit'])

// connection.rpc.call 用 rpcErrorSchema 严格校验 code 与 details：统一走这两个工厂。
function badRequest(message: string): RpcFailure {
  return new RpcFailure('bad-request', message, { issues: [message] })
}

function conflictError(message: string): RpcFailure {
  return new RpcFailure('internal', message, {})
}

function sessionIdOf(payload: Record<string, any> | undefined): string {
  const id = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
  if (id.length === 0) throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
  return id
}

function assertWritableSession(sessions: SessionService, sessionId: string, allowRunning = false): void {
  if (getSessionAccessMode(sessionId) === 'read-only') {
    throw conflictError('当前会话为只读权限档位，不能执行写入或回退操作')
  }
  if (!allowRunning && sessions.list().items.some((item) => item.sessionId === sessionId && item.running)) {
    throw conflictError('会话正在执行中，请等本轮结束后再执行回退或撤销，避免与工具写入冲突')
  }
}

/** 把目标路径解析到会话 cwd 内部（拒绝越界路径与 `.git` 内部路径）。 */
function resolveInsideCwd(cwd: string, target: unknown): { root: string; absolute: string; relative: string } {
  const raw = typeof target === 'string' ? target.trim() : ''
  if (raw.length === 0) throw new RpcFailure('bad-request', 'path is required', { issues: ['path is required'] })
  const root = path.resolve(cwd.length > 0 ? cwd : process.cwd())
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw)
  if (absolute === root || !absolute.startsWith(`${root}${path.sep}`)) {
    throw conflictError(`只能操作当前会话工作区内的文件：${raw}`)
  }
  const relative = path.relative(root, absolute)
  if (relative === '.git' || relative.startsWith(`.git${path.sep}`)) {
    throw conflictError('不允许直接修改 .git 目录内部文件')
  }
  return { root, absolute, relative: relative.split(path.sep).join('/') }
}

function parseArgs(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function strArg(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = args[key]
    if (typeof v === 'string') return v
  }
  return undefined
}

function capText(text: string | null): { text: string | null; truncated: boolean } {
  if (text === null) return { text: null, truncated: false }
  if (Buffer.byteLength(text, 'utf8') <= MAX_TEXT_BYTES) return { text, truncated: false }
  return { text: null, truncated: true }
}

export function checkpointReviewMethods({ sessions }: CheckpointReviewDeps): Record<string, MethodHandler> {
  return {
    'session.rollbackPreview': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const seq = Number(payload?.seq)
      if (!Number.isFinite(seq)) throw badRequest('seq must be a number')
      const exclusive = payload?.exclusive !== false
      return sessions.previewRollback(sessionId, seq, exclusive)
    },

    'session.rollbackScoped': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const seq = Number(payload?.seq)
      if (!Number.isFinite(seq)) throw badRequest('seq must be a number')
      const rawMode = String(payload?.mode ?? '')
      if (rawMode !== 'conversation' && rawMode !== 'files' && rawMode !== 'both') {
        throw badRequest('mode must be conversation | files | both')
      }
      assertWritableSession(sessions, sessionId)
      const exclusive = payload?.exclusive !== false
      const expected = typeof payload?.expectedSessionSeq === 'number' ? payload.expectedSessionSeq : undefined
      return sessions.rollbackScoped(sessionId, seq, exclusive, rawMode, expected)
    },

    'diff.revertEdit': async (payload) => {
      const sessionId = sessionIdOf(payload)
      assertWritableSession(sessions, sessionId)
      const cwd = sessions.cwdOf(sessionId) ?? ''
      const { absolute } = resolveInsideCwd(cwd, payload?.path)
      const newText = typeof payload?.newText === 'string' ? payload.newText : undefined
      if (newText === undefined) throw badRequest('newText is required')
      if (Buffer.byteLength(newText, 'utf8') > 2 * MAX_TEXT_BYTES) {
        throw badRequest('单段内容过大，不支持自动撤销')
      }
      if (!fs.existsSync(absolute)) {
        throw conflictError(`目标文件已不存在：${absolute}`)
      }
      const stat = fs.statSync(absolute)
      if (!stat.isFile()) throw badRequest('目标路径不是文件')
      if (stat.size > 4 * 1024 * 1024) throw badRequest('文件超过 4MB，不支持自动撤销')

      const mode = payload?.mode === 'created' ? 'created' : 'segment'
      const current = fs.readFileSync(absolute, 'utf8')

      if (mode === 'created') {
        if (!canDeleteCreatedFile(current, newText)) {
          throw conflictError('文件创建后又被修改过，为防止误删未执行删除。')
        }
        fs.rmSync(absolute, { force: true })
        return { ok: true, deleted: true, path: absolute }
      }

      const result = reverseEditContent(current, payload?.oldText as string | null | undefined, newText)
      if (!result.ok) {
        throw conflictError(result.message)
      }
      fs.writeFileSync(absolute, result.nextContent, 'utf8')
      return { ok: true, deleted: false, path: absolute, bytes: Buffer.byteLength(result.nextContent, 'utf8') }
    },

    'session.turnChanges': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const turn = Number(payload?.turn)
      if (!Number.isFinite(turn) || turn < 0) throw badRequest('turn must be a non-negative number')
      const cwd = sessions.cwdOf(sessionId) ?? ''

      // 优先：Git 回合起点快照 vs 下一回合起点快照（或当前工作区树），覆盖 shell 命令等非编辑工具改动。
      if (cwd.length > 0 && (await isGitRepo(cwd))) {
        const snaps = await listTurnSnapshots(cwd, sessionSnapshotPrefix(sessionId))
        const base = snaps.find((s) => s.turn === turn)
        if (base !== undefined) {
          const next = snaps.find((s) => s.turn > turn)
          const headTree = next !== undefined ? next.commit : (await currentWorktreeTree(cwd)) ?? base.commit
          const entries = await diffTrees(cwd, base.commit, headTree)
          const out: Array<{
            path: string
            oldText: string | null
            newText: string
            status: 'added' | 'modified' | 'deleted'
            truncated?: boolean
          }> = []
          for (const entry of entries.slice(0, MAX_FILES)) {
            const oldRaw = entry.status === 'added' ? '' : (await readTreeFile(cwd, base.commit, entry.path)) ?? ''
            const newRaw =
              entry.status === 'deleted'
                ? ''
                : next !== undefined
                  ? ((await readTreeFile(cwd, next.commit, entry.path)) ?? '')
                  : (await readDiskTextInsideCwd(cwd, entry.path)) ?? ''
            const oldCap = capText(oldRaw)
            const newCap = capText(newRaw)
            out.push({
              path: entry.path,
              oldText: oldCap.text,
              newText: newCap.text ?? '',
              status: entry.status,
              ...(oldCap.truncated || newCap.truncated ? { truncated: true } : {}),
            })
          }
          return {
            sessionId,
            turn,
            source: 'git',
            files: out,
            totalFiles: entries.length,
            baseRef: base.ref,
            headRef: next?.commit ?? null,
          }
        }
      }

      // 兜底：按本回合的编辑类工具调用参数链式汇总（非 Git 仓库或旧会话无快照时可用）。
      const history = sessions.history(sessionId, {})
      const events = history.events.map((entry) => entry.event)
      const startIdx = events.findIndex((e) => e.type === 'turn/start' && Number((e.data as { turn?: unknown })?.turn) === turn)
      let window = events
      if (startIdx >= 0) {
        let endIdx = events.length
        for (let i = startIdx + 1; i < events.length; i += 1) {
          if (events[i]?.type === 'turn/start') {
            endIdx = i
            break
          }
        }
        window = events.slice(startIdx, endIdx)
      } else {
        window = events.filter((e) => Number((e.data as { turn?: unknown } | undefined)?.turn) === turn)
      }

      const failedCalls = new Set<string>()
      const callIdOf = (data: Record<string, unknown>): string =>
        String(data.callId ?? data.id ?? (data.message as Record<string, unknown> | undefined)?.id ?? '')
      for (const e of window) {
        if (e.type !== 'tool/result') continue
        const d = (e.data ?? {}) as Record<string, unknown>
        const failed = d.error !== undefined || d.isError === true
        if (failed) failedCalls.add(callIdOf(d))
      }

      interface ChainItem {
        path: string
        oldText: string | null
        newText: string
        status: 'added' | 'modified' | 'deleted'
        truncated: boolean
      }
      const chains = new Map<string, ChainItem>()
      for (const e of window) {
        if (e.type !== 'tool/call') continue
        const d = (e.data ?? {}) as Record<string, unknown>
        const name = String(d.name ?? '')
        if (!WRITE_TOOL_NAMES.has(name)) continue
        if (failedCalls.has(callIdOf(d))) continue
        const args = parseArgs(d.arguments ?? d.args)
        const rawPath = strArg(args, ['path', 'file_path', 'filePath'])
        if (rawPath === undefined || rawPath.trim().length === 0) continue
        const oldText = strArg(args, ['old_string', 'oldText']) ?? (name === 'write_file' || name === 'write' ? '' : null)
        const newText = strArg(args, ['new_string', 'newText', 'content'])
        if (newText === undefined) continue
        const normalizedKey = rawPath.replace(/\\/g, '/')
        const prev = chains.get(normalizedKey)
        const cappedNew = capText(newText)
        const cappedOld = oldText === null ? null : capText(oldText)
        if (prev === undefined) {
          chains.set(normalizedKey, {
            path: normalizedKey,
            oldText: cappedOld === null ? null : cappedOld.text,
            newText: cappedNew.text ?? '',
            status: oldText === null || oldText === '' ? 'added' : 'modified',
            truncated: cappedNew.truncated || (cappedOld?.truncated ?? false),
          })
        } else {
          prev.newText = cappedNew.text ?? ''
          prev.status = prev.oldText === null || prev.oldText === '' ? 'added' : 'modified'
          prev.truncated = prev.truncated || cappedNew.truncated
        }
      }
      const allFiles = [...chains.values()]
      return {
        sessionId,
        turn,
        source: 'events',
        files: allFiles.slice(0, MAX_FILES).map((f) => ({
          path: f.path,
          oldText: f.oldText,
          newText: f.newText,
          status: f.status,
          ...(f.truncated ? { truncated: true } : {}),
        })),
        totalFiles: allFiles.length,
        baseRef: null,
        headRef: null,
      }
    },

    'session.forkForSideChat': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const atSeqRaw = payload?.atSeq
      let atSeq = typeof atSeqRaw === 'number' && Number.isFinite(atSeqRaw) ? atSeqRaw : undefined
      if (atSeq !== undefined) {
        // 对齐到该回合末尾再 forkAt：forkAt 的 llmMessages 按 turn 过滤，
        // 若把事件流截在回合中间而上下文保留整轮，支线会出现「界面没显示、模型却记得」的错位。
        const targetSeq: number = atSeq
        const hist = sessions.history(sessionId, {})
        const evs = hist.events.map((entry) => entry.event)
        const targetIdx = evs.findIndex((e) => e.seq >= targetSeq)
        let turnStartSeq: number | undefined
        const fromIdx = targetIdx >= 0 ? targetIdx : evs.length - 1
        for (let i = fromIdx; i >= 0; i -= 1) {
          if (evs[i]?.type === 'turn/start') {
            turnStartSeq = evs[i]!.seq
            break
          }
        }
        if (turnStartSeq !== undefined) {
          const nextStart = evs.find((e) => e.seq > turnStartSeq && e.type === 'turn/start')
          const endEvent = nextStart !== undefined ? evs[evs.indexOf(nextStart) - 1] : evs.at(-1)
          if (endEvent !== undefined) atSeq = endEvent.seq
        }
      }
      const forked = atSeq !== undefined ? sessions.forkAt(sessionId, atSeq) : sessions.fork(sessionId)
      const customTitle = typeof payload?.title === 'string' && payload.title.trim().length > 0 ? payload.title.trim() : undefined
      const baseTitle = customTitle ?? '支线对话'
      sessions.rename(forked.sessionId, `${baseTitle}（分支）`)
      return { sessionId: forked.sessionId, parentSessionId: sessionId, atSeq: atSeq ?? null }
    },
  }
}

async function readDiskTextInsideCwd(cwd: string, relPath: string): Promise<string | null> {
  try {
    const abs = path.resolve(cwd, relPath)
    const root = path.resolve(cwd)
    if (abs === root || !abs.startsWith(`${root}${path.sep}`)) return null
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) return null
    return buf.toString('utf8')
  } catch {
    return null
  }
}
