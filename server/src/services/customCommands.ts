/**
 * 自定义斜杠命令（`.wexora/commands/*.md` 项目级与 `~/.wexora/commands/*.md` 用户级）。
 *
 * 接入方式：复用官方 `commands/list` 与 `commands/execute` 平面：
 * - 内置命令（compact / fork / plan / permission / help）行为完全不变；
 * - 自定义命令在用户目录与项目目录同名时，项目级覆盖用户级（与 dsh 作用域遮蔽一致）；
 * - 执行时在 `commands/execute` 中渲染模板并调 `sessions.prompt` 作为真实用户回合
 *   提交给模型（`sessions.prompt` 立即返回 accepted，后台跑回合并在对话流实时呈现），
 *   不占用命令平面 `CommandResult.text`（结果文本按官方约定不进模型历史）。
 *
 * 占位符约定（与 Claude Code 习惯兼容）：
 * - `$ARGUMENTS` / `{{args}}`：完整参数字符串；
 * - `$1`..`$9`：按空白切分的位置参数；
 * - 模板未写占位符且传入了非空参数时，自动在末尾追加 `\n\n<参数>`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { findInstructionRoot } from './instructionFiles.js'
import { eventBus } from './events.js'

export const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/

export const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'compact', 'fork', 'plan', 'permission', 'help', 'model',
])

export interface ParsedCustomCommand {
  name: string
  description: string
  argumentHint: string
  usesArgs: boolean
  body: string
}

export interface CustomCommandListItem {
  name: string
  description: string
  argumentHint: string
  usesArgs: boolean
  scope: 'user' | 'project'
  path: string
}

export interface CustomCommandFileView {
  name: string
  description: string
  argumentHint: string
  scope: 'user' | 'project'
  path: string
  body: string
  shadowedByProject: boolean
}

export function isValidCommandName(name: string): boolean {
  return COMMAND_NAME_RE.test(name)
}

export function userCommandsDir(): string {
  const override = process.env.WEXORA_USER_COMMANDS_DIR
  if (override !== undefined && override.trim().length > 0) return path.resolve(override.trim())
  return path.join(os.homedir(), '.wexora', 'commands')
}

export function projectCommandsDir(cwd: string): string {
  return path.join(findInstructionRoot(cwd), '.wexora', 'commands')
}

const hasPlaceholder = (text: string): boolean => /\$ARGUMENTS|\{\{\s*args\s*\}\}|\$[1-9]/u.test(text)

function stripScalar(value: string): string {
  const t = value.trim()
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      return String(JSON.parse(t))
    } catch {
      return t.slice(1, -1)
    }
  }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1)
  return t
}

export function parseCustomCommandDoc(name: string, rawText: string): ParsedCustomCommand {
  const raw = String(rawText ?? '').replace(/\r\n/g, '\n')
  let description = ''
  let argumentHint = ''
  let body = raw.trim()
  if (raw.startsWith('---\n')) {
    const end = raw.indexOf('\n---', 4)
    if (end >= 0) {
      for (const line of raw.slice(4, end).split('\n')) {
        const m = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/)
        if (m === null) continue
        const key = m[1]!.toLowerCase().replace(/[_-]/g, '')
        const val = stripScalar(m[2]!)
        if (key === 'description') description = val
        else if (key === 'argumenthint') argumentHint = val
      }
      body = raw.slice(end + 4).replace(/^\r?\n/, '').trim()
    }
  }
  const fallbackLine = (body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find((l) => l.length > 0) ?? '').slice(0, 60)
  return {
    name,
    description: (description || fallbackLine || `自定义命令 /${name}`).slice(0, 120),
    argumentHint: argumentHint.slice(0, 120),
    usesArgs: hasPlaceholder(body),
    body,
  }
}

export function serializeCustomCommandDoc(meta: { description?: string; argumentHint?: string }, body: string): string {
  const description = String(meta.description ?? '').trim().slice(0, 120)
  const argumentHint = String(meta.argumentHint ?? '').trim().slice(0, 120)
  const lines = ['---', `description: ${JSON.stringify(description || '自定义命令')}`]
  if (argumentHint.length > 0) lines.push(`argument-hint: ${JSON.stringify(argumentHint)}`)
  lines.push('---', '', String(body ?? '').trim(), '')
  return lines.join('\n')
}

export function renderCommandTemplate(template: string, rawArgs: unknown): string {
  const args = String(rawArgs ?? '').trim()
  const tokens = args.length > 0 ? args.split(/\s+/u) : []
  let out = String(template ?? '')
  out = out.replace(/\$([1-9])/g, (_m, idx: string) => tokens[Number(idx) - 1] ?? '')
  out = out.replace(/\$ARGUMENTS|\{\{\s*args\s*\}\}/g, args)
  if (!hasPlaceholder(template) && args.length > 0) {
    out = `${out.trim()}\n\n${args}`
  }
  return out.trim()
}

function readDirCommands(dir: string, scope: 'user' | 'project'): CustomCommandListItem[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
  const out: CustomCommandListItem[] = []
  for (const file of names) {
    const base = file.slice(0, -3)
    if (!isValidCommandName(base) || BUILTIN_COMMAND_NAMES.has(base)) continue
    const full = path.join(dir, file)
    try {
      if (!fs.statSync(full).isFile()) continue
      const raw = fs.readFileSync(full, 'utf8')
      if (raw.length > 128_000) continue
      const parsed = parseCustomCommandDoc(base, raw)
      out.push({
        name: base,
        description: parsed.description,
        argumentHint: parsed.argumentHint,
        usesArgs: parsed.usesArgs,
        scope,
        path: full,
      })
    } catch {
      /* 单文件跳过 */
    }
  }
  return out
}

/** 合并用户级与项目级命令供 `/` 菜单展示；项目同名覆盖用户级，内置名受保护。 */
export function listMergedCustomCommands(cwd?: string): CustomCommandListItem[] {
  const byName = new Map<string, CustomCommandListItem>()
  for (const item of readDirCommands(userCommandsDir(), 'user')) byName.set(item.name, item)
  if (cwd !== undefined && cwd.trim().length > 0) {
    for (const item of readDirCommands(projectCommandsDir(cwd), 'project')) byName.set(item.name, item)
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function findCustomCommandForExecution(
  nameRaw: string,
  cwd?: string,
): (CustomCommandListItem & { body: string }) | undefined {
  const name = String(nameRaw ?? '').toLowerCase()
  if (!isValidCommandName(name) || BUILTIN_COMMAND_NAMES.has(name)) return undefined
  const dirs: Array<{ dir: string; scope: 'user' | 'project' }> = []
  if (cwd !== undefined && cwd.trim().length > 0) dirs.push({ dir: projectCommandsDir(cwd), scope: 'project' })
  dirs.push({ dir: userCommandsDir(), scope: 'user' })
  for (const { dir, scope } of dirs) {
    const full = path.join(dir, `${name}.md`)
    try {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      const raw = fs.readFileSync(full, 'utf8')
      const parsed = parseCustomCommandDoc(name, raw)
      return {
        name,
        description: parsed.description,
        argumentHint: parsed.argumentHint,
        usesArgs: parsed.usesArgs,
        body: parsed.body,
        scope,
        path: full,
      }
    } catch {
      /* continue */
    }
  }
  return undefined
}

/** 管理弹窗列表：用户与项目两个作用域都列出，项目同名覆盖时给用户项打标记。 */
export function listCustomCommandFilesForUi(cwd?: string): CustomCommandFileView[] {
  const projectItems = cwd !== undefined && cwd.trim().length > 0 ? readDirCommands(projectCommandsDir(cwd), 'project') : []
  const userItems = readDirCommands(userCommandsDir(), 'user')
  const projectNames = new Set(projectItems.map((i) => i.name))
  const toView = (item: CustomCommandListItem, shadowedByProject: boolean): CustomCommandFileView => {
    const raw = fs.readFileSync(item.path, 'utf8')
    const parsed = parseCustomCommandDoc(item.name, raw)
    return {
      name: item.name,
      description: item.description,
      argumentHint: parsed.argumentHint,
      scope: item.scope,
      path: item.path,
      body: parsed.body,
      shadowedByProject,
    }
  }
  const out: CustomCommandFileView[] = []
  for (const item of projectItems) {
    try {
      out.push(toView(item, false))
    } catch {
      /* skip */
    }
  }
  for (const item of userItems) {
    try {
      out.push(toView(item, projectNames.has(item.name)))
    } catch {
      /* skip */
    }
  }
  return out
}

function assertProjectCwd(cwd?: string): string {
  const c = typeof cwd === 'string' ? cwd.trim() : ''
  if (c.length === 0) {
    throw new RpcFailure('bad-request', '项目级斜杠命令需要有效的项目目录', { issues: ['请先进入一个对话会话，或输入项目目录路径后再保存项目级命令'] })
  }
  const resolved = path.resolve(c)
  let okDir = false
  try {
    okDir = fs.statSync(resolved).isDirectory()
  } catch {
    okDir = false
  }
  if (!okDir) {
    throw new RpcFailure('bad-request', `项目目录不存在：${c}`, { issues: [`项目目录不存在或不是文件夹：${c}`] })
  }
  return resolved
}

function dirForScope(scope: unknown, cwd?: string): { scope: 'user' | 'project'; dir: string } {
  const s = String(scope ?? '')
  if (s === 'user') return { scope: 'user', dir: userCommandsDir() }
  if (s === 'project') {
    const validCwd = assertProjectCwd(cwd)
    return { scope: 'project', dir: projectCommandsDir(validCwd) }
  }
  throw new RpcFailure('bad-request', `未知命令作用域：${s}`, { issues: ['作用域只能是 project（项目）或 user（用户全局）'] })
}

function notifyCommandsChanged(): void {
  try {
    eventBus.publishHost('host/remote-event', {
      type: 'host/remote-event',
      event: 'commands/change',
      args: [],
    })
  } catch {
    /* 通知失败不影响文件落盘 */
  }
}

export function saveCustomCommandPayload(input: {
  scope: unknown
  cwd?: string
  name: unknown
  description?: unknown
  argumentHint?: unknown
  body?: unknown
}): { name: string; path: string } {
  const rawName = String(input.name ?? '').trim().toLowerCase()
  if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || !isValidCommandName(rawName)) {
    throw new RpcFailure('bad-request', `非法命令名称：${String(input.name ?? '')}`, {
      issues: ['命令名称须以小写字母或数字开头，只能包含小写字母、数字、-、_，长度 1–49（输入框里会自动带 / 前缀）'],
    })
  }
  if (BUILTIN_COMMAND_NAMES.has(rawName)) {
    throw new RpcFailure('bad-request', `与内置斜杠命令同名：/${rawName}`, {
      issues: [`/${rawName} 是内置命令，请换一个名称（如 review、commit-msg、translate）`],
    })
  }
  const body = typeof input.body === 'string' ? input.body : ''
  if (body.trim().length === 0) {
    throw new RpcFailure('bad-request', '命令提示词正文不能为空', { issues: ['请填写命令对应的提示词正文（Markdown）'] })
  }
  if (body.length > 64_000) {
    throw new RpcFailure('bad-request', '命令提示词过长', { issues: ['单个命令正文不能超过 64KB'] })
  }
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 120) : ''
  const argumentHint = typeof input.argumentHint === 'string' ? input.argumentHint.trim().slice(0, 120) : ''
  const { dir } = dirForScope(input.scope, input.cwd)
  const target = path.resolve(dir, `${rawName}.md`)
  if (path.dirname(target) !== path.resolve(dir)) {
    throw new RpcFailure('bad-request', '命令文件路径越界', { issues: ['命令文件路径越界'] })
  }
  fs.mkdirSync(dir, { recursive: true })
  if (!safeAtomicWriteFileSync(target, serializeCustomCommandDoc({ description, argumentHint }, body), 'custom-command')) {
    throw new RpcFailure('bad-request', `写入命令文件失败：${target}`, { issues: [`写入命令文件失败：${target}`] })
  }
  notifyCommandsChanged()
  return { name: rawName, path: target }
}

export function deleteCustomCommandPayload(input: { scope: unknown; cwd?: string; name: unknown }): { deleted: boolean } {
  const rawName = String(input.name ?? '').trim().toLowerCase()
  if (!isValidCommandName(rawName)) {
    throw new RpcFailure('bad-request', `非法命令名称：${rawName}`, { issues: ['命令名称不合法'] })
  }
  const { dir } = dirForScope(input.scope, input.cwd)
  const target = path.resolve(dir, `${rawName}.md`)
  if (path.dirname(target) !== path.resolve(dir)) {
    throw new RpcFailure('bad-request', '命令文件路径越界', { issues: ['命令文件路径越界'] })
  }
  if (!fs.existsSync(target)) return { deleted: false }
  try {
    fs.unlinkSync(target)
    notifyCommandsChanged()
    return { deleted: true }
  } catch (error) {
    throw new RpcFailure('bad-request', `删除命令失败：${rawName}`, {
      issues: [`删除命令失败：${error instanceof Error ? error.message : String(error)}`],
    })
  }
}
