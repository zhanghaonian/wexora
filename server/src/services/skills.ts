/**
 * skill 域：可复用做法 / 规范的扫描、命中与注入。
 *
 * 三个来源（与 alpha 的 skills/filesystem.py + store/catalog.py、框架的
 * dsh-skill / dsh-skill-filesystem 对齐）：
 *   - 用户技能：`data/skills.json`，可增删改；
 *   - 本地技能：`<workspace>/.alpha/skills/<slug>/SKILL.md`，只读，按
 *     `(SKILL.md mtime_ns, size)` 逐文件缓存。
 *
 * 命中语义：`triggers` 为空 = 常驻注入；非空 = 本轮输入命中任一触发词才注入。
 * 排序语义（alpha 的 store/catalog.py 同构）：`priority` 降序 → `hit_count`
 * 降序 → `last_used_at` 降序 → 名字。也就是说「常用技能排前面」，而每轮注入
 * 都会刷新 `hit_count` / `last_used_at`，形成正反馈。
 *
 * 注入内容进系统提示（buildPrompt），不让所有技能每轮都撑爆上下文。
 * 技能自带的 `allowed-tools` 不在这里生效，而是通过 `allowedToolsFor` 交给
 * 工具面（index.ts 接线），约束「本轮 LLM 能看到/能调哪些工具」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { listSkills, skillsDirectory, type SkillDirectoryEntry } from './skillDir.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface SkillRecord {
  id: string
  name: string
  description: string
  triggers: string[]
  instruction: string
  allowed_tools: string[]
  enabled: boolean
  priority: number
  note: string
  category: string
  tags: string[]
  /** 版本 / 依赖 / 权限声明（P6-10 / P6-15）。 */
  version: string
  dependencies: string[]
  permissions: string[]
  hit_count: number
  /** 最近一次命中的时刻（秒）；0 = 从未命中。 */
  last_used_at: number
  /** local = 目录只读；user = 可编辑。 */
  source: 'local' | 'user'
  path: string
  editable: boolean
  created_at: number
  updated_at: number
}

/** 框架 skill.list 的一行。 */
export interface SkillEntry {
  name: string
  description: string
  whenToUse?: string
  modelInvocable: boolean
}

/** 技能自带 allowed-tools 的解析结果（见 `SkillService.allowedToolsFor`）。 */
export interface SkillToolConstraint {
  /**
   * 命中技能里，各技能的 allowed_tools 是否都非空。
   * 只有「全部非空」时才产生约束；任一个技能没写 = 不约束工具面。
   */
  constrained: boolean
  /** 允许的工具名集合（已去重、已归一化大小写）。 */
  allowed: string[]
  /** 各命中技能声明的并集来源（诊断用）。 */
  declared: Array<{ name: string; tools: string[] }>
}

/** 框架 `skill` 工具的输入。 */
export interface SkillLoadArgs {
  name: string
}

/** 框架 `skill` 工具的返回（与 dsh-tool-skill 的 execute 同形）。 */
export interface SkillLoadResult {
  id: string
  name: string
  source: 'local' | 'user'
  path: string
  content: string
  allowed_tools: string[]
  hit_count: number
  last_used_at: number
}

const SKILLS_DIR = '.alpha/skills'
const SKILL_FILE = 'SKILL.md'
/** 常驻技能（无触发词）最多注入多少条，避免系统提示被无限撑大。 */
const MAX_PROMPT_SKILLS = 8
/** 单条技能正文注入上限（字符），超了截断并标注。 */
const MAX_INSTRUCTION_CHARS = 20_000

/** 一个工作区的一份本地技能缓存桶。 */
interface SkillCacheBucket {
  files: Map<string, { mtime: number; size: number; skill: SkillRecord }>
  errors: Array<{ path: string; error: string }>
}

export class SkillService {
  private readonly file = path.join(ensureDataDir(), 'skills.json')
  private userSkills: SkillRecord[] = []
  /**
   * 本地技能按工作区分桶，桶内再按 SKILL.md 的 `(mtime_ns, size)` 逐文件缓存。
   *
   * 旧实现只存一份 `{ dirMtime, skills }`：目录 mtime 不随文件内容变化，
   * 保存 SKILL.md 后「刷新了还是旧内容」；换个会话切到另一个工作区也会
   * 互相覆盖。改成按文件指纹后，改文件 / 删文件 / 换工作区都能正确失效。
   */
  private readonly localCache = new Map<string, SkillCacheBucket>()
  /** 上次扫描跳过的坏文件（`skill.rescan` 的诊断输出）。 */
  private scanErrors: Array<{ path: string; error: string }> = []
  /**
   * 全局技能目录 `<dataDir>/skills` 的条目缓存（按 path 的 mtime + size 逐文件
   * 失效）。这一目录由「MCP 与技能」页导入，条目形态与 Agent Desktop 的
   * `listSkills` 一致：`<name>/SKILL.md` 或平铺的 `<name>.md`。
   */
  private dirCache = new Map<string, { mtime: number; size: number; skill: SkillRecord }>()

  constructor() {
    this.loadStore()
  }

  private loadStore(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { skills?: SkillRecord[] }
      this.userSkills = (parsed.skills ?? []).map(migrateRecord)
    } catch {
      this.userSkills = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ skills: this.userSkills }), 'skills')
  }

  // ------------------------------------------------------------------ 扫描
  /** 扫描工作区里的本地技能（文件指纹未变则用缓存）。 */
  scanWorkspace(workspace: string | undefined): SkillRecord[] {
    const skills = this.scanWorkspaceDetailed(workspace)
    return [...skills].sort(SKILL_ORDER)
  }

  /**
   * 扫描并回传坏文件诊断。与 `scanWorkspace` 共用同一份缓存：
   * 命中缓存时 `errors` 回放上一次真实扫描的结果（缓存桶里存着它）。
   */
  scanWorkspaceDetailed(workspace: string | undefined): SkillRecord[] {
    if (workspace === undefined || workspace.length === 0) return []
    const dir = path.join(workspace, SKILLS_DIR)
    let entries: string[] = []
    try {
      entries = fs.readdirSync(dir)
    } catch {
      // 目录不存在 / 不可读：清掉这个工作区的缓存，避免删掉目录后还留着旧技能。
      this.localCache.delete(dir)
      this.scanErrors = []
      return []
    }

    let bucket = this.localCache.get(dir)
    if (bucket === undefined) {
      bucket = { files: new Map(), errors: [] }
      this.localCache.set(dir, bucket)
    }

    const next = new Map<string, { mtime: number; size: number; skill: SkillRecord }>()
    const errors: Array<{ path: string; error: string }> = []
    for (const slug of [...entries].sort()) {
      const skillFile = path.join(dir, slug, SKILL_FILE)
      // SKILL.md 可能是个目录 / 符号链接：只认常规文件。
      const probe = path.join(dir, slug)
      try {
        if (!fs.statSync(probe).isDirectory()) continue
      } catch {
        continue
      }
      let stat: fs.Stats
      try {
        stat = fs.statSync(skillFile)
      } catch {
        // 目录没了 / 不是文件：它自己会离开缓存桶。
        continue
      }
      const fingerprint = { mtime: stat.mtimeMs, size: stat.size }
      const cached = bucket.files.get(skillFile)
      if (cached !== undefined && cached.mtime === fingerprint.mtime && cached.size === fingerprint.size) {
        next.set(skillFile, cached)
        continue
      }
      let text: string
      try {
        // 与 alpha 一致：utf-8-sig 吃掉 BOM，坏字节用替换符而不是抛错。
        text = fs.readFileSync(skillFile, 'utf8')
      } catch (error) {
        errors.push({ path: skillFile, error: error instanceof Error ? error.message : String(error) })
        continue
      }
      let parsed: ReturnType<typeof parseSkillMarkdown>
      try {
        parsed = parseSkillMarkdown(text)
      } catch (error) {
        errors.push({ path: skillFile, error: error instanceof Error ? error.message : String(error) })
        continue
      }
      const record = toRecord(parsed, slug, skillFile, stat)
      if (record.name.length === 0) {
        errors.push({ path: skillFile, error: 'frontmatter 缺少 name，且目录名也为空' })
        continue
      }
      next.set(skillFile, { ...fingerprint, skill: record })
    }

    bucket.files = next
    bucket.errors = errors
    this.scanErrors = errors
    return [...next.values()].map((item) => item.skill)
  }

  /** 上一次扫描里被跳过的文件（路径 + 原因）。 */
  scanDiagnostics(): { errors: Array<{ path: string; error: string }> } {
    return { errors: [...this.scanErrors] }
  }

  /** 强制重读（绕过文件指纹缓存）。 */
  rescan(workspace: string | undefined): { skills: SkillRecord[]; errors: Array<{ path: string; error: string }> } {
    if (workspace !== undefined && workspace.length > 0) {
      this.localCache.delete(path.join(workspace, SKILLS_DIR))
    } else {
      this.localCache.clear()
    }
    const skills = this.scanWorkspaceDetailed(workspace)
    return { skills: [...skills].sort(SKILL_ORDER), errors: [...this.scanErrors] }
  }

  // ------------------------------------------------------------------ 列表
  list(workspace?: string): SkillRecord[] {
    // 三来源按「用户 → 工作区 → 全局目录」的优先级同名去重：显式调用的
    // `load()` 用 find 取第一个，不去重会注入错技能；用户可编辑的优先保留。
    const seen = new Set<string>()
    const merged: SkillRecord[] = []
    for (const skill of [...this.userSkills, ...this.scanWorkspace(workspace), ...this.scanSkillsDir()]) {
      if (seen.has(skill.name)) continue
      seen.add(skill.name)
      merged.push(skill)
    }
    return merged.sort(SKILL_ORDER)
  }

  /**
   * 扫描全局技能目录 `<dataDir>/skills`（「MCP 与技能」页的本地技能）。
   *
   * 与工作区本地技能同构：按文件指纹缓存，改 / 删 / 导入后自动失效。
   * 目录形态读 `<name>/SKILL.md`，平铺形态读 `<name>.md`；解析失败或缺少
   * name 的条目直接跳过（与 `scanWorkspaceDetailed` 的容错一致）。
   */
  scanSkillsDir(): SkillRecord[] {
    const root = skillsDirectory()
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      this.dirCache.clear()
      return []
    }
    const wanted = new Set<string>()
    const out: SkillRecord[] = []
    for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
      const isDirectory = entry.isDirectory()
      const isFlatFile = entry.isFile() && entry.name.endsWith('.md')
      if (!isDirectory && !isFlatFile) continue
      const skillFile = isDirectory ? path.join(root, entry.name, SKILL_FILE) : path.join(root, entry.name)
      let stat: fs.Stats
      try {
        stat = fs.statSync(skillFile)
      } catch {
        continue
      }
      wanted.add(skillFile)
      const cached = this.dirCache.get(skillFile)
      if (cached !== undefined && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
        out.push(cached.skill)
        continue
      }
      let text: string
      try {
        text = fs.readFileSync(skillFile, 'utf8')
      } catch {
        continue
      }
      let parsed: ReturnType<typeof parseSkillMarkdown>
      try {
        parsed = parseSkillMarkdown(text)
      } catch {
        continue
      }
      const name = parsed.name || (isDirectory ? entry.name : entry.name.replace(/\.md$/u, ''))
      if (name.length === 0) continue
      const now = stat.mtimeMs / 1000
      const record: SkillRecord = {
        id: `dir:${path.relative(root, skillFile)}`,
        name,
        description: parsed.description,
        triggers: parsed.triggers,
        instruction: parsed.instruction,
        allowed_tools: parsed.allowed_tools,
        enabled: parsed.enabled,
        priority: parsed.priority,
        note: parsed.note,
        category: parsed.category,
        tags: parsed.tags,
        version: parsed.version,
        dependencies: parsed.dependencies,
        permissions: parsed.permissions,
        hit_count: 0,
        last_used_at: 0,
        source: 'local',
        path: skillFile,
        editable: false,
        created_at: now,
        updated_at: now,
      }
      this.dirCache.set(skillFile, { mtime: stat.mtimeMs, size: stat.size, skill: record })
      out.push(record)
    }
    // 目录里删掉的条目要离开缓存，否则删了还留技能。
    for (const key of [...this.dirCache.keys()]) {
      if (!wanted.has(key)) this.dirCache.delete(key)
    }
    return out
  }

  /** 「MCP 与技能」页的目录清单（不含工作区技能）。 */
  listDirectorySkills(): SkillDirectoryEntry[] {
    return listSkills()
  }

  /** 框架 skill.list：与会话相关的模型可用技能。 */
  listForSession(workspace?: string): { skills: SkillEntry[] } {
    const skills = this.list(workspace).filter((skill) => skill.enabled)
    return {
      skills: skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.triggers.length > 0 ? { whenToUse: `触发词：${skill.triggers.join(' / ')}` } : {}),
        modelInvocable: true,
      })),
    }
  }

  // ------------------------------------------------------------------ 命中
  /** 命中技能：空触发词常驻，否则本轮输入命中任一触发词。 */
  resolveFor(text: string, workspace?: string): SkillRecord[] {
    return this.list(workspace).filter((skill) => skill.enabled && matches(skill, text))
  }

  /**
   * 解析「本轮用户显式调用技能」（框架的 `skill` 工具 / 用户手势）。
   *
   * 与 `resolveFor` 分开：显式调用会立刻刷新 `hit_count` / `last_used_at`，
   * 而每轮常驻注入不写库（否则只是打开会话就会把常驻技能刷到最高）。
   * 命中统计只对用户技能有意义 —— 目录技能每次扫描都是新对象，写了也丢。
   */
  load(input: string | SkillLoadArgs, workspace?: string): SkillLoadResult {
    const wanted = typeof input === 'string' ? input : input?.name ?? ''
    const skill = this.list(workspace).find((item) => item.name === wanted || item.id === wanted)
    if (skill === undefined) throw new Error(`未找到技能：${wanted}`)
    if (!skill.enabled) throw new Error(`技能「${skill.name}」已停用`)
    this.recordHit(skill.id)
    return {
      id: skill.id,
      name: skill.name,
      source: skill.source,
      path: skill.path,
      content: skill.instruction || skill.description,
      allowed_tools: [...skill.allowed_tools],
      hit_count: skill.hit_count,
      last_used_at: skill.last_used_at,
    }
  }

  /** 刷新一条技能的命中统计（用户技能落库；目录技能只改进内存对象）。 */
  recordHit(id: string): { hit_count: number; last_used_at: number } {
    const now = Date.now() / 1000
    const user = this.userSkills.find((skill) => skill.id === id)
    if (user !== undefined) {
      user.hit_count += 1
      user.last_used_at = now
      this.persist()
      return { hit_count: user.hit_count, last_used_at: user.last_used_at }
    }
    for (const bucket of this.localCache.values()) {
      for (const item of bucket.files.values()) {
        if (item.skill.id !== id) continue
        item.skill.hit_count += 1
        item.skill.last_used_at = now
        return { hit_count: item.skill.hit_count, last_used_at: item.skill.last_used_at }
      }
    }
    // 全局技能目录（UI 导入的技能）在 dirCache：旧实现漏了这里，导致显式
    // load() 一个导入技能时抛「未找到技能」，命中统计也没被刷新。
    for (const item of this.dirCache.values()) {
      if (item.skill.id !== id) continue
      item.skill.hit_count += 1
      item.skill.last_used_at = now
      return { hit_count: item.skill.hit_count, last_used_at: item.skill.last_used_at }
    }
    throw new Error(`未找到技能：${id}`)
  }

  /**
   * 本轮命中技能对工具面的约束。
   *
   * 规则（明确、可预测，见接口注释）：
   *   - 没有任何命中技能 → `{ constrained: false }`（工具面不收缩）；
   *   - 命中技能里**每一条**都写了 allowed_tools → 取交集：写得更少的那条
   *     说了算；
   *   - 只要有一条没写（= 这条技能对工具面没有意见）→ 不约束。
   *     α/真宿主里 allowed-tools 是技能自己的「我只需要这些工具」，不是
   *     「禁止别的工具」；一条没写的技能显然不反对其余工具。
   *   - 交集为空 → 不约束（宁可放开，也不要把工具面清空让模型无从下手）。
   *
   * 注意 `resolveFor` 会返回**所有**命中技能（含未写的），所以判断依据是
   * 全部命中，而不是「写了 allowed_tools 的那部分」。
   */
  allowedToolsFor(text: string, workspace?: string): SkillToolConstraint {
    const hits = this.resolveFor(text, workspace)
    if (hits.length === 0) return { constrained: false, allowed: [], declared: [] }
    const declared = hits
      .filter((skill) => skill.allowed_tools.length > 0)
      .map((skill) => ({ name: skill.name, tools: [...skill.allowed_tools] }))
    const declaredHits = hits.filter((skill) => skill.allowed_tools.length > 0)
    // 有技能没写 allowed_tools → 它不参与约束。
    if (declaredHits.length !== hits.length) return { constrained: false, allowed: [], declared }
    const sets = declaredHits.map((skill) => new Set(skill.allowed_tools.map(normalizeToolName)))
    let intersection = [...sets[0]!]
    for (const set of sets.slice(1)) intersection = intersection.filter((name) => set.has(name))
    if (intersection.length === 0) return { constrained: false, allowed: [], declared }
    return { constrained: true, allowed: intersection, declared }
  }

  // ------------------------------------------------------------------ 注入
  /** 把命中技能渲染成系统提示片段。 */
  buildPrompt(text: string, workspace?: string): string {
    const hits = this.resolveFor(text, workspace).slice(0, MAX_PROMPT_SKILLS)
    if (hits.length === 0) return ''
    // 渐进式披露（P6-09）：系统提示只放摘要，正文由模型按需调用 `skill` 工具加载。
    const blocks = hits.map((skill) => {
      const head = [`名称：${skill.name}`]
      if (skill.description.length > 0) head.push(`说明：${skill.description}`)
      if (skill.triggers.length > 0) head.push(`触发词：${skill.triggers.join(' / ')}`)
      if (skill.allowed_tools.length > 0) head.push(`可用工具：${skill.allowed_tools.join(', ')}`)
      if (skill.version.length > 0) head.push(`版本：${skill.version}`)
      if (skill.dependencies.length > 0) head.push(`依赖：${skill.dependencies.join(', ')}`)
      return [`## 技能：${skill.name}`, head.join('\n')].join('\n')
    })
    const suffix = this.resolveFor(text, workspace).length > MAX_PROMPT_SKILLS
      ? `\n\n（另有技能未展开，需要时用 skill 工具按名加载）`
      : ''
    return [
      '# 可用技能（命中本轮输入）',
      '下面只列摘要；需要完整步骤时调用 skill 工具按名加载正文。',
      '',
      ...blocks,
    ].join('\n\n') + suffix
  }

  /** 技能热更新（P6-14）：监听全局技能目录，变化时清缓存。 */
  private watcher: fs.FSWatcher | undefined

  startWatcher(): void {
    if (this.watcher !== undefined) return
    const dir = skillsDirectory()
    try {
      fs.mkdirSync(dir, { recursive: true })
      this.watcher = fs.watch(dir, { persistent: false, recursive: true }, () => {
        this.dirCache.clear()
        this.scanErrors = []
      })
      this.watcher.on('error', () => {
        this.watcher?.close()
        this.watcher = undefined
      })
    } catch (error) {
      console.warn('[wexora-server] 技能目录监听失败：', error)
    }
  }

  stopWatcher(): void {
    this.watcher?.close()
    this.watcher = undefined
  }

  /** 技能使用统计（P6-13）。 */
  stats(): {
    total: number
    bySource: Record<string, number>
    totalHits: number
    avgHits: number
    top: Array<{ name: string; hit_count: number; last_used_at: number }>
  } {
    const all = this.list()
    const bySource: Record<string, number> = {}
    let totalHits = 0
    for (const skill of all) {
      bySource[skill.source] = (bySource[skill.source] ?? 0) + 1
      totalHits += skill.hit_count
    }
    return {
      total: all.length,
      bySource,
      totalHits,
      avgHits: all.length === 0 ? 0 : Math.round((totalHits / all.length) * 100) / 100,
      top: [...all]
        .sort((a, b) => b.hit_count - a.hit_count || b.last_used_at - a.last_used_at)
        .slice(0, 10)
        .map((skill) => ({ name: skill.name, hit_count: skill.hit_count, last_used_at: skill.last_used_at })),
    }
  }

  // ------------------------------------------------------------------ 增删改
  create(input: { name: string; description?: string; triggers?: string[]; instruction?: string; allowed_tools?: string[]; category?: string; tags?: string[]; note?: string; priority?: number; version?: string; dependencies?: string[]; permissions?: string[] }): SkillRecord {
    const name = input.name.trim()
    if (name.length === 0) throw new Error('技能名称不能为空')
    // 全来源查重：工作区 / 全局目录里已有同名技能时再建一个，list() 的
    // 去重会让用户新建的那条被静默丢弃。
    if (this.list().some((skill) => skill.name === name)) throw new Error(`技能「${name}」已存在`)
    const now = Date.now() / 1000
    const record: SkillRecord = {
      id: `skill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      description: input.description ?? '',
      triggers: dedupe(input.triggers ?? []),
      instruction: input.instruction ?? '',
      allowed_tools: dedupe(input.allowed_tools ?? []),
      enabled: true,
      priority: input.priority ?? 0,
      note: input.note ?? '',
      category: input.category ?? '',
      tags: dedupe(input.tags ?? []),
      version: input.version ?? '',
      dependencies: dedupe(input.dependencies ?? []),
      permissions: dedupe(input.permissions ?? []),
      hit_count: 0,
      last_used_at: 0,
      source: 'user',
      path: '',
      editable: true,
      created_at: now,
      updated_at: now,
    }
    this.userSkills.push(record)
    this.persist()
    return record
  }

  update(id: string, patch: Partial<Omit<SkillRecord, 'id' | 'source' | 'editable' | 'created_at'>>): SkillRecord {
    const record = this.userSkills.find((skill) => skill.id === id)
    if (record === undefined) throw new Error(`技能「${id}」不存在`)
    const next: SkillRecord = { ...record, ...patch, id: record.id, updated_at: Date.now() / 1000 }
    if (next.name.trim().length === 0) throw new Error('技能名称不能为空')
    next.triggers = dedupe(next.triggers)
    next.allowed_tools = dedupe(next.allowed_tools)
    next.tags = dedupe(next.tags)
    Object.assign(record, next)
    this.persist()
    return record
  }

  remove(id: string): { removed: true } {
    const index = this.userSkills.findIndex((skill) => skill.id === id)
    if (index < 0) throw new Error(`技能「${id}」不存在`)
    this.userSkills.splice(index, 1)
    this.persist()
    return { removed: true }
  }
}

// ------------------------------------------------------------------ 排序
/**
 * 排序键：priority ↓ → hit_count ↓ → last_used_at ↓ → name。
 *
 * `hit_count` / `last_used_at` 让「越用越靠前」；两者都为 0 的新技能退化成
 * 纯 priority + 名字序，结果稳定（同输入多次调用顺序一致，便于测试与缓存）。
 */
function SKILL_ORDER(a: SkillRecord, b: SkillRecord): number {
  if (b.priority !== a.priority) return b.priority - a.priority
  if (b.hit_count !== a.hit_count) return b.hit_count - a.hit_count
  if (b.last_used_at !== a.last_used_at) return b.last_used_at - a.last_used_at
  return a.name.localeCompare(b.name, 'zh-Hans-CN')
}

/** 老数据里没有 last_used_at / 数组字段可能缺失，统一补齐。 */
function migrateRecord(record: SkillRecord): SkillRecord {
  return {
    ...record,
    triggers: Array.isArray(record.triggers) ? record.triggers : [],
    allowed_tools: Array.isArray(record.allowed_tools) ? record.allowed_tools : [],
    tags: Array.isArray(record.tags) ? record.tags : [],
    version: typeof record.version === 'string' ? record.version : '',
    dependencies: Array.isArray(record.dependencies) ? record.dependencies : [],
    permissions: Array.isArray(record.permissions) ? record.permissions : [],
    hit_count: Number.isFinite(record.hit_count) ? record.hit_count : 0,
    last_used_at: Number.isFinite(record.last_used_at) ? record.last_used_at : 0,
    ...(record.enabled === undefined ? { enabled: true } : {}),
  }
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase()
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (value.length === 0 || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

// ------------------------------------------------------------------ 解析
export interface ParsedSkill {
  name: string
  description: string
  triggers: string[]
  instruction: string
  allowed_tools: string[]
  category: string
  tags: string[]
  priority: number
  note: string
  enabled: boolean
  version: string
  dependencies: string[]
  permissions: string[]
}

export class SkillParseError extends Error {}

const TRIGGER_KEYS = ['triggers', 'trigger']
const ALLOWED_TOOL_KEYS = ['allowed-tools', 'allowed_tools', 'allowed tools']
const TAG_KEYS = ['tags', 'tag', 'labels']
const VERSION_KEYS = ['version']
const DEPENDENCY_KEYS = ['dependencies', 'requires', 'depends']
const PERMISSION_KEYS = ['permissions', 'permission']

/**
 * 解析 SKILL.md（frontmatter + 正文）。
 *
 * 与 alpha 的 `split_frontmatter` 对齐：
 *   - 开头不是 `---` → 纯 Markdown 技能（正文即 instruction）；
 *   - 有开头 `---` 但没闭合 → 抛 `SkillParseError`。静默当正文会把整段
 *     YAML 注进系统提示，宁可跳过这一个技能。
 */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const lines = (text ?? '').replace(/^﻿/, '').split('\n')
  if (lines.length === 0 || lines[0].trim() !== '---') {
    return {
      name: '',
      description: '',
      triggers: [],
      instruction: (text ?? '').trim(),
      allowed_tools: [],
      category: '',
      tags: [],
      priority: 0,
      note: '',
      enabled: true,
      version: '',
      dependencies: [],
      permissions: [],
    }
  }
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) throw new SkillParseError('frontmatter 没有闭合（缺少第二个 ---）')

  const meta: Record<string, unknown> = {}
  let currentKey: string | undefined
  for (const raw of lines.slice(1, end)) {
    const stripped = raw.trim()
    if (stripped.length === 0 || stripped.startsWith('#')) continue
    if (stripped.startsWith('- ') && currentKey !== undefined) {
      const bucket = meta[currentKey]
      if (!Array.isArray(bucket)) meta[currentKey] = []
      ;(meta[currentKey] as unknown[]).push(unquote(stripped.slice(2)))
      continue
    }
    const colon = stripped.indexOf(':')
    if (colon < 0) continue
    const key = stripped.slice(0, colon).trim().toLowerCase()
    currentKey = key
    const value = stripped.slice(colon + 1).trim()
    meta[key] = value.length > 0 ? parseValue(value) : []
  }
  const body = lines.slice(end + 1).join('\n').trim()
  const triggers = dedupe(flatMap(TRIGGER_KEYS.map((key) => asList(meta[key]))))
  const allowed = dedupe(flatMap(ALLOWED_TOOL_KEYS.map((key) => asList(meta[key]))))
  const tags = dedupe(flatMap(TAG_KEYS.map((key) => asList(meta[key]))))
  const name = asScalar(meta.name)
  if (body.trim().length === 0 && asScalar(meta.description).length === 0) {
    throw new SkillParseError('SKILL.md 既没有正文也没有 description')
  }
  return {
    name,
    description: asScalar(meta.description),
    triggers,
    instruction: body,
    allowed_tools: allowed,
    category: asScalar(meta.category),
    tags,
    priority: asInt(meta.priority),
    note: asScalar(meta.note),
    enabled: asBool(meta.enabled, true),
    version: VERSION_KEYS.map((key) => asScalar(meta[key])).find((value) => value.length > 0) ?? '',
    dependencies: dedupe(flatMap(DEPENDENCY_KEYS.map((key) => asList(meta[key])))),
    permissions: dedupe(flatMap(PERMISSION_KEYS.map((key) => asList(meta[key])))),
  }
}

function toRecord(parsed: ParsedSkill, slug: string, skillFile: string, stat: fs.Stats): SkillRecord {
  const now = stat.mtimeMs / 1000
  return {
    id: `local:${slug}`,
    name: parsed.name || slug,
    description: parsed.description,
    triggers: parsed.triggers,
    instruction: parsed.instruction,
    allowed_tools: parsed.allowed_tools,
    enabled: parsed.enabled,
    priority: parsed.priority,
    note: parsed.note,
    category: parsed.category,
    tags: parsed.tags,
    version: parsed.version,
    dependencies: parsed.dependencies,
    permissions: parsed.permissions,
    hit_count: 0,
    last_used_at: 0,
    source: 'local',
    path: skillFile,
    editable: false,
    created_at: now,
    updated_at: now,
  }
}

function matches(skill: SkillRecord, text: string): boolean {
  if (skill.triggers.length === 0) return true
  const lowered = (text ?? '').toLowerCase()
  return skill.triggers.some((trigger) => trigger.toLowerCase().length > 0 && lowered.includes(trigger.toLowerCase()))
}

function flatMap(values: string[][]): string[] {
  return values.reduce((acc, item) => acc.concat(item), [])
}

function unquote(value: string): string {
  const text = value.trim()
  if (text.length >= 2 && text[0] === text[text.length - 1] && (text[0] === '"' || text[0] === "'")) {
    return text.slice(1, -1)
  }
  return text
}

function parseValue(value: string): unknown {
  const text = value.trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return inner.split(',').map((part) => unquote(part))
  }
  return unquote(text)
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter((item) => item.length > 0)
  if (typeof value === 'string' && value.trim().length > 0) return [value.trim()]
  return []
}

function asScalar(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]).trim() : ''
  return String(value ?? '').trim()
}

function asInt(value: unknown): number {
  const parsed = Number.parseInt(asScalar(value), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function asBool(value: unknown, fallback: boolean): boolean {
  const text = asScalar(value).toLowerCase()
  if (text.length === 0) return fallback
  return !['false', '0', 'no', 'off'].includes(text)
}
