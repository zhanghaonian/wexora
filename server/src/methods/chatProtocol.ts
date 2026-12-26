/**
 * 对话宿主协议路由：`/` 斜杠命令与 `@` 引用候选（P1）。
 *
 * 客户端契约来源（`dsh-api-remotes` 的 Typert Remote descriptor）：
 *   - `commands/list`     args = `{ agentId }` → 返回纯数组（name 不带 `/` 前缀）。
 *   - `commands/execute`  args = `{ agentId, line, images }` → `{ commandId, result }`。
 *   - `fileReferences/list` args = `{ agentId, query }` → `[{ path, kind }]`。
 *   - `sessionReferenceResolver/candidates` args = `{ agentId, query }` → `[{ mention, sessionId, label, ... }]`。
 *
 * 注意 dsh-api-gateway 发送的 `payload.args` 是**按 wire 名组织的对象**（不是位置数组），
 * 这里同时兼容位置数组和 `payload.sessionId` 直接调用，方便脚本测试。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { MethodHandler } from '../rpc/router.js'
import type { SessionService } from '../services/sessions.js'
import {
  deleteCustomCommandPayload,
  findCustomCommandForExecution,
  listCustomCommandFilesForUi,
  listMergedCustomCommands,
  projectCommandsDir,
  renderCommandTemplate,
  saveCustomCommandPayload,
  userCommandsDir,
} from '../services/customCommands.js'
import {
  getSessionAccessMode,
  isPlanMode,
  normalizeSessionAccessMode,
  setPlanMode,
  setSessionAccessMode,
  sessionSandboxMap,
} from '../services/toolPermissions.js'
import { clampAccessMode } from '../services/trustPolicy.js'

interface ChatProtocolDeps {
  sessions: SessionService
  settings?: {
    value?: (ns: string) => unknown
    update?: (ns: string, patch: Record<string, unknown>) => unknown
  }
}

const FILE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.parcel-cache',
])

const COMMAND_CATALOG: Array<{
  name: string
  description: string
  input?: { hint: string }
}> = [
  { name: 'compact', description: '压缩历史上下文（保留摘要，释放上下文窗口）' },
  { name: 'fork', description: '从当前会话分叉一个分支会话', input: { hint: '[分支标题]' } },
  { name: 'plan', description: '切换计划模式（开启后先出计划、写工具受门禁约束）', input: { hint: '[on|off]' } },
  { name: 'permission', description: '查看或切换会话访问权限档位', input: { hint: '[read-only|workspace-write|danger-full-access]' } },
  { name: 'help', description: '查看可用斜杠命令' },
  // 故意不列 `model`：客户端本地已有 /model 弹窗 contribution；此前目录拉取失败
  // 连带 /model 弹窗都出不来。目录恢复后本地弹窗自然可用。
]

export function chatProtocolMethods(deps: ChatProtocolDeps): Record<string, MethodHandler> {
  const { sessions, settings } = deps

  const listFiles = (sessionId: string, queryRaw: unknown): Array<{ path: string; kind: 'file' | 'directory' }> => {
    const cwd = sessions.cwdOf(sessionId) || ''
    if (cwd.length === 0 || !fs.existsSync(cwd)) return []
    const query = String(queryRaw ?? '').trim().toLowerCase().replace(/\\/g, '/')
    const scored: Array<{ item: { path: string; kind: 'file' | 'directory' }; rank: number }> = []
    let visited = 0

    const walk = (dir: string, depth: number): void => {
      if (depth > 10 || visited >= 8_000 || scored.length >= 400) return
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch {
        return
      }
      names.sort((a, b) => a.localeCompare(b))
      for (const name of names) {
        if (visited >= 8_000 || scored.length >= 400) break
        if (FILE_SKIP_DIRS.has(name)) continue
        if (name.startsWith('.') && !query.startsWith('.')) continue
        visited += 1
        const full = path.join(dir, name)
        let isDir = false
        try {
          isDir = fs.statSync(full).isDirectory()
        } catch {
          continue
        }
        const rel = path.relative(cwd, full).split(path.sep).join('/')
        const hay = rel.toLowerCase()
        const base = name.toLowerCase()
        let rank = -1
        if (query.length === 0) rank = 10
        else if (base.startsWith(query)) rank = 0
        else if (hay.startsWith(query)) rank = 1
        else if (base.includes(query)) rank = 2
        else if (hay.includes(query)) rank = 3
        if (rank >= 0) {
          scored.push({ item: { path: isDir ? `${rel}/` : rel, kind: isDir ? 'directory' : 'file' }, rank })
        }
        if (isDir) walk(full, depth + 1)
      }
    }

    walk(cwd, 0)
    scored.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank
      if (query.length === 0 && a.item.kind !== b.item.kind) return a.item.kind === 'directory' ? -1 : 1
      return a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path)
    })
    return scored.slice(0, 50).map((entry) => entry.item)
  }

  const executeCommand = async (sessionId: string, lineRaw: unknown): Promise<unknown> => {
    const line = String(lineRaw ?? '').trim()
    const ok = (text?: string): unknown => ({
      commandId: randomUUID(),
      result: { kind: 'success', ...(text === undefined ? {} : { text }) },
    })
    const fail = (text: string): unknown => ({
      commandId: randomUUID(),
      result: { kind: 'error', text },
    })
    if (sessionId.length === 0) return fail('缺少会话 id')
    if (!line.startsWith('/')) return fail(`不是斜杠命令：${line}`)

    const sp = line.search(/\s/)
    const name = (sp === -1 ? line.slice(1) : line.slice(1, sp)).toLowerCase()
    const arg = sp === -1 ? '' : line.slice(sp + 1).trim()

    switch (name) {
      case 'compact': {
        try {
          const result = await sessions.compact(sessionId)
          return ok(
            result.before === 0
              ? '当前没有可压缩的历史上下文'
              : `已压缩上下文：${result.before} 条历史消息已折叠为摘要（${result.summary.length} 字），已自动保存回滚检查点。`,
          )
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error))
        }
      }
      case 'fork': {
        try {
          const forked = sessions.fork(sessionId)
          if (arg.length > 0) sessions.rename(forked.sessionId, arg)
          return ok(`已创建分支会话 ${forked.sessionId}（已继承完整历史，可在侧栏点击打开）`)
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error))
        }
      }
      case 'plan': {
        const next = arg.length === 0 ? !isPlanMode(sessionId) : /^(on|true|1|开启)$/i.test(arg)
        setPlanMode(sessionId, next)
        return ok(next ? '计划模式已开启：先产出并确认计划，写/执行类工具受门禁约束。' : '计划模式已关闭。')
      }
      case 'permission': {
        if (arg.length === 0) {
          return ok(`当前访问权限：${getSessionAccessMode(sessionId)}（可选 read-only / workspace-write / danger-full-access）`)
        }
        const normalized = normalizeSessionAccessMode(arg)
        if (normalized === undefined) return fail(`无效权限档位「${arg}」，可选 read-only / workspace-write / danger-full-access`)
        const mode = clampAccessMode(normalized)
        try {
          if (settings?.value !== undefined && settings.update !== undefined) {
            const current = settings.value('session-access-mode')
            const container = typeof current === 'object' && current !== null && !Array.isArray(current)
              ? (current as Record<string, unknown>)
              : {}
            const existing = typeof container.modes === 'object' && container.modes !== null && !Array.isArray(container.modes)
              ? { ...(container.modes as Record<string, unknown>) }
              : {}
            existing[sessionId] = mode
            settings.update('session-access-mode', { modes: existing, sandbox: sessionSandboxMap() })
          }
          setSessionAccessMode(sessionId, mode)
          return ok(`访问权限已切换为：${mode}`)
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error))
        }
      }
      case 'help': {
        const base = [
          '可用斜杠命令：',
          '- `/compact` 压缩历史上下文（释放窗口）',
          '- `/fork [标题]` 分叉当前会话为新分支',
          '- `/model` 打开模型选择器',
          '- `/plan [on|off]` 切换计划模式',
          '- `/permission [档位]` 查看/切换访问权限',
          '- `@文件路径` 在消息中引用并附带工作区文件内容',
        ]
        try {
          const custom = listMergedCustomCommands(sessions.cwdOf(sessionId) || undefined).slice(0, 20)
          for (const c of custom) {
            base.push(`- \`/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}\` ${c.description}`)
          }
        } catch {
          /* 自定义命令读取失败不影响内置帮助 */
        }
        return ok(base.join('\n'))
      }
      default: {
        // 自定义 Markdown 斜杠命令：渲染模板后作为真实用户回合提交给模型。
        const cwd = sessions.cwdOf(sessionId) || ''
        const custom = findCustomCommandForExecution(name, cwd.length > 0 ? cwd : undefined)
        if (custom !== undefined) {
          try {
            const rendered = renderCommandTemplate(custom.body, arg)
            if (rendered.trim().length === 0) return fail(`自定义命令 /${name} 的正文为空`)
            await sessions.prompt(sessionId, { content: [{ type: 'text', text: rendered }] })
            return ok()
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error))
          }
        }
        return fail(`未知或不支持的命令「/${name}」。输入 /help 查看可用命令。`)
      }
    }
  }

  const optionalCwdFrom = (payload: unknown): string => {
    const rec = unwrapArgs(payload)
    const sid = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : wireSessionId(payload)
    if (sid.length > 0) {
      const c = sessions.cwdOf(sid)
      if (typeof c === 'string' && c.trim().length > 0) return c
    }
    return typeof rec.cwd === 'string' ? rec.cwd.trim() : ''
  }

  return {
    'commands/list': async (payload) => {
      const sid = wireSessionId(payload)
      const explicitCwd = typeof (payload as { cwd?: unknown })?.cwd === 'string' ? String((payload as { cwd: string }).cwd) : ''
      const cwd = (sid.length > 0 ? sessions.cwdOf(sid) : '') || explicitCwd
      const builtin = COMMAND_CATALOG.map((entry) => ({
        name: entry.name,
        description: entry.description,
        ...(entry.input === undefined ? {} : { input: entry.input }),
      }))
      let custom: Array<{ name: string; description: string; input?: { hint: string } }> = []
      try {
        custom = listMergedCustomCommands(cwd.length > 0 ? cwd : undefined).map((c) => ({
          name: c.name,
          description: c.description,
          // 有参数提示或正文含占位符时引导输入参数；否则点击菜单即可直接执行
          ...(c.argumentHint.length > 0 || c.usesArgs ? { input: { hint: c.argumentHint || '[参数]' } } : {}),
        }))
      } catch {
        /* 自定义目录读取失败不影响内置命令菜单 */
      }
      return [...builtin, ...custom]
    },
    'commands/execute': async (payload) => {
      const sessionId = wireSessionId(payload)
      const args = payload?.args
      const line = args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>).line
        : Array.isArray(args)
          ? args[1]
          : payload?.line
      return executeCommand(sessionId, line)
    },
    'customCommands.list': async (payload) => {
      const cwd = optionalCwdFrom(payload)
      return {
        cwd,
        userDir: userCommandsDir(),
        projectDir: cwd.length > 0 ? projectCommandsDir(cwd) : null,
        items: listCustomCommandFilesForUi(cwd.length > 0 ? cwd : undefined),
      }
    },
    'customCommands.save': async (payload) => {
      const rec = unwrapArgs(payload)
      const cwd = optionalCwdFrom(payload)
      const saved = saveCustomCommandPayload({
        scope: rec.scope,
        ...(cwd.length > 0 ? { cwd } : {}),
        name: rec.name,
        description: rec.description,
        argumentHint: rec.argumentHint,
        body: rec.body,
      })
      return { saved: true, ...saved }
    },
    'customCommands.delete': async (payload) => {
      const rec = unwrapArgs(payload)
      const cwd = optionalCwdFrom(payload)
      return deleteCustomCommandPayload({
        scope: rec.scope,
        ...(cwd.length > 0 ? { cwd } : {}),
        name: rec.name,
      })
    },
    'fileReferences/list': async (payload) => {
      const sessionId = wireSessionId(payload)
      const args = payload?.args
      const query = args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>).query
        : Array.isArray(args)
          ? args[1]
          : payload?.query
      return listFiles(sessionId, query)
    },
    'sessionReferenceResolver/candidates': async (payload) => {
      const currentId = wireSessionId(payload)
      const args = payload?.args
      const query = String(
        (args !== null && typeof args === 'object' && !Array.isArray(args)
          ? (args as Record<string, unknown>).query
          : Array.isArray(args)
            ? args[1]
            : payload?.query) ?? '',
      ).trim().toLowerCase()
      const out: Array<{ mention: string; sessionId: string; label: string; cwd?: string; createdAt: number }> = []
      for (const item of sessions.list().items) {
        if (item.sessionId === currentId) continue
        const values = item.projections?.values
        const title = typeof values?.title === 'string' && values.title.length > 0 ? values.title : item.sessionId
        if (query.length > 0 && !title.toLowerCase().includes(query) && !item.sessionId.toLowerCase().includes(query)) continue
        const label = title.replace(/[\[\]]/g, '')
        const uri = `dsh-session:${Buffer.from(JSON.stringify(item.sessionId), 'utf8').toString('base64url')}`
        out.push({
          mention: `@[${label}](${uri})`,
          sessionId: item.sessionId,
          label,
          ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
          createdAt: item.updatedAt,
        })
        if (out.length >= 20) break
      }
      return out
    },
  }
}

function unwrapArgs(payload: any): Record<string, unknown> {
  const args = payload?.args
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>
  return (payload ?? {}) as Record<string, unknown>
}

function wireSessionId(payload: any): string {
  const args = payload?.args
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    if (typeof (args as Record<string, unknown>).agentId === 'string') return String((args as Record<string, unknown>).agentId)
  }
  if (Array.isArray(args) && typeof args[0] === 'string') return args[0]
  if (typeof payload?.sessionId === 'string') return payload.sessionId
  return ''
}
