/**
 * 本地技能目录：`<dataDir>/skills` 的扫描、读取、导入与删除。
 *
 * 对齐桌面版的实现（`out/main/index.js` 的
 * `skillsDirectory` / `listSkills` / `skillsImport`）：
 *   - 目录形态：`<root>/<name>/SKILL.md`（source: 'directory'）；
 *   - 平铺形态：`<root>/<name>.md`（source: 'file'）；
 *   - 名称 / 描述取自 frontmatter，缺失时回退目录名（去掉 .md）；
 *   - 导入文件夹：要求内含 SKILL.md，已存在则跳过；
 *   - 导入 ZIP：解包后若根没有 SKILL.md，则认第一层里第一个含 SKILL.md 的
 *     目录（与 Agent Desktop 同规则），整目录落到 `<root>/<zip 名>`。
 *
 * 这些条目同时被 `SkillService` 并入技能面（`resolveFor` / `buildPrompt` /
 * `listForSession`），所以「本地技能」页导入的技能立刻对 agent 可见，
 * 与页面上「保存后立即生效，无需重启」的说明一致。
 *
 * 安全：所有目标路径都必须在 root 之内（`contain`），ZIP 条目做同样的
 * 相对路径校验，避免 `../` 与绝对路径写出目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { ensureDataDir } from '../store/paths.js'

/** 一个本地技能条目（与 Agent Desktop 的 `listSkills` 返回同形）。 */
export interface SkillDirectoryEntry {
  name: string
  description: string
  /** directory = `<name>/SKILL.md`；file = 平铺的 `<name>.md`。 */
  source: 'directory' | 'file'
  /** 绝对路径：目录形态是技能目录，文件形态是 .md 文件。 */
  path: string
}

/** 一个导入结果：成功名与跳过原因。 */
export interface SkillImportResult {
  imported: string[]
  skipped: Array<{ name: string; reason: string }>
}

/** 目录形态的失败原因。 */
export type SkillSkipReason =
  | 'exists'
  | 'missing-skill-md'
  | 'unreadable'
  | 'not-a-directory'
  | 'copy-failed'
  | 'unzip-failed'

/** 技能目录根：数据目录下固定的 `skills/`。 */
export function skillsDirectory(): string {
  return path.join(ensureDataDir(), 'skills')
}

function ensureRoot(): string {
  const root = skillsDirectory()
  fs.mkdirSync(root, { recursive: true })
  return root
}

/**
 * 目标必须落在 root 内；返回绝对路径或 null。
 *
 * 除相对路径校验外，还解析 realpath：目录内的符号链接不能指向技能目录外，
 * 否则 readSkill / deleteSkill 会越权读写外部文件。目标不存在时只校验
 * 词法路径（新建场景），存在时一律按真实路径复核。
 */
function contain(root: string, relative: string): string | null {
  const normalized = relative.replace(/\\/g, '/')
  if (normalized.length === 0 || normalized.includes('\0')) return null
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null
  const parts = normalized.split('/').filter((part) => part.length > 0 && part !== '.')
  if (parts.some((part) => part === '..')) return null
  const full = path.join(root, ...parts)
  if (!withinRoot(root, full)) return null
  try {
    const realRoot = fs.realpathSync(root)
    const realTarget = fs.realpathSync(full)
    if (!withinRoot(realRoot, realTarget)) return null
  } catch {
    /* 目标不存在（新建）时只保留词法校验 */
  }
  return full
}

function withinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 在解包目录里找技能根。
 *
 * 规则与 Agent Desktop 的 `skillsImport` 对齐：先看解包根有没有 SKILL.md，
 * 没有就看**第一层**目录里有没有 SKILL.md。实际压出来的技能包常常多带一层
 * 包裹目录（`<zip>/<name>/SKILL.md`），只认第一层会把它判成「缺 SKILL.md」，
 * 所以这里在一层不命中时再向下探一层，仍找不到才判缺失。
 */
function findSkillRoot(stage: string): string | null {
  if (fs.existsSync(path.join(stage, 'SKILL.md'))) return stage
  const firstLevel = listDirectories(stage)
  for (const entry of firstLevel) {
    const candidate = path.join(stage, entry)
    if (fs.existsSync(path.join(candidate, 'SKILL.md'))) return candidate
  }
  for (const entry of firstLevel) {
    for (const nested of listDirectories(path.join(stage, entry))) {
      const candidate = path.join(stage, entry, nested)
      if (fs.existsSync(path.join(candidate, 'SKILL.md'))) return candidate
    }
  }
  return null
}

function listDirectories(target: string): string[] {
  try {
    return fs
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 读 frontmatter 的 name / description（与 Agent Desktop 的 `frontmatter` 同规则）。 */
function frontmatter(source: string): Record<string, string> {
  // Windows 记事本另存常带 UTF-8 BOM，不剥掉会让 name 变成 "\ufeffname"，
  // 于是 frontmatter 一个字段都解析不到。
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  if (match === null) return {}
  const fields: Record<string, string> = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim())
    const key = pair?.[1]
    const value = pair?.[2]
    if (key !== undefined && value !== undefined) {
      fields[key] = value.replace(/^["']|["']$/g, '').trim()
    }
  }
  return fields
}

/** 列出技能目录里的全部技能（按名称排序）。 */
export function listSkills(): SkillDirectoryEntry[] {
  const root = skillsDirectory()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const skills: SkillDirectoryEntry[] = []
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      const file = path.join(full, 'SKILL.md')
      let source: string
      try {
        source = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const fields = frontmatter(source)
      skills.push({
        name: fields.name || entry.name,
        description: fields.description || '',
        source: 'directory',
        path: full,
      })
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.md')) {
      const source = fs.readFileSync(full, 'utf8')
      const fields = frontmatter(source)
      skills.push({
        name: fields.name || entry.name.replace(/\.md$/u, ''),
        description: fields.description || '',
        source: 'file',
        path: full,
      })
    }
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'))
}

/** 读一个技能：目录形态读其中的 SKILL.md，文件形态读文件本身。 */
export function readSkill(rawPath: string): { path: string; content: string } {
  const root = skillsDirectory()
  const target = contain(root, path.relative(root, path.resolve(rawPath)))
  if (target === null) throw new Error('技能路径不在技能目录内')
  let file = target
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) file = path.join(target, 'SKILL.md')
  return { path: file, content: fs.readFileSync(file, 'utf8') }
}

/** 删除一个技能（目录整目录删，文件删文件）。 */
export function deleteSkill(rawPath: string): void {
  const root = skillsDirectory()
  const target = contain(root, path.relative(root, path.resolve(rawPath)))
  if (target === null) throw new Error('技能路径不在技能目录内')
  fs.rmSync(target, { recursive: true, force: true })
}

/** 技能名 → 安全的目录名（保留中文，去掉路径分隔符与 Windows 保留字符）。 */
function sanitizeSkillName(name: string): string {
  return name
    .trim()
    .replace(/[\\/:*?"<>|\0]/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 64)
}

/**
 * 把一段 SKILL.md 正文写进技能目录（市场安装的落盘形态）。
 *
 * 与「导入文件夹」不同：这里直接写 `<root>/<name>/SKILL.md`，因此装完
 * 立刻出现在「本地技能」页，也会被 `SkillService.scanSkillsDir` 纳入会话。
 * 目标已存在时抛错，避免覆盖用户改过的技能。
 */
export function writeSkillMarkdown(
  name: string,
  markdown: string,
  options?: { replace?: boolean },
): SkillDirectoryEntry {
  const root = ensureRoot()
  const safe = sanitizeSkillName(name)
  if (safe.length === 0 || safe === '.' || safe === '..') throw new Error('技能名称不合法')
  const target = contain(root, safe)
  if (target === null) throw new Error('技能名称不合法')
  const file = path.join(target, 'SKILL.md')
  if (fs.existsSync(file) && options?.replace !== true) throw new Error(`技能「${name}」已存在`)
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(file, markdown, 'utf8')
  const fields = frontmatter(markdown)
  return {
    name: fields.name || safe,
    description: fields.description || '',
    source: 'directory',
    path: target,
  }
}

/**
 * 从一个本地文件夹导入（复制）到技能目录。
 *
 * 与 Agent Desktop 一致：只接受目录、要求内含 SKILL.md、目标已存在则跳过。
 */
export function importSkillDirectory(source: string): SkillImportResult {
  const root = ensureRoot()
  const name = path.basename(path.resolve(source))
  const target = contain(root, name)
  const result: SkillImportResult = { imported: [], skipped: [] }
  if (target === null) {
    result.skipped.push({ name, reason: 'unreadable' })
    return result
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(source)
  } catch {
    result.skipped.push({ name, reason: 'unreadable' })
    return result
  }
  if (!stat.isDirectory()) {
    result.skipped.push({ name, reason: 'not-a-directory' })
    return result
  }
  if (!fs.existsSync(path.join(source, 'SKILL.md'))) {
    result.skipped.push({ name, reason: 'missing-skill-md' })
    return result
  }
  if (fs.existsSync(target)) {
    result.skipped.push({ name, reason: 'exists' })
    return result
  }
  try {
    fs.cpSync(source, target, { recursive: true })
    result.imported.push(name)
  } catch {
    result.skipped.push({ name, reason: 'copy-failed' })
  }
  return result
}

/** 从 ZIP 文件导入：整包落到 `<root>/<zip 名>`。 */
export function importSkillZip(source: string): SkillImportResult {
  const root = ensureRoot()
  const name = path.basename(source).replace(/\.zip$/iu, '')
  const target = contain(root, name)
  const result: SkillImportResult = { imported: [], skipped: [] }
  if (target === null) {
    result.skipped.push({ name, reason: 'unzip-failed' })
    return result
  }
  if (fs.existsSync(target)) {
    result.skipped.push({ name, reason: 'exists' })
    return result
  }
  let staging: string | undefined
  try {
    const entries = unzip(fs.readFileSync(source))
    staging = fs.mkdtempSync(path.join(ensureDataDir(), 'skill-import-'))
    const stage = staging
    for (const [entryName, data] of Object.entries(entries)) {
      const normalized = entryName.replace(/\\/g, '/')
      if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
        throw new Error('unsafe zip entry')
      }
      const parts = normalized.split('/').filter(Boolean)
      if (parts.some((part) => part === '..' || part === '.')) continue
      if (parts.length === 0) continue
      const destination = path.join(stage, ...parts)
      if (normalized.endsWith('/')) {
        fs.mkdirSync(destination, { recursive: true })
        continue
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, data)
    }
    let skillRoot = stage
    if (!fs.existsSync(path.join(stage, 'SKILL.md'))) {
      const found = findSkillRoot(stage)
      if (found === null) {
        result.skipped.push({ name, reason: 'missing-skill-md' })
        return result
      }
      // zip 自带顶层包裹目录时剥掉它（`pack.zip` → `<root>/pack/`），与
      // Agent Desktop 同规则；skillRoot 直接落在 `<root>/<zip 名>`。
      skillRoot = found
    }
    fs.cpSync(skillRoot, target, { recursive: true })
    result.imported.push(name)
  } catch {
    result.skipped.push({ name, reason: 'unzip-failed' })
  } finally {
    if (staging !== undefined) fs.rmSync(staging, { recursive: true, force: true })
  }
  return result
}

// ------------------------------------------------------------------ ZIP 解包
/**
 * 最小 ZIP 读取：只支持 store(0) 与 deflate(8)，够技能包用。
 *
 * 不引第三方依赖（仓库里没有 unzip 库），也不 shell out 到 PowerShell：
 * 直接读 End Of Central Directory → Central Directory → 各 Local Header，
 * 用 `zlib.inflateRawSync` 解 deflate。条目名按 UTF-8 解释（flag bit 11）。
 */
export function unzip(buffer: Buffer): Record<string, Buffer> {
  const eocd = findEocd(buffer)
  if (eocd < 0) throw new Error('not a zip')
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const entries: Record<string, Buffer> = {}
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('bad central directory')
    }
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = readZipName(buffer.subarray(offset + 46, offset + 46 + nameLength))
    const data = readZipEntry(buffer, localOffset, method, compressedSize)
    if (data !== null) entries[name] = data
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** 从尾部找 EOCD 签名（注释最长 65535，倒扫最后 66KB 足够）。 */
function findEocd(buffer: Buffer): number {
  const start = Math.max(0, buffer.length - 66_000)
  for (let index = buffer.length - 22; index >= start; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) return index
  }
  return -1
}

function readZipName(raw: Buffer): string {
  // 中文名在 zip 里通常置了 flag bit 11（UTF-8）；未置位时也没有更好的解码器
  // 可用（不引第三方编码库），按 UTF-8 解释。
  return raw.toString('utf8')
}

function readZipEntry(buffer: Buffer, localOffset: number, method: number, compressedSize: number): Buffer | null {
  if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) return null
  const nameLength = buffer.readUInt16LE(localOffset + 26)
  const extraLength = buffer.readUInt16LE(localOffset + 28)
  const start = localOffset + 30 + nameLength + extraLength
  const compressed = buffer.subarray(start, start + compressedSize)
  if (method === 0) return Buffer.from(compressed)
  if (method === 8) return zlib.inflateRawSync(compressed)
  return null
}
