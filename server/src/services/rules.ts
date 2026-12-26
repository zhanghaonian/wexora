/**
 * 模块化项目规则（`.wexora/rules/*.md`）与指令链规则快照服务。
 *
 * 与 `instructionFiles.ts` 的分工：
 * - `instructionFiles.ts` 负责 `WEXORA.md` / `AGENTS.md` / `AGENTS.local.md` 多级候选链；
 * - 本模块在其之上补齐「一个目录多条规则、按生效方式分流」的规则体系，三种 mode：
 *   - `always`（始终生效）：全文注入项目指令；
 *   - `specificFiles`（按文件匹配）：`globs` 命中本轮提示提及的文件名/路径时全文注入；
 *   - `model`（模型按需决策）：只把「文件名 + 描述 + 路径」注入索引，模型判断相关时自行读取全文。
 * - 文件 frontmatter 同时兼容 TRAE 风格 `alwaysApply: true/false`。
 *
 * 安全约束：所有写/删只允许发生在项目根 `.wexora/rules/` 内、项目根白名单指令文件或用户级指令文件；
 * 拒绝 `..`、子目录穿越与非白名单文件名。所有读写失败显式报错，不返回假成功。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import {
  INSTRUCTION_CANDIDATE_NAMES,
  findInstructionRoot,
  loadInstructionChain,
  parseInstructionText,
  userInstructionFile,
} from './instructionFiles.js'

export type RuleMode = 'always' | 'specificFiles' | 'model'

export interface RuleDefinition {
  fileName: string
  path: string
  description: string
  mode: RuleMode
  globs: string[]
  body: string
  raw: string
  digest: string
}

export interface RuleSelection {
  always: RuleDefinition[]
  specific: RuleDefinition[]
  modelIndex: RuleDefinition[]
}

export interface ProjectRulesSnapshot {
  rootDir: string
  cwd: string
  rulesDir: string
  userFile: string
  chain: Array<{
    path: string
    scope: string
    text: string
    truncated: boolean
    digest: string
    bytes: number
    kind: 'user' | 'project'
  }>
  omitted: string[]
  totalBytes: number
  rules: Array<RuleDefinition & { matchedNow: boolean | null }>
  previewPrompt: string
}

const sha1 = (text: string): string => createHash('sha1').update(text, 'utf8').digest('hex')

export function normalizeRuleMode(value: unknown, fallback: RuleMode = 'always'): RuleMode {
  const s = String(value ?? '').trim()
  if (s === 'always' || s === 'alwaysApply') return 'always'
  if (s === 'specificFiles' || s === 'specific' || s === 'glob' || s === 'globs') return 'specificFiles'
  if (s === 'model' || s === 'modelDecision' || s === 'decision') return 'model'
  return fallback
}

/** 把 glob 字符串安全转成正则（支持 `**`、`*`、`?`、`{a,b}`，统一 `/` 分隔符）。 */
export function globToRegExp(pattern: string): RegExp {
  const norm = String(pattern ?? '').trim().replace(/\\/g, '/')
  const braceParts = expandBraces(norm)
  const sources = braceParts.map((pat) => {
    let out = ''
    for (let i = 0; i < pat.length; i += 1) {
      const ch = pat[i]!
      if (ch === '*') {
        if (pat[i + 1] === '*') {
          // `**/` 匹配零层或多层目录；其余 `**` 匹配任意字符
          if (pat[i + 2] === '/') {
            out += '(?:.*/)?'
            i += 2
          } else {
            out += '.*'
            i += 1
          }
        } else {
          out += '[^/]*'
        }
      } else if (ch === '?') {
        out += '[^/]'
      } else {
        out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      }
    }
    return out
  })
  return new RegExp(`^(?:${sources.join('|')})$`, 'i')
}

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{')
  if (open < 0) return [pattern]
  const close = pattern.indexOf('}', open + 1)
  if (close < 0) return [pattern]
  const head = pattern.slice(0, open)
  const tail = pattern.slice(close + 1)
  const mid = pattern.slice(open + 1, close).split(',')
  const out: string[] = []
  for (const item of mid) {
    for (const expanded of expandBraces(head + item + tail)) out.push(expanded)
  }
  return out
}

export function matchesAnyGlob(texts: readonly string[], globs: readonly string[]): boolean {
  if (globs.length === 0 || texts.length === 0) return false
  const regs = globs.map(globToRegExp)
  for (const raw of texts) {
    const t = String(raw ?? '').trim().replace(/\\/g, '/')
    if (t.length === 0) continue
    for (const re of regs) if (re.test(t)) return true
  }
  return false
}

/** 从用户消息里抽出疑似文件路径 / 扩展名的 token（用于 specificFiles 匹配）。 */
export function extractPromptFileTokens(text: string): string[] {
  const parts = String(text ?? '').split(/[\s,，、;；:：()（）"'`<>[\]{}]+/u)
  const out = new Set<string>()
  for (const p of parts) {
    const clean = p.replace(/^['"`(（]+|[)'"`,，。]+$/g, '').trim()
    if (clean.length === 0 || clean.length > 260) continue
    if (clean.includes('/') || clean.includes('\\') || /\.[A-Za-z0-9]{1,10}$/.test(clean)) out.add(clean)
  }
  return [...out]
}

function stripQuotes(s: string): string {
  const t = s.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    if (t.startsWith('"')) {
      try {
        return String(JSON.parse(t))
      } catch {
        return t.slice(1, -1)
      }
    }
    return t.slice(1, -1)
  }
  return t
}

function parseGlobsField(raw: string): string[] {
  const t = raw.trim()
  if (t.length === 0) return []
  try {
    const parsed = JSON.parse(t) as unknown
    if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean).slice(0, 30)
  } catch {
    /* 非 JSON 走逗号分隔 */
  }
  const inner = t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : t
  return inner
    .split(',')
    .map((s) => stripQuotes(s.trim()))
    .filter(Boolean)
    .slice(0, 30)
}

export interface ParsedRuleBody {
  description: string
  mode: RuleMode
  globs: string[]
  body: string
}

/** 解析 `.wexora/rules/*.md` 文本（无 frontmatter 时默认 `always` 全文规则）。 */
export function parseRuleText(rawText: string): ParsedRuleBody {
  const raw = String(rawText ?? '').replace(/\r\n/g, '\n')
  if (!raw.startsWith('---\n')) {
    return { description: '', mode: 'always', globs: [], body: raw.trim() }
  }
  const end = raw.indexOf('\n---', 4)
  if (end < 0) {
    return { description: '', mode: 'always', globs: [], body: raw.trim() }
  }
  const fm = raw.slice(4, end).split('\n')
  let description = ''
  let modeRaw: string | undefined
  let alwaysApply: boolean | undefined
  let globs: string[] = []
  for (const line of fm) {
    const m = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/)
    if (m === null) continue
    const key = m[1]!.toLowerCase()
    const val = m[2]!.trim()
    if (key === 'description') description = stripQuotes(val)
    else if (key === 'mode' || key === 'type') modeRaw = val
    else if (key === 'alwaysapply') alwaysApply = /^(true|1|yes)$/i.test(val) ? true : /^(false|0|no)$/i.test(val) ? false : undefined
    else if (key === 'globs' || key === 'paths') globs = parseGlobsField(val)
  }
  const body = raw.slice(end + 4).replace(/^\r?\n/, '').trim()
  let mode: RuleMode
  if (modeRaw !== undefined) mode = normalizeRuleMode(modeRaw, alwaysApply === false ? 'model' : 'always')
  else if (alwaysApply !== undefined) mode = alwaysApply ? 'always' : globs.length > 0 ? 'specificFiles' : 'model'
  else mode = globs.length > 0 ? 'specificFiles' : 'always'
  return { description: description.slice(0, 500), mode, globs, body }
}

/** 序列化为带 frontmatter 的 Markdown（描述与 globs 用 JSON 字符串保证转义无损）。 */
export function serializeRuleText(meta: { description?: string; mode: RuleMode; globs?: string[] }, body: string): string {
  const mode = normalizeRuleMode(meta.mode)
  const description = String(meta.description ?? '').trim().slice(0, 500)
  const globs = (meta.globs ?? []).map((g) => String(g).trim()).filter(Boolean).slice(0, 30)
  const lines = ['---', `description: ${JSON.stringify(description)}`, `mode: ${mode}`]
  if (globs.length > 0 || mode === 'specificFiles') lines.push(`globs: ${JSON.stringify(globs)}`)
  lines.push('---', '', String(body ?? '').trim(), '')
  return lines.join('\n')
}

export function selectActiveRules(
  rules: readonly RuleDefinition[],
  context: { text?: string; filePaths?: string[] } = {},
): RuleSelection {
  const text = context.text ?? ''
  const files = [...(context.filePaths ?? []), ...extractPromptFileTokens(text)]
  const sorted = [...rules].sort((a, b) => a.fileName.localeCompare(b.fileName))
  const out: RuleSelection = { always: [], specific: [], modelIndex: [] }
  for (const rule of sorted) {
    if (rule.mode === 'always') out.always.push(rule)
    else if (rule.mode === 'specificFiles') {
      if (matchesAnyGlob(files, rule.globs)) out.specific.push(rule)
    } else out.modelIndex.push(rule)
  }
  return out
}

export function buildRulesPromptBlock(selection: RuleSelection): string {
  const parts: string[] = []
  for (const rule of [...selection.always, ...selection.specific]) {
    if (rule.body.trim().length === 0) continue
    const title = rule.description.trim().length > 0 ? `${rule.fileName}（${rule.description.trim()}）` : rule.fileName
    parts.push(`### 规则 ${title}\n${rule.body.trim()}`)
  }
  const blocks: string[] = []
  if (parts.length > 0) blocks.push(`## 生效中的项目规则\n\n${parts.join('\n\n')}`)
  if (selection.modelIndex.length > 0) {
    const lines = selection.modelIndex.map((r) => {
      const desc = r.description.trim().length > 0 ? r.description.trim() : '（未填写描述）'
      const globHint = r.globs.length > 0 ? `；适用文件：${r.globs.join(', ')}` : ''
      return `- \`${r.fileName}\`：${desc}${globHint}（全文路径：\`${r.path}\`，任务相关时先读取该文件并遵循其中规则）`
    })
    blocks.push(`## 按需项目规则（Model Decision）\n以下规则按描述匹配当前任务，相关时先读取规则文件全文再执行：\n${lines.join('\n')}`)
  }
  return blocks.join('\n\n')
}

// ------------------------------------------------------------------ 文件系统读写（带路径安全校验）

export function projectRulesDir(rootDir: string): string {
  return path.join(path.resolve(rootDir), '.wexora', 'rules')
}

function isInside(parent: string, child: string): boolean {
  const p = path.resolve(parent)
  const c = path.resolve(child)
  const rel = path.relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function validateModularFileName(fileName: unknown): string {
  const name = String(fileName ?? '').trim()
  if (
    name.length < 2 ||
    name.length > 120 ||
    name.startsWith('.') ||
    !name.endsWith('.md') ||
    path.basename(name) !== name ||
    /[\\/]/.test(name) ||
    !/^[A-Za-z0-9_.\-\u4e00-\u9fa5]+$/u.test(name) ||
    name.includes('..')
  ) {
    throw new RpcFailure('bad-request', `规则文件名不合法：${name}`, {
      issues: [`规则文件名不合法（仅允许字母/数字/中文/._- 且以 .md 结尾，不能含路径）：${name}`],
    })
  }
  return name
}

export function listModularRules(rootDir: string): RuleDefinition[] {
  const dir = projectRulesDir(rootDir)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 64)
  const out: RuleDefinition[] = []
  for (const name of files) {
    const full = path.join(dir, name)
    try {
      const raw = fs.readFileSync(full, 'utf8')
      if (raw.length > 128_000) continue
      const parsed = parseRuleText(raw)
      out.push({
        fileName: name,
        path: full,
        description: parsed.description,
        mode: parsed.mode,
        globs: parsed.globs,
        body: parsed.body,
        raw,
        digest: sha1(raw),
      })
    } catch {
      /* 单文件读取失败跳过 */
    }
  }
  return out
}

function writeAtomicOrThrow(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (!safeAtomicWriteFileSync(target, content, 'rules')) {
    throw new RpcFailure('bad-request', `写入规则文件失败：${target}`, {
      issues: [`写入规则文件失败：${target}`],
    })
  }
}

export function buildProjectRulesSnapshot(cwd: string, promptText = ''): ProjectRulesSnapshot {
  const resolvedCwd = path.resolve(cwd)
  const rootDir = findInstructionRoot(resolvedCwd)
  const chainResult = loadInstructionChain({ cwd: resolvedCwd })
  const userFile = userInstructionFile()
  const chain = chainResult.chain.map((item) => ({
    path: item.path,
    scope: item.scope,
    text: item.text,
    truncated: item.truncated,
    digest: item.digest,
    bytes: Buffer.byteLength(item.text, 'utf8'),
    kind: (path.resolve(item.path) === path.resolve(userFile) ? 'user' : 'project') as 'user' | 'project',
  }))

  const guidanceParts: string[] = []
  for (const item of chainResult.chain) {
    const g = parseInstructionText(item.text).guidance
    if (g.trim().length > 0) guidanceParts.push(g)
  }

  const modular = listModularRules(rootDir)
  const context = { text: promptText, filePaths: extractPromptFileTokens(promptText) }
  const selection = selectActiveRules(modular, context)
  const ruleBlock = buildRulesPromptBlock(selection)
  if (ruleBlock.trim().length > 0) guidanceParts.push(ruleBlock)

  const rules = modular.map((r) => {
    const matchedNow =
      r.mode === 'always' ? true : r.mode === 'model' ? null : matchesAnyGlob(context.filePaths, r.globs)
    return { ...r, matchedNow }
  })

  return {
    rootDir,
    cwd: resolvedCwd,
    rulesDir: projectRulesDir(rootDir),
    userFile,
    chain,
    omitted: chainResult.omitted,
    totalBytes: chainResult.totalBytes,
    rules,
    previewPrompt: guidanceParts.join('\n\n'),
  }
}

export function saveRulePayload(input: {
  kind: unknown
  cwd: string
  fileName?: unknown
  content?: unknown
  description?: unknown
  mode?: unknown
  globs?: unknown
}): string {
  const kind = String(input.kind ?? '')
  if (kind === 'user') {
    const content = typeof input.content === 'string' ? input.content : ''
    if (content.length > 200_000) {
      throw new RpcFailure('bad-request', '规则文件内容超过 200KB 上限', { issues: ['规则文件内容超过 200KB 上限'] })
    }
    const target = userInstructionFile()
    writeAtomicOrThrow(target, content)
    return target
  }

  const rootDir = findInstructionRoot(input.cwd)
  if (kind === 'project') {
    const name = input.fileName === undefined ? 'AGENTS.md' : String(input.fileName)
    if (!(INSTRUCTION_CANDIDATE_NAMES as readonly string[]).includes(name)) {
      throw new RpcFailure('bad-request', `项目级规则文件只能是 ${INSTRUCTION_CANDIDATE_NAMES.join(" / ")}`, {
        issues: [`项目级规则文件只能是 ${INSTRUCTION_CANDIDATE_NAMES.join(' / ')}`],
      })
    }
    const target = path.resolve(rootDir, name)
    if (!isInside(rootDir, target)) {
      throw new RpcFailure('bad-request', '目标路径不在项目根目录内', { issues: ['目标路径不在项目根目录内'] })
    }
    const content = typeof input.content === 'string' ? input.content : ''
    if (content.length > 200_000) {
      throw new RpcFailure('bad-request', '规则文件内容超过 200KB 上限', { issues: ['规则文件内容超过 200KB 上限'] })
    }
    writeAtomicOrThrow(target, content)
    return target
  }

  if (kind === 'rule') {
    const fileName = validateModularFileName(input.fileName)
    const mode = normalizeRuleMode(input.mode, 'always')
    let globs: string[] = []
    if (input.globs !== undefined && input.globs !== null) {
      if (!Array.isArray(input.globs)) {
        throw new RpcFailure('bad-request', 'globs 必须是字符串数组', { issues: ['globs 必须是字符串数组'] })
      }
      globs = input.globs.map((g) => String(g).trim()).filter(Boolean).slice(0, 30)
      if (globs.some((g) => g.length > 200)) {
        throw new RpcFailure('bad-request', '单条 glob 长度不能超过 200 字符', { issues: ['单条 glob 长度不能超过 200 字符'] })
      }
    }
    if (mode === 'specificFiles' && globs.length === 0) {
      throw new RpcFailure('bad-request', '「按文件匹配」模式至少要填写一条 glob（如 src/**/*.ts）', { issues: ['「按文件匹配」模式至少要填写一条 glob（如 `src/**/*.ts`）'] })
    }
    const description = typeof input.description === 'string' ? input.description : ''
    if (mode === 'model' && description.trim().length === 0) {
      throw new RpcFailure('bad-request', '「模型按需」模式必须填写规则描述，模型靠描述决定何时读取该规则', { issues: ['「模型按需」模式必须填写规则描述，模型靠描述决定何时读取该规则'] })
    }
    const body = typeof input.content === 'string' ? input.content : ''
    if (body.length > 200_000) {
      throw new RpcFailure('bad-request', '规则正文超过 200KB 上限', { issues: ['规则正文超过 200KB 上限'] })
    }
    const target = path.join(projectRulesDir(rootDir), fileName)
    if (!isInside(projectRulesDir(rootDir), target)) {
      throw new RpcFailure('bad-request', '规则文件路径越界', { issues: ['规则文件路径越界'] })
    }
    writeAtomicOrThrow(target, serializeRuleText({ description, mode, globs }, body))
    return target
  }

  throw new RpcFailure('bad-request', `未知规则类型：${kind}`, { issues: [`未知规则类型：${kind}`] })
}

export function deleteModularRulePayload(cwd: string, fileNameInput: unknown): { deleted: boolean; path: string } {
  const fileName = validateModularFileName(fileNameInput)
  const dir = projectRulesDir(findInstructionRoot(cwd))
  const target = path.join(dir, fileName)
  if (!isInside(dir, target)) {
    throw new RpcFailure('bad-request', '规则文件路径越界', { issues: ['规则文件路径越界'] })
  }
  if (!fs.existsSync(target)) return { deleted: false, path: target }
  try {
    fs.unlinkSync(target)
    return { deleted: true, path: target }
  } catch (error) {
    throw new RpcFailure('bad-request', `删除规则失败：${fileName}`, {
      issues: [`删除规则失败：${error instanceof Error ? error.message : String(error)}`],
    })
  }
}
