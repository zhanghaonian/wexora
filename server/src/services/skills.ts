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
import { createHash } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { listSkills, skillsDirectory, type SkillDirectoryEntry } from './skillDir.js'
import { findSkillMarketEntry } from './skillMarket.js'
import type { ResourceRegistry } from './resourceRegistry.js'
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
  /** P2-6：安装时的上游正文（三方合并的 base）。 */
  installedInstruction?: string
  /** P2-6：安装 / 更新时的内容哈希。 */
  contentHash?: string
  /** P2-6：上游版本。 */
  upstreamVersion?: string
  /** P2-6：本地是否改过（与 installedInstruction 比较）。 */
  localModified?: boolean
}

/** 框架 skill.list 的一行。 */
export interface SkillEntry {
  name: string
  description: string
  whenToUse?: string
  modelInvocable: boolean
}

/** 技能自带 allowed-tools 的解析结果（见 `SkillService.allowedToolsFor`）。 */
/** P1-8：Agent 预设的技能选择（include 优先 / exclude 次之 / allowedTools 限制工具面）。 */
export interface SkillPresetSelection {
  include?: string[]
  exclude?: string[]
  allowedTools?: string[]
}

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
  /** P3-2：资源回执台账（可选；由 index.ts 注入）。 */
  private resourceRegistry: ResourceRegistry | undefined

  setResourceRegistry(registry: ResourceRegistry): void {
    this.resourceRegistry = registry
  }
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
  allowedToolsFor(
    text: string,
    workspace?: string,
    selection?: SkillPresetSelection,
  ): SkillToolConstraint {
    const hits = this.selectFor(text, workspace, selection)
    return applyPresetToolSelection(this.constraintForHits(hits), selection?.allowedTools)
  }

  /** 取「全部命中技能都声明了工具」时的交集约束。 */
  private constraintForHits(hits: SkillRecord[]): SkillToolConstraint {
    const declared = hits
      .map((skill) => ({ name: skill.name, tools: skillToolSet(skill) ?? [] }))
      .filter((item) => item.tools.length > 0)
    const declaredHits = hits.filter((skill) => (skillToolSet(skill)?.length ?? 0) > 0)
    // 有技能没写 allowed_tools / permissions → 它不参与约束。
    if (declaredHits.length !== hits.length) {
      return { constrained: false, allowed: declared.flatMap((item) => item.tools), declared }
    }
    const sets = declaredHits.map((skill) => new Set((skillToolSet(skill) ?? []).map(normalizeToolName)))
    let intersection = [...(sets[0] ?? [])]
    for (const set of sets.slice(1)) intersection = intersection.filter((name) => set.has(name))
    if (intersection.length === 0) return { constrained: false, allowed: [], declared }
    return { constrained: true, allowed: intersection, declared }
  }


  // ------------------------------------------------------------------ 注入
  /** 把命中技能渲染成系统提示片段。 */
  /**
   * P1-8：预设选择规则
   *   - exclude 命中的技能直接不参与
   *   - include 非空时只保留命中的技能（未命中 include 的一律丢弃）
   *   - 两者都为空时按相关度排序取前 N 个
   */
  selectFor(text: string, workspace?: string, selection?: SkillPresetSelection): SkillRecord[] {
    const hits = this.resolveFor(text, workspace)
    if (selection === undefined) return hits
    const include = new Set((selection.include ?? []).map(selectionKey))
    const exclude = new Set((selection.exclude ?? []).map(selectionKey))
    const out = hits.filter((skill) => !skillAliases(skill).some((alias) => exclude.has(alias)))
    if (include.size > 0) {
      for (const skill of this.list(workspace)) {
        if (!skill.enabled) continue
        if (!skillAliases(skill).some((alias) => include.has(alias))) continue
        if (out.some((item) => item.id === skill.id)) continue
        out.push(skill)
      }
    }
    return out.filter((skill) => !skillAliases(skill).some((alias) => exclude.has(alias)))
  }

  buildPrompt(text: string, workspace?: string, selection?: SkillPresetSelection): string {
    const allHits = this.selectFor(text, workspace, selection)
    const hits = allHits.slice(0, MAX_PROMPT_SKILLS)
    // P1-13：没有触发词命中时，给模型一份紧凑的技能目录。之前只注入命中
    // 技能，模型根本不知道还有哪些技能可用（渐进式披露无从触发）。
    if (hits.length === 0) return this.buildCatalog(workspace)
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
    const suffix = allHits.length > MAX_PROMPT_SKILLS
      ? `\n\n（另有技能未展开，需要时用 skill 工具按名加载）`
      : ''
    return [
      '# 可用技能（命中本轮输入）',
      '下面只列摘要；需要完整步骤时调用 skill 工具按名加载正文。',
      '',
      ...blocks,
    ].join('\n\n') + suffix
  }

  /**
   * 全部已启用技能的紧凑目录（名称 + 一句话说明）。
   *
   * 没有触发词命中时注入，让模型知道「有哪些技能可以按需加载」。
   */
  buildCatalog(workspace?: string, limit = 20): string {
    const all = this.list(workspace).filter((skill) => skill.enabled)
    const skills = all.slice(0, limit)
    if (skills.length === 0) return ''
    const lines = [
      '# 可用技能目录',
      '下面列出全部已启用技能；需要完整步骤时调用 skill 工具按名加载正文。',
      '',
    ]
    for (const skill of skills) {
      lines.push(`- ${skill.name}：${skill.description.length > 0 ? skill.description : '（无说明）'}`)
    }
    if (all.length > limit) {
      lines.push(`（另有技能未展开，需要时用 skill 工具按名加载）`)
    }
    return lines.join('\n')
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
    // P2-6：从市场安装时记下上游正文 / 版本 / 哈希，供更新检查与三方合并。
    const market = findSkillMarketEntry(name)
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
      ...(market === undefined
        ? {}
        : {
            installedInstruction: market.instruction,
            contentHash: hashSkillText(market.instruction),
            upstreamVersion: market.version,
            localModified: false,
          }),
    }
    this.userSkills.push(record)
    this.persist()
    // P3-2：登记资源回执。
    this.resourceRegistry?.record({
      id: `skill:${record.id}`,
      kind: 'skill',
      version: record.version || '0.0.0',
      contentHash: hashSkillText(record.instruction),
      source: record.source,
    })
    return record
  }

  update(id: string, patch: Partial<Omit<SkillRecord, 'id' | 'source' | 'editable' | 'created_at'>>): SkillRecord {
    const record = this.userSkills.find((skill) => skill.id === id)
    if (record === undefined) throw new Error(`技能「${id}」不存在`)
    const next: SkillRecord = { ...record, ...patch, id: record.id, updated_at: Date.now() / 1000 }
    // P2-6：本地改了正文就标记 localModified，更新检查 / 三方合并据此提示。
    if (patch.instruction !== undefined && patch.instruction !== record.installedInstruction) {
      next.localModified = true
    }
    if (next.name.trim().length === 0) throw new Error('技能名称不能为空')
    next.triggers = dedupe(next.triggers)
    next.allowed_tools = dedupe(next.allowed_tools)
    next.tags = dedupe(next.tags)
    Object.assign(record, next)
    this.persist()
    this.resourceRegistry?.record({
      id: `skill:${record.id}`,
      kind: 'skill',
      version: record.version || '0.0.0',
      contentHash: hashSkillText(record.instruction),
      source: record.source,
      status: 'updated',
    })
    return record
  }

  remove(id: string): { removed: true } {
    const index = this.userSkills.findIndex((skill) => skill.id === id)
    if (index < 0) throw new Error(`技能「${id}」不存在`)
    this.userSkills.splice(index, 1)
    this.persist()
    this.resourceRegistry?.remove(`skill:${id}`)
    return { removed: true }
  }

  // ------------------------------------------------------------------ P6-09 技能管理增强

  /** 搜索 / 过滤技能（名称 / 描述 / 标签 / 分类 / 备注）。 */
  search(
    query: string,
    options?: { category?: string; tag?: string; source?: 'local' | 'user'; enabled?: boolean },
  ): { skills: SkillRecord[]; total: number } {
    const needle = String(query ?? '').trim().toLowerCase()
    const filtered = this.list().filter((skill) => {
      if (options?.enabled !== undefined && skill.enabled !== options.enabled) return false
      if (options?.source !== undefined && skill.source !== options.source) return false
      if (options?.category !== undefined && options.category.length > 0 && skill.category !== options.category) return false
      if (options?.tag !== undefined && options.tag.length > 0 && !skill.tags.includes(options.tag)) return false
      if (needle.length === 0) return true
      const haystack = `${skill.name} ${skill.description} ${skill.tags.join(' ')} ${skill.category} ${skill.note}`.toLowerCase()
      return haystack.includes(needle)
    })
    return { skills: filtered, total: filtered.length }
  }

  /** 启用 / 停用技能。 */
  setEnabled(id: string, enabled: boolean): SkillRecord {
    const record = this.userSkills.find((skill) => skill.id === id)
    if (record === undefined) throw new Error(`技能「${id}」不存在`)
    record.enabled = enabled
    record.updated_at = Date.now() / 1000
    this.persist()
    return record
  }

  /** 复制技能（新 id / 新名字）。 */
  duplicate(id: string, name?: string): SkillRecord {
    const source = this.userSkills.find((skill) => skill.id === id)
    if (source === undefined) throw new Error(`技能「${id}」不存在`)
    const nextName = (name ?? `${source.name}-copy`).trim()
    if (nextName.length === 0) throw new Error('技能名称不能为空')
    if (this.list().some((skill) => skill.name === nextName)) throw new Error(`技能「${nextName}」已存在`)
    const now = Date.now() / 1000
    const copy: SkillRecord = {
      ...source,
      id: `skill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: nextName,
      hit_count: 0,
      last_used_at: 0,
      created_at: now,
      updated_at: now,
    }
    this.userSkills.push(copy)
    this.persist()
    return copy
  }

  /** 导出为 SKILL.md。 */
  exportSkill(id: string): { markdown: string; filename: string } {
    const skill = this.list().find((item) => item.id === id)
    if (skill === undefined) throw new Error(`技能「${id}」不存在`)
    const lines = [
      '---',
      `name: ${skill.name}`,
      ...(skill.description.length > 0 ? [`description: ${skill.description}`] : []),
      ...(skill.triggers.length > 0 ? [`triggers: [${skill.triggers.join(', ')}]`] : []),
      ...(skill.allowed_tools.length > 0 ? [`allowed-tools: [${skill.allowed_tools.join(', ')}]`] : []),
      ...(skill.category.length > 0 ? [`category: ${skill.category}`] : []),
      ...(skill.tags.length > 0 ? [`tags: [${skill.tags.join(', ')}]`] : []),
      ...(skill.priority !== 0 ? [`priority: ${skill.priority}`] : []),
      ...(skill.version.length > 0 ? [`version: ${skill.version}`] : []),
      ...(skill.dependencies.length > 0 ? [`dependencies: [${skill.dependencies.join(', ')}]`] : []),
      ...(skill.permissions.length > 0 ? [`permissions: [${skill.permissions.join(', ')}]`] : []),
      '---',
      '',
      skill.instruction,
    ]
    return { markdown: lines.join('\n'), filename: `${skill.name}.md` }
  }

  /** 校验 SKILL.md 文本（不写盘）。 */
  validate(text: string): { ok: boolean; errors: string[]; parsed?: ParsedSkill } {
    try {
      const parsed = parseSkillMarkdown(text)
      const errors: string[] = []
      if (parsed.name.trim().length === 0) errors.push('缺少 name')
      if (parsed.description.trim().length === 0 && parsed.instruction.trim().length === 0) {
        errors.push('缺少 description 或正文')
      }
      return { ok: errors.length === 0, errors, ...(errors.length === 0 ? { parsed } : {}) }
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)] }
    }
  }

  /** 依赖校验：列出缺失的技能。 */
  validateDependencies(): { missing: Array<{ skill: string; dependency: string }> } {
    const names = new Set(this.list().map((skill) => skill.name))
    const missing: Array<{ skill: string; dependency: string }> = []
    for (const skill of this.list()) {
      for (const dependency of skill.dependencies) {
        if (!names.has(dependency)) missing.push({ skill: skill.name, dependency })
      }
    }
    return { missing }
  }

  // ------------------------------------------------------------------ P2-6 技能商店

  /** 检查更新：对比市场目录的版本 / 内容哈希。 */
  checkUpdates(): {
    updates: Array<{ id: string; name: string; installedVersion?: string; upstreamVersion: string; localModified: boolean }>
  } {
    const updates: Array<{ id: string; name: string; installedVersion?: string; upstreamVersion: string; localModified: boolean }> = []
    for (const skill of this.userSkills) {
      const entry = findSkillMarketEntry(skill.name)
      if (entry === undefined) continue
      const upstreamHash = hashSkillText(entry.instruction)
      if (skill.contentHash === upstreamHash) continue
      updates.push({
        id: skill.id,
        name: skill.name,
        ...(skill.upstreamVersion === undefined ? {} : { installedVersion: skill.upstreamVersion }),
        upstreamVersion: entry.version,
        localModified: skill.localModified === true,
      })
    }
    return { updates }
  }

  /**
   * 更新技能：三方合并（base = 安装时正文，ours = 本地，theirs = 上游）。
   * `strategy` 决定冲突怎么解：ours（保留本地）/ theirs（用上游）/ manual（手选）。
   */
  merge(
    id: string,
    strategy: 'ours' | 'theirs' | 'manual',
    manualText?: string,
  ): { skill: SkillRecord; conflicts: number } {
    const skill = this.userSkills.find((item) => item.id === id)
    if (skill === undefined) throw new Error(`技能「${id}」不存在`)
    const entry = findSkillMarketEntry(skill.name)
    if (entry === undefined) throw new Error(`技能市场里没有「${skill.name}」`)
    const base = skill.installedInstruction ?? entry.instruction
    const ours = skill.instruction
    const theirs = entry.instruction
    let merged = theirs
    let conflicts = 0
    if (strategy === 'ours') {
      merged = ours
    } else if (strategy === 'manual') {
      merged = String(manualText ?? ours)
    } else {
      const result = threeWayMerge(base, ours, theirs)
      merged = result.text
      conflicts = result.conflicts
    }
    skill.instruction = merged
    skill.installedInstruction = theirs
    skill.contentHash = hashSkillText(theirs)
    skill.upstreamVersion = entry.version
    skill.localModified = merged !== theirs
    skill.updated_at = Date.now() / 1000
    this.persist()
    return { skill, conflicts }
  }

  /** 回滚到安装时的上游正文。 */
  rollback(id: string): { skill: SkillRecord } {
    const skill = this.userSkills.find((item) => item.id === id)
    if (skill === undefined) throw new Error(`技能「${id}」不存在`)
    const entry = findSkillMarketEntry(skill.name)
    if (entry === undefined) throw new Error(`技能市场里没有「${skill.name}」`)
    skill.instruction = skill.installedInstruction ?? entry.instruction
    skill.contentHash = hashSkillText(entry.instruction)
    skill.localModified = false
    skill.updated_at = Date.now() / 1000
    this.persist()
    return { skill }
  }
}

/** P2-6：技能正文哈希（sha256 前 16 位）。 */
export function hashSkillText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * P2-6：行级三方合并。
 *
 * 规则：
 *   - ours === base → 取 theirs；
 *   - theirs === base → 取 ours；
 *   - ours === theirs → 取 ours；
 *   - 其余逐行比对，冲突处插入 `<<<<<<< / ======= / >>>>>>>` 标记。
 *
 * 不是 diff3 的完整实现，但能覆盖「上游改了一段、本地改了另一段」的常见
 * 场景；冲突时保留双方内容，交给用户手选。
 */
export function threeWayMerge(
  base: string,
  ours: string,
  theirs: string,
): { text: string; conflicts: number } {
  if (ours === base) return { text: theirs, conflicts: 0 }
  if (theirs === base) return { text: ours, conflicts: 0 }
  if (ours === theirs) return { text: ours, conflicts: 0 }
  const baseLines = base.split('\n')
  const oursLines = ours.split('\n')
  const theirsLines = theirs.split('\n')
  const max = Math.max(baseLines.length, oursLines.length, theirsLines.length)
  const out: string[] = []
  let conflicts = 0
  for (let index = 0; index < max; index += 1) {
    const b = baseLines[index]
    const o = oursLines[index]
    const t = theirsLines[index]
    if (o === t) {
      if (o !== undefined) out.push(o)
      continue
    }
    if (o === b) {
      if (t !== undefined) out.push(t)
      continue
    }
    if (t === b) {
      if (o !== undefined) out.push(o)
      continue
    }
    conflicts += 1
    out.push('<<<<<<< 本地')
    if (o !== undefined) out.push(o)
    out.push('=======')
    if (t !== undefined) out.push(t)
    out.push('>>>>>>> 上游')
  }
  return { text: out.join('\n'), conflicts }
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
  /** P6-09：扩展元数据（license / author / homepage / metadata）。 */
  license?: string
  author?: string
  homepage?: string
  metadata?: Record<string, string>
}

export class SkillParseError extends Error {}

const TRIGGER_KEYS = ['triggers', 'trigger']
const ALLOWED_TOOL_KEYS = ['allowed-tools', 'allowed_tools', 'allowed tools']
const TAG_KEYS = ['tags', 'tag', 'labels']
const VERSION_KEYS = ['version']
const DEPENDENCY_KEYS = ['dependencies', 'requires', 'depends']
const PERMISSION_KEYS = ['permissions', 'permission']

/**
 * P6-09：技能 permissions → 工具名。
 *
 * `permissions` 是能力类别（fs / net / shell / mcp），`allowed_tools` 是
 * 具体工具名。两者都写时取交集；只写一个时用它。
 */
const PERMISSION_TOOLS: Record<string, string[]> = {
  fs: ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'search_text'],
  net: ['web_fetch', 'web_search'],
  shell: ['run_command'],
  mcp: [],
}

/** 技能声明的工具集；没有声明返回 undefined（不约束）。 */
function skillToolSet(skill: SkillRecord): string[] | undefined {
  const fromPermissions =
    skill.permissions.length > 0
      ? [...new Set(skill.permissions.flatMap((permission) => PERMISSION_TOOLS[permission] ?? []))]
      : undefined
  if (skill.allowed_tools.length === 0) return fromPermissions
  if (fromPermissions === undefined) return [...skill.allowed_tools]
  const allowed = new Set(skill.allowed_tools.map(normalizeToolName))
  return fromPermissions.filter((tool) => allowed.has(normalizeToolName(tool)))
}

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
  /** 当前正在累积的键（列表 / 嵌套 map）。 */
  let currentKey: string | undefined
  /** 当前嵌套 map 的键（`metadata:` 这类）。 */
  let mapKey: string | undefined
  for (const raw of lines.slice(1, end)) {
    if (raw.trim().length === 0 || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const stripped = raw.trim()
    // 缩进的 `key: value` 属于上一个空值键的嵌套 map。
    if (indent > 0 && mapKey !== undefined) {
      const colon = stripped.indexOf(':')
      if (colon >= 0) {
        const bucket = meta[mapKey]
        if (bucket !== null && typeof bucket === 'object' && !Array.isArray(bucket)) {
          ;(bucket as Record<string, string>)[stripped.slice(0, colon).trim()] = unquote(stripped.slice(colon + 1))
        }
        continue
      }
    }
    if (stripped.startsWith('- ')) {
      if (currentKey === undefined) continue
      // 空值键先建成对象（可能是嵌套 map）；遇到列表项就升级成数组。
      if (!Array.isArray(meta[currentKey])) meta[currentKey] = []
      ;(meta[currentKey] as unknown[]).push(unquote(stripped.slice(2)))
      continue
    }
    const colon = stripped.indexOf(':')
    mapKey = undefined
    if (colon < 0) {
      currentKey = undefined
      continue
    }
    currentKey = stripped.slice(0, colon).trim().toLowerCase()
    const value = stripped.slice(colon + 1).trim()
    if (value.length === 0) {
      meta[currentKey] = {}
      mapKey = currentKey
    } else {
      meta[currentKey] = parseValue(value)
    }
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
    ...(asScalar(meta.license).length > 0 ? { license: asScalar(meta.license) } : {}),
    ...(asScalar(meta.author).length > 0 ? { author: asScalar(meta.author) } : {}),
    ...(asScalar(meta.homepage).length > 0 ? { homepage: asScalar(meta.homepage) } : {}),
    ...(meta.metadata !== null && typeof meta.metadata === 'object' && !Array.isArray(meta.metadata)
      ? {
          metadata: Object.fromEntries(
            Object.entries(meta.metadata as Record<string, unknown>)
              .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
              .map(([key, value]) => [key, value]),
          ),
        }
      : {}),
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

function selectionKey(value: string): string {
  return value.trim().toLowerCase()
}

function skillAliases(skill: SkillRecord): string[] {
  return [skill.id, skill.name, path.basename(skill.path, SKILL_FILE), path.basename(path.dirname(skill.path))]
    .map(selectionKey)
    .filter((value) => value.length > 0)
}

function applyPresetToolSelection(
  base: SkillToolConstraint,
  allowedTools?: string[],
): SkillToolConstraint {
  if (allowedTools === undefined || allowedTools.length === 0) return base
  const wanted = new Set(allowedTools.map(normalizeToolName))
  if (!base.constrained) return { constrained: true, allowed: [...wanted], declared: base.declared }
  return { constrained: true, allowed: base.allowed.filter((name) => wanted.has(name)), declared: base.declared }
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
