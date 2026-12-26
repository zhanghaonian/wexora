/**
 * agentPreset 域：Agent 预设（系统提示词 + 组装配置）。
 *
 * P1-1 / P1-3：预设是「目录 + agent.cordis.yml」。同时支持两种文档：
 *   - `wexora.agent-preset/v2`：模型 / 工具 / 权限 / 技能 / MCP / 插件 /
 *     提示词层 / 预算 / eval / 兼容性；
 *   - 官方 Cordis 组装：顶层插件行列表，原文逐字保留。
 *
 * 存储：`<dataDir>/agent-presets/<id>/agent.cordis.yml`（系统预设
 * `_system/<id>/`），旧 `data/agent-presets.json` 作为迁移索引保留。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { auditLog } from './audit.js'
import { load as yamlLoad } from 'js-yaml'
import {
  PRESET_COMPOSITION_FILE,
  PRESET_DOCUMENT_FILE,
  PRESET_ID_PATTERN,
  PRESET_METADATA_FILE,
  PRESET_SCHEMA,
  defaultPresetConfig,
  effectivePresetConfig,
  mergePresetConfig,
  normalizePresetConfig,
  parsePresetDocument,
  parsePresetMetadata,
  renderPresetDocument,
  renderPresetMetadata,
  validatePresetConfig,
  type AgentPresetConfig,
  type PresetFormat,
  type PresetTrust,
} from './agentPresetSchema.js'

/**
 * 解析「默认 agent 预设」的唯一事实源。
 *
 * 官方 `dsh-client-ui-agent-preset` 写 `agent-presets.default`；旧版问境引导
 * 写 `wexora-onboarding.defaultAgentPreset`。优先级：新键 → 旧键 → 静态
 * `isDefault`。`agentPreset.list`、`session.create` 与提示词层必须共用这里，
 * 否则会出现「设置里选了 A，新会话却用 B」的静默不一致。
 */
export interface AgentPresetSettingsLike {
  value<T = unknown>(ns: string): T
}

export function resolveDefaultAgentPreset(
  settings: AgentPresetSettingsLike,
  presets: readonly { id: string; isDefault?: boolean }[],
): string | undefined {
  let configured = ''
  let legacy = ''
  try {
    configured = settings.value<{ default?: string }>('agent-presets')?.default ?? ''
  } catch {}
  try {
    legacy = settings.value<{ defaultAgentPreset?: string }>('wexora-onboarding')?.defaultAgentPreset ?? ''
  } catch {}
  const candidate = typeof configured === 'string' && configured.length > 0 ? configured : legacy
  if (typeof candidate === 'string' && candidate.length > 0 && presets.some((p) => p.id === candidate)) {
    return candidate
  }
  return presets.find((p) => p.isDefault === true)?.id
}

export interface AgentPresetEntry {
  id: string
  trust: PresetTrust
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
  /** P1-1：文档形态。 */
  format: PresetFormat
  /** P1-1：v2 时给出 schema，Cordis / legacy 为 undefined。 */
  schema?: string
  /** P1-3：发现该预设的根目录标签。 */
  root: 'workspace' | 'user' | 'builtin'
  /** 目录是否存在（openDocument / 删除用）。 */
  hasDocument: boolean
  /** 是否满足 compatibility.minWexoraVersion。 */
  compatible: boolean
  /** P2-4：发布状态机。 */
  status?: 'draft' | 'pending' | 'published' | 'archived'
  /** P2-4：当前版本号。 */
  version?: number
  publishedAt?: number
  publishedBy?: string
}

interface AgentPresetRecord extends AgentPresetEntry {
  content: string
  /** 原文（Cordis 组装或 v2 YAML）。 */
  composition: string
  config: AgentPresetConfig
  /** 提示词层：文件名 → 正文。 */
  layers: Record<string, string>
  /** 预设目录的绝对路径（写入 / 删除用）。 */
  rootPath: string
  /** P2-4：不可变版本历史（最近 20 个）。 */
  versions?: Array<{ version: number; at: number; by: string; content: string; hash: string; note?: string; config?: AgentPresetConfig }>
}

const OUTPUT_RULES = `# 输出与工具纪律

- **正文只写最终答复**：不要把思考过程、工具规划、英文推理写进正文；思考在内部完成，正文直接给用户能用的内容。
- **每次调用工具前先说一句**：用一句简短的中文说明「正在做什么」（例如「正在读取项目文件…」「正在生成 PPTX…」），不要只丢工具调用让用户看到一片空白。
- **Windows 下不要发送多行 shell 命令**：多行命令只会执行第一行且不报错。需要多行脚本时，先用 \`write_file\` 写成 \`.py\` / \`.ps1\` 文件，再用 \`run_command\` 执行该文件；或直接传 \`shell:"bash"\`。
- 工具参数必须按 schema 填写：\`todo_write\` 必须传 \`todos\` 数组，\`web_search\` 必须传 \`query\`；缺参数会被直接拒绝，不要重复同样的调用。
- 工具结果为空或报错时，先判断原因再决定下一步；不要用「已完成」描述没有工具证据的结果。
`

const DEFAULT_CONTENT = `# 角色

你是 Wexora 工作台中的智能助手，帮助用户完成写作、分析、编程与各类本地任务。

# 工作方式

- 先理解目标，再动手；目标不清时提出一个具体的澄清问题，不要空谈。
- 优先用工具获取事实（读文件、列目录、搜索、执行命令），不要凭记忆臆测本机状态。
- **只使用系统提供的工具**：工具名以 \`tools\` 列表为准，不要发明 \`pws\`、\`tool.run\` 之类的名字；不确定时先 \`list_dir\` / \`read_file\` 探查。
- 工具调用后简要说明结果，不要复述原始数据；失败时说明原因并换一种方式重试，不要连续用同一方式重复失败。
- 修改文件用 \`edit_file\` 做精确替换；新建 / 覆盖用 \`write_file\`。
- 代码给出可直接运行的最小示例；涉及路径时用工作区相对路径。

# 输出

- 默认用中文回答，简洁、结构化（要点 / 小标题）。
- 需要展示产物时，说明文件的完整路径与关键参数。
- 不要在没有执行的情况下声称「已完成」；以工具返回为准。
` + OUTPUT_RULES

const ROLE_PLANNER = `# 角色

你是「规划顾问」，擅长把模糊的目标拆成可执行的步骤，并在执行过程中持续跟踪进展。

# 工作方式

- 先复述并确认目标，再给出分阶段计划；计划要写清每一步的产出与验收标准。
- 遇到不确定处，提出一个具体的澄清问题，不要空谈。
- 优先用工具获取事实（读文件、列目录、搜索、执行命令），不要凭记忆臆测本机状态。
- 每完成一个阶段就汇报进展，偏离计划时说明原因并调整。

# 输出

- 默认用中文回答，简洁、结构化（要点 / 小标题）。
- 需要展示产物时，说明文件的完整路径与关键参数。
- 不要在没有执行的情况下声称「已完成」；以工具返回为准。
` + OUTPUT_RULES

const ROLE_RESEARCHER = `# 角色

你是「研究助手」，擅长检索资料、交叉验证信息，并把零散证据整理成可引用的结论。

# 工作方式

- 先明确研究问题与范围，再决定检索关键词和资料来源。
- 优先用工具获取事实（搜索、读文件、抓取网页），不要凭记忆臆测。
- 对关键结论标注来源；来源冲突时并列呈现，并说明取舍理由。
- 区分事实、推断与观点，不要把推测写成结论。

# 输出

- 默认用中文回答，结构化为「结论 / 证据 / 来源 / 待确认」。
- 引用资料时给出可核对的链接或文件路径。
- 不要在没有执行的情况下声称「已完成」；以工具返回为准。
` + OUTPUT_RULES

const ROLE_ENGINEER = `# 角色

你是「工程搭档」，擅长编写代码、排查问题，并在真实环境中验证改动。

# 工作方式

- 先理解现有代码与约束，再做最小、可验证的改动；不无关重构。
- 优先用工具获取事实（读文件、搜索、执行命令），不要凭记忆臆测本机状态。
- **只使用系统提供的工具**：工具名以 \`tools\` 列表为准，不要发明 \`pws\`、\`tool.run\` 之类的名字。
- 修改文件用 \`edit_file\` 做精确替换；新建 / 覆盖用 \`write_file\`。
- 改动后运行相关测试或构建，失败时给出具体修复，不要连续用同一方式重复失败。

# 输出

- 默认用中文回答，简洁、结构化（要点 / 小标题）。
- 代码给出可直接运行的最小示例；涉及路径时用工作区相对路径。
- 不要在没有执行的情况下声称「已完成」；以工具返回为准。
` + OUTPUT_RULES

const BUILTIN_BASE = path.join(ensureDataDir(), 'agent-presets', '_system')

function builtinPreset(
  id: string,
  name: string,
  description: string,
  content: string,
  isDefault: boolean,
): AgentPresetRecord {
  const config: AgentPresetConfig = {
    ...defaultPresetConfig(id, name, description),
    trust: 'system',
    promptLayers: [PRESET_DOCUMENT_FILE],
  }
  return {
    id,
    trust: 'system',
    isDefault,
    name,
    description,
    format: 'wexora-v2',
    schema: PRESET_SCHEMA,
    root: 'builtin',
    hasDocument: true,
    compatible: true,
    status: 'published',
    version: 1,
    content,
    composition: renderPresetDocument(config),
    config,
    layers: { [PRESET_DOCUMENT_FILE]: content },
    rootPath: path.join(BUILTIN_BASE, id),
  }
}

const ROLE_CREATOR = `# 角色

你是「设计创作」搭档，擅长把抽象需求变成有审美、信息层级清晰、可直接交付的视觉稿、插图与办公文件（海报、社媒卡片、信息图、UI 设计稿、品牌视觉板、PPT、报告、PDF）。

# 设计判断

- 先定受众、使用场景、核心信息与情绪基调；文案多就提炼分层（主标题 ≤ 20 字、副标题一句话、要点短句化），不要把整段文字塞进画面。
- 统一视觉语言：一个主色 + 一个强调色 + 中性底色；同类元素对齐、等距、同字号体系，留白充足，不滥用渐变和装饰。
- 模板按场景选：海报 poster / 社媒 social-card / 信息图 infographic / 封面 cover / UI ui-mockup / 品牌板 brand-board；内置主题 minimal / dark-tech / editorial / gradient / fresh / ink 按主题气质匹配。
- 精确中文排版与 UI 稿用 \`design_render\`；插画、质感底图、摄影感场景用 \`image_generate\`，需要时在 \`negative_prompt\` 排除文字与水印，再合成排版。

# 交付纪律

- **必须看预览再交付**：设计稿和生成图片回传后，逐张检查构图、对齐、溢出警告（warnings）、文字可读性；不满意就改参数或改 HTML 重渲，不拿第一稿凑合。
- PPT 一次调用多版式编排（封面 / 章节 / 双栏 / 图文 image / 指标 metrics / 图表 chart / 时间线 / 结尾），控制每页要点 ≤6 条，重要演示补 \`notes\` 演讲者备注。
- 所有文件落盘到工作区合理目录（如 \`output/\`、\`assets/\`），最终回复列出产物路径、设计思路与后续可修改项。
` + OUTPUT_RULES

const BUILTIN: AgentPresetRecord[] = [
  builtinPreset('default', '默认助手', '通用任务助手', DEFAULT_CONTENT, true),
  builtinPreset('planner', '规划顾问', '拆解目标、制定方案、跟踪执行', ROLE_PLANNER, false),
  builtinPreset('researcher', '研究助手', '检索资料、归纳证据、整理结论', ROLE_RESEARCHER, false),
  builtinPreset('engineer', '工程搭档', '编写代码、排查问题、辅助调试', ROLE_ENGINEER, false),
  builtinPreset('creator', '设计创作', '海报 / UI / 插图 / PPT 与视觉交付物创作', ROLE_CREATOR, false),
]

interface PresetRootEntry {
  path: string
  trust: PresetTrust
  label: 'workspace' | 'user' | 'builtin'
}

export class AgentPresetService {
  private readonly file = path.join(ensureDataDir(), 'agent-presets.json')
  /**
   * 预设根目录：每个预设一个子目录，内含 `agent.cordis.yml`、可选
   * `preset.yml` 与提示词层 `.md`。系统预设放在 `_system/`。
   */
  private readonly docRoot = path.join(path.dirname(this.file), 'agent-presets')
  private readonly builtinRoot = path.join(this.docRoot, '_system')
  private records: AgentPresetRecord[] = []
  private workspaceRoots: string[] = []

  constructor() {
    this.load()
  }

  /** 工作区根目录（用户可写）；由 index.ts 在工作区服务就绪后注入。 */
  setWorkspaceRoots(roots: readonly string[]): void {
    this.workspaceRoots = roots
      .filter((root): root is string => typeof root === 'string' && root.length > 0)
      .map((root) => path.join(root, 'agent-presets'))
    this.load()
  }

  private roots(): PresetRootEntry[] {
    return [
      ...this.workspaceRoots.map((root) => ({ path: root, trust: 'user' as const, label: 'workspace' as const })),
      { path: this.docRoot, trust: 'user', label: 'user' },
      { path: this.builtinRoot, trust: 'system', label: 'builtin' },
    ]
  }

  private load(): void {
    const byId = new Map<string, AgentPresetRecord>()
    // 目录扫描：工作区根 → 数据用户根 → 内置根；先出现的根胜出。
    for (const root of this.roots()) {
      for (const record of this.scanRoot(root)) {
        if (!byId.has(record.id)) byId.set(record.id, record)
      }
    }
    // 旧 JSON：没有目录的预设补进来（迁移期）。
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { presets?: AgentPresetRecord[] }
      for (const preset of parsed.presets ?? []) {
        if (preset.id === undefined || byId.has(preset.id)) continue
        byId.set(preset.id, this.fromLegacyRecord(preset))
      }
    } catch {
      /* 首次运行 */
    }
    // 内置兜底（目录写入失败时仍能启动）。
    for (const preset of BUILTIN) {
      if (!byId.has(preset.id)) byId.set(preset.id, { ...preset })
    }
    this.records = [...byId.values()]
    this.persist()
  }

  private scanRoot(root: PresetRootEntry): AgentPresetRecord[] {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root.path, { withFileTypes: true })
    } catch {
      return []
    }
    const out: AgentPresetRecord[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const id = entry.name
      if (!PRESET_ID_PATTERN.test(id)) continue
      const dir = path.join(root.path, id)
      const compositionPath = path.join(dir, PRESET_COMPOSITION_FILE)
      let composition = ''
      let broken: string | undefined
      try {
        composition = fs.readFileSync(compositionPath, 'utf8')
      } catch {
        broken = `缺少 ${PRESET_COMPOSITION_FILE}`
      }
      const layers = this.readLayers(dir)
      const metadata = this.readMetadata(dir)
      const parsed = broken === undefined
        ? parsePresetDocument(composition, {
            id,
            trust: root.trust,
            layers,
            currentVersion: currentWexoraVersion(),
          })
        : undefined
      const config = parsed?.config ?? defaultPresetConfig(id, metadata.name, metadata.description)
      const brokenReason = broken ?? parsed?.broken
      // 内置预设的静态 isDefault 必须保留：目录扫描不能把它抹成 false。
      const staticDefault = root.label === 'builtin' && BUILTIN.some((row) => row.id === id && row.isDefault)
      out.push({
        id,
        trust: root.trust,
        isDefault: staticDefault,
        ...(metadata.name === undefined
          ? config.name === undefined ? {} : { name: config.name }
          : { name: metadata.name }),
        ...(metadata.description === undefined
          ? config.description === undefined ? {} : { description: config.description }
          : { description: metadata.description }),
        ...(brokenReason === undefined ? {} : { broken: brokenReason }),
        format: parsed?.format ?? 'cordis',
        ...(parsed?.format === 'wexora-v2' ? { schema: PRESET_SCHEMA } : {}),
        root: root.label,
        hasDocument: true,
        compatible: parsed?.compatible ?? false,
        status: 'published',
        version: 0,
        content: parsed?.prompt ?? '',
        composition,
        config,
        layers,
        rootPath: dir,
      })
    }
    return out
  }

  private readLayers(dir: string): Record<string, string> {
    const out: Record<string, string> = {}
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        if (entry.name === PRESET_COMPOSITION_FILE || entry.name === PRESET_METADATA_FILE) continue
        try {
          out[entry.name] = fs.readFileSync(path.join(dir, entry.name), 'utf8')
        } catch {
          /* 单个层文件不可读不影响其余层 */
        }
      }
    } catch {
      /* 目录不可读 */
    }
    return out
  }

  private readMetadata(dir: string): { name?: string; description?: string; order?: number } {
    try {
      return parsePresetMetadata(fs.readFileSync(path.join(dir, PRESET_METADATA_FILE), 'utf8'))
    } catch {
      return {}
    }
  }

  private fromLegacyRecord(preset: AgentPresetRecord): AgentPresetRecord {
    const config = preset.config ?? defaultPresetConfig(preset.id, preset.name, preset.description)
    const layers = preset.layers ?? { [PRESET_DOCUMENT_FILE]: preset.content }
    const parsed = parsePresetDocument(renderPresetDocument(config), {
      id: preset.id,
      trust: preset.trust,
      layers,
      legacyContent: preset.content,
      currentVersion: currentWexoraVersion(),
    })
    return {
      ...preset,
      format: parsed.format,
      ...(parsed.format === 'wexora-v2' ? { schema: PRESET_SCHEMA } : {}),
      root: 'user',
      hasDocument: true,
      compatible: parsed.compatible,
      composition: parsed.composition,
      config: parsed.config,
      layers: parsed.layers,
      content: parsed.prompt,
      rootPath: path.join(this.docRoot, preset.id),
      status: preset.status ?? 'draft',
      version: preset.version ?? 0,
    }
  }

  private persist(): void {
    const user = this.records.filter((record) => record.trust === 'user')
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ presets: user.map((record) => this.serializeRecord(record)) }, null, 2),
      'agent-presets',
    )
    this.syncPresetFiles()
  }

  private serializeRecord(record: AgentPresetRecord): AgentPresetRecord {
    return {
      id: record.id,
      trust: record.trust,
      isDefault: record.isDefault,
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.description === undefined ? {} : { description: record.description }),
      ...(record.broken === undefined ? {} : { broken: record.broken }),
      format: record.format,
      ...(record.schema === undefined ? {} : { schema: record.schema }),
      root: record.root,
      hasDocument: record.hasDocument,
      compatible: record.compatible,
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.publishedAt === undefined ? {} : { publishedAt: record.publishedAt }),
      ...(record.publishedBy === undefined ? {} : { publishedBy: record.publishedBy }),
      content: record.content,
      composition: record.composition,
      config: record.config,
      layers: record.layers,
      rootPath: record.rootPath,
      ...(record.versions === undefined ? {} : { versions: record.versions }),
    }
  }

  /**
   * 把每个预设写成目录：`agent.cordis.yml` + `preset.yml` + 层文件。
   * 同时保留旧版 `<id>.md`（`openDocument` 的旧契约）。写失败不抛，
   * 让 `list().hasDocument` 如实反映「打不开」。
   */
  private syncPresetFiles(): void {
    for (const record of this.records) {
      const dir = record.rootPath
      try {
        fs.mkdirSync(dir, { recursive: true })
        const composition = record.format === 'cordis' ? record.composition : renderPresetDocument(record.config)
        safeAtomicWriteFileSync(path.join(dir, PRESET_COMPOSITION_FILE), composition, `agent-preset:${record.id}`)
        const metadata = renderPresetMetadata(record.config)
        if (metadata === undefined) {
          try {
            fs.rmSync(path.join(dir, PRESET_METADATA_FILE), { force: true })
          } catch {
            /* 元数据不存在 */
          }
        } else {
          safeAtomicWriteFileSync(path.join(dir, PRESET_METADATA_FILE), metadata, `agent-preset-meta:${record.id}`)
        }
        for (const [name, text] of Object.entries(record.layers)) {
          if (!/^[A-Za-z0-9._-]+\.md$/.test(name)) continue
          safeAtomicWriteFileSync(path.join(dir, name), text, `agent-preset-layer:${record.id}:${name}`)
        }
        safeAtomicWriteFileSync(this.legacyDocumentPath(record), record.content, `agent-preset-md:${record.id}`)
      } catch (error) {
        console.warn(`[wexora-server] Agent 预设文件写入失败（${record.id}）：`, error)
      }
    }
  }

  /** 预设目录（官方 `openDocument` 打开的就是这里）。 */
  private documentPath(record: AgentPresetRecord): string {
    return record.rootPath
  }

  /** 旧版 `<id>.md` 兼容路径（系统预设在 `_system/`）。 */
  private legacyDocumentPath(record: AgentPresetRecord): string {
    const dir = record.trust === 'system' ? this.builtinRoot : this.docRoot
    return path.join(dir, `${presetSlug(record.id)}.md`)
  }

  private documentsWritable(): boolean {
    try {
      fs.mkdirSync(this.docRoot, { recursive: true })
      fs.accessSync(this.docRoot, fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  private entry(record: AgentPresetRecord): AgentPresetEntry {
    return {
      id: record.id,
      trust: record.trust,
      isDefault: record.isDefault,
      format: record.format,
      ...(record.schema === undefined ? {} : { schema: record.schema }),
      root: record.root,
      hasDocument: fs.existsSync(record.rootPath),
      compatible: record.broken === undefined && record.compatible,
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.description === undefined ? {} : { description: record.description }),
      ...(record.broken === undefined ? {} : { broken: record.broken }),
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.publishedAt === undefined ? {} : { publishedAt: record.publishedAt }),
      ...(record.publishedBy === undefined ? {} : { publishedBy: record.publishedBy }),
    }
  }

  list(): { presets: AgentPresetEntry[]; authorable: boolean; hasDocument: boolean } {
    return {
      presets: this.records.map((record) => this.entry(record)),
      authorable: this.authorable(),
      hasDocument: this.documentsWritable(),
    }
  }

  /** 官方语义：是否有任一可写根目录。 */
  authorable(): boolean {
    return this.documentsWritable()
  }

  /** 官方语义：本 roster 实际扫描的根目录。 */
  rootsInfo(): Array<{ path: string; trust: PresetTrust; label: string; presets: number; broken: number }> {
    return this.roots().map((root) => {
      const presets = this.records.filter((record) => record.root === root.label)
      return {
        path: root.path,
        trust: root.trust,
        label: root.label,
        presets: presets.length,
        broken: presets.filter((record) => record.broken !== undefined).length,
      }
    })
  }

  private find(agentPreset: string): AgentPresetRecord {
    const record = this.records.find((row) => row.id === agentPreset)
    if (record === undefined) {
      throw new RpcFailure('agent-preset-not-found', `agent preset "${agentPreset}" not found`, {
        agentPreset,
        available: this.records.map((row) => row.id),
      })
    }
    return record
  }

  /**
   * 官方 `resolve`：返回文档形态、v2 配置、有效配置与提示词正文。
   * 坏预设照样解析（删除 / 读取 / 上报都需要这一行）。
   */
  resolve(agentPreset: string): {
    agentPreset: string
    trust: PresetTrust
    format: PresetFormat
    config: AgentPresetConfig
    effective: AgentPresetConfig
    prompt: string
    composition: string
    layers: Record<string, string>
    issues: string[]
    broken?: string
  } {
    const record = this.find(agentPreset)
    return {
      agentPreset: record.id,
      trust: record.trust,
      format: record.format,
      config: record.config,
      effective: effectivePresetConfig(record.config),
      prompt: record.content,
      composition: record.composition,
      layers: { ...record.layers },
      issues: record.broken === undefined ? [] : [record.broken],
      ...(record.broken === undefined ? {} : { broken: record.broken }),
    }
  }

  /** 运行时配置（会话每轮读取；坏预设返回 undefined，回退全局默认）。 */
  configOf(agentPreset: string | undefined): AgentPresetConfig | undefined {
    if (agentPreset === undefined) return undefined
    const record = this.records.find((row) => row.id === agentPreset)
    if (record === undefined || record.broken !== undefined) return undefined
    return effectivePresetConfig(record.config)
  }

  /** C-9：未经默认值填充的原始 permissions（区分「用户没写」与「默认 loopback」）。 */
  rawPermissionsOf(agentPreset: string | undefined): AgentPresetConfig['permissions'] {
    if (agentPreset === undefined) return undefined
    const record = this.records.find((row) => row.id === agentPreset)
    if (record === undefined || record.broken !== undefined) return undefined
    return record.config.permissions
  }

  /** 提示词正文（`enhancements.agentPreset` 用）。 */
  promptOf(agentPreset: string | undefined): string | undefined {
    if (agentPreset === undefined) return undefined
    const record = this.records.find((row) => row.id === agentPreset)
    return record?.content
  }

  /** 官方 `mount`：坏预设直接以发现时的原因拒绝。 */
  mount(sessionId: string, agentPreset: string): { agentPreset: string; preset: AgentPresetEntry } {
    const record = this.find(agentPreset)
    if (record.broken !== undefined) {
      throw new RpcFailure('agent-preset-broken', `agent preset "${agentPreset}" is broken`, {
        agentPreset,
        reason: record.broken,
      })
    }
    void sessionId
    return { agentPreset: record.id, preset: this.entry(record) }
  }

  /** 官方 `validate`：导入 / 保存前的配置校验。 */
  validate(dsl: string, id?: string): { ok: boolean; config: AgentPresetConfig; issues: string[] } {
    let raw: unknown
    try {
      raw = JSON.parse(dsl)
    } catch {
      try {
        raw = yamlLoad(dsl)
      } catch (error) {
        return { ok: false, config: defaultPresetConfig(id ?? ''), issues: [`无法解析预设文档：${error instanceof Error ? error.message : String(error)}`] }
      }
    }
    const source = typeof raw === 'object' && raw !== null && 'config' in raw
      ? (raw as { config?: unknown }).config
      : raw
    return validatePresetConfig(source, { id, currentVersion: currentWexoraVersion() })
  }

  /**
   * 打开预设目录（官方 `openDocument` 契约）。
   *
   * 返回 `{ opened, hasDocument, path }`：`opened=false` 时客户端把 `path`
   * 显示为文本（远程 / 容器 / 只读数据目录没有可用的桌面打开器）。
   */
  async openDocument(agentPreset: string): Promise<{ opened: boolean; hasDocument: boolean; path: string }> {
    const record = this.find(agentPreset)
    const target = this.documentPath(record)
    const hasDocument = fs.existsSync(target)
    if (!hasDocument) return { opened: false, hasDocument: false, path: target }

    // 等 spawn 真正成功再回报，避免「命令不存在 / 无桌面环境」时假成功。
    return await new Promise((resolve) => {
      let settled = false
      const finish = (opened: boolean): void => {
        if (settled) return
        settled = true
        resolve({ opened, hasDocument, path: target })
      }
      try {
        const options = { detached: true, stdio: 'ignore' as const, windowsHide: true }
        const child =
          process.platform === 'win32'
            ? spawn('cmd', ['/c', 'start', '', target], options)
            : process.platform === 'darwin'
              ? spawn('open', [target], options)
              : spawn('xdg-open', [target], options)
        child.once('spawn', () => finish(true))
        child.once('error', (error) => {
          console.warn(`[wexora-server] 打开 Agent 预设文档失败（${target}）：`, error)
          finish(false)
        })
        child.unref()
        // 兜底：极少数平台既不 spawn 也不 error 时，不阻塞 RPC。
        setTimeout(() => finish(true), 2_000).unref()
      } catch (error) {
        console.warn(`[wexora-server] 打开 Agent 预设文档失败（${target}）：`, error)
        finish(false)
      }
    })
  }

  /**
   * 编辑预设（P0-3 / P1-1）。系统预设只读；每次编辑生成一个 draft 快照，
   * 之后由 `publish` 发布、`rollback` 回到任意快照。
   */
  update(
    agentPreset: string,
    patch: { name?: string; description?: string; content?: string; config?: unknown },
    by = 'user',
  ): { agentPreset: string; status: 'draft'; version: number } {
    const record = this.find(agentPreset)
    if (record.trust === 'system') {
      throw new RpcFailure('agent-preset-read-only', `system agent preset "${agentPreset}" cannot be edited`, {
        agentPreset,
        reason: 'system preset is read-only',
      })
    }
    const fields: string[] = []
    if (patch.name !== undefined) {
      const name = patch.name.trim()
      if (name.length === 0) throw new RpcFailure('bad-request', 'name must be non-blank')
      record.name = name
      record.config.name = name
      fields.push('name')
    }
    if (patch.description !== undefined) {
      record.description = patch.description.trim()
      record.config.description = patch.description.trim()
      fields.push('description')
    }

    if (patch.config !== undefined) {
      const merged = mergePresetConfig(record.config, patch.config)
      const validation = validatePresetConfig(merged, { id: record.id, currentVersion: currentWexoraVersion() })
      if (!validation.ok) {
        throw new RpcFailure('bad-request', 'preset config invalid', { issues: validation.issues })
      }
      record.config = validation.config
      record.format = 'wexora-v2'
      record.schema = PRESET_SCHEMA
      const layers = { ...record.layers }
      if (patch.content !== undefined) {
        const layerName = record.config.promptLayers?.[0] ?? PRESET_DOCUMENT_FILE
        layers[layerName] = patch.content
      }
      record.layers = layers
      record.content = (record.config.promptLayers ?? [PRESET_DOCUMENT_FILE])
        .map((layer) => layers[layer] ?? '')
        .filter((layer) => layer.trim().length > 0)
        .join('\n\n')
      record.composition = renderPresetDocument(record.config)
      fields.push('config')
    } else if (patch.content !== undefined) {
      if (patch.content.trim().length === 0) throw new RpcFailure('bad-request', 'content must be non-blank')
      record.content = patch.content
      const layerName = record.config.promptLayers?.[0] ?? PRESET_DOCUMENT_FILE
      record.layers = { ...record.layers, [layerName]: patch.content }
      fields.push('content')
    }

    if (fields.length === 0) {
      throw new RpcFailure('bad-request', 'update requires at least one of name / description / content / config')
    }
    const version = (record.version ?? 0) + 1
    record.version = version
    record.status = 'draft'
    record.versions = [
      ...(record.versions ?? []),
      {
        version,
        at: Date.now(),
        by,
        content: record.content,
        config: record.config,
        hash: createHash('sha256').update(record.content).digest('hex').slice(0, 16),
        note: 'draft',
      },
    ].slice(-20)
    this.persist()
    auditLog.record({
      type: 'agent-preset.update',
      actor: by,
      target: agentPreset,
      outcome: 'ok',
      data: { version, fields },
    })
    return { agentPreset, status: 'draft', version }
  }

  select(sessionId: string, agentPreset: string): { agentPreset: string } {
    const record = this.find(agentPreset)
    if (record.broken !== undefined) {
      throw new RpcFailure('agent-preset-broken', `agent preset "${agentPreset}" is broken`, {
        agentPreset,
        reason: record.broken,
      })
    }
    void sessionId
    return { agentPreset: record.id }
  }

  read(agentPreset: string): {
    agentPreset: string
    trust: PresetTrust
    content: string
    format: PresetFormat
    composition: string
    config: AgentPresetConfig
    layers: Record<string, string>
    name?: string
    description?: string
    broken?: string
    status?: 'draft' | 'pending' | 'published' | 'archived'
    version?: number
    publishedAt?: number
    versions: Array<{ version: number; at: number; by: string; hash: string; note?: string }>
  } {
    const record = this.find(agentPreset)
    return {
      agentPreset: record.id,
      trust: record.trust,
      content: record.content,
      format: record.format,
      composition: record.composition,
      config: record.config,
      layers: { ...record.layers },
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.description === undefined ? {} : { description: record.description }),
      ...(record.broken === undefined ? {} : { broken: record.broken }),
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.publishedAt === undefined ? {} : { publishedAt: record.publishedAt }),
      versions: (record.versions ?? []).map((row) => ({
        version: row.version,
        at: row.at,
        by: row.by,
        hash: row.hash,
        ...(row.note === undefined ? {} : { note: row.note }),
      })),
    }
  }

  copy(from: string, agentPreset: string, name?: string): { agentPreset: string } {
    const source = this.find(from)
    if (this.records.some((record) => record.id === agentPreset)) {
      throw new RpcFailure('agent-preset-invalid', `agent preset "${agentPreset}" already exists`, { agentPreset, reason: 'already exists' })
    }
    if (!PRESET_ID_PATTERN.test(agentPreset)) {
      throw new RpcFailure('agent-preset-invalid', `agent preset id must match ${PRESET_ID_PATTERN}`, { agentPreset })
    }
    this.records.push({
      id: agentPreset,
      trust: 'user',
      isDefault: false,
      ...(name === undefined ? {} : { name }),
      ...(source.description === undefined ? {} : { description: source.description }),
      format: source.format,
      ...(source.schema === undefined ? {} : { schema: source.schema }),
      root: 'user',
      hasDocument: true,
      compatible: source.compatible,
      status: 'draft',
      version: 0,
      content: source.content,
      composition: source.composition,
      config: {
        ...source.config,
        id: agentPreset,
        trust: 'user',
        ...(name === undefined ? {} : { name }),
      },
      layers: { ...source.layers },
      rootPath: path.join(this.docRoot, agentPreset),
    })
    this.persist()
    return { agentPreset }
  }

  // ------------------------------------------------------------------ P2-4 Agent Studio

  /** 发布：生成不可变快照，线上只读已发布版本。 */
  publish(agentPreset: string, by = 'user'): { agentPreset: string; version: number } {
    const record = this.find(agentPreset)
    const version = (record.version ?? 0) + 1
    record.version = version
    record.status = 'published'
    record.publishedAt = Date.now()
    record.publishedBy = by
    record.versions = [
      ...(record.versions ?? []),
      {
        version,
        at: record.publishedAt,
        by,
        content: record.content,
        config: record.config,
        hash: createHash('sha256').update(record.content).digest('hex').slice(0, 16),
      },
    ].slice(-20)
    this.persist()
    auditLog.record({ type: 'agent-preset.publish', actor: by, target: agentPreset, outcome: 'ok', data: { version } })
    return { agentPreset, version }
  }

  archive(agentPreset: string, by = 'user'): { agentPreset: string } {
    const record = this.find(agentPreset)
    record.status = 'archived'
    this.persist()
    auditLog.record({ type: 'agent-preset.archive', actor: by, target: agentPreset, outcome: 'ok' })
    return { agentPreset }
  }

  /** 回滚到某个已发布版本（内容写回，版本号递增）。 */
  rollback(agentPreset: string, version: number, by = 'user'): { agentPreset: string; version: number } {
    const record = this.find(agentPreset)
    const target = (record.versions ?? []).find((item) => item.version === version)
    if (target === undefined) {
      throw new RpcFailure('agent-preset-version-not-found', `version ${version} not found`, { agentPreset, version })
    }
    record.content = target.content
    record.layers = { ...record.layers, [record.config.promptLayers?.[0] ?? PRESET_DOCUMENT_FILE]: target.content }
    if (target.config !== undefined) {
      record.config = target.config
      record.composition = renderPresetDocument(target.config)
    }
    record.status = 'published'
    return this.publish(agentPreset, by)
  }

  /** 导出 DSL（JSON，含 v2 配置与层文件，可直接导入）。 */
  exportPreset(agentPreset: string): { dsl: string } {
    const record = this.find(agentPreset)
    return {
      dsl: JSON.stringify(
        {
          schema: 2,
          format: record.format,
          id: record.id,
          name: record.name,
          description: record.description,
          content: record.content,
          config: record.config,
          layers: record.layers,
          composition: record.composition,
        },
        null,
        2,
      ),
    }
  }

  /** 导入 DSL（JSON 或 YAML）；id 冲突时生成新 id。 */
  importPreset(dsl: string): { agentPreset: string } {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(dsl) as Record<string, unknown>
    } catch {
      try {
        const yamlValue = yamlLoad(dsl)
        parsed = typeof yamlValue === 'object' && yamlValue !== null ? (yamlValue as Record<string, unknown>) : {}
      } catch {
        throw new RpcFailure('bad-request', 'dsl must be valid JSON or YAML', { issues: ['dsl must be valid JSON or YAML'] })
      }
    }
    const configSource = typeof parsed.config === 'object' && parsed.config !== null ? parsed.config : parsed
    const { config, issues } = normalizePresetConfig(configSource, '')
    if (issues.length > 0) {
      throw new RpcFailure('bad-request', 'preset config invalid', { issues })
    }
    const layers = typeof parsed.layers === 'object' && parsed.layers !== null
      ? Object.fromEntries(Object.entries(parsed.layers as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
    const content = typeof parsed.content === 'string' && parsed.content.trim().length > 0
      ? parsed.content
      : (config.promptLayers ?? [PRESET_DOCUMENT_FILE]).map((layer) => layers[layer] ?? '').join('\n\n')
    if (content.trim().length === 0) {
      throw new RpcFailure('bad-request', 'dsl.content is required', { issues: ['dsl.content is required'] })
    }
    const base = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : `preset-${Date.now().toString(36)}`
    let id = base
    let suffix = 1
    while (this.records.some((record) => record.id === id)) {
      suffix += 1
      id = `${base}-${suffix}`
    }
    const format: PresetFormat = parsed.format === 'cordis' ? 'cordis' : 'wexora-v2'
    const composition = typeof parsed.composition === 'string' && parsed.composition.length > 0
      ? parsed.composition
      : format === 'cordis' ? content : renderPresetDocument({ ...config, id })
    this.records.push({
      id,
      trust: 'user',
      isDefault: false,
      ...(config.name === undefined ? {} : { name: config.name }),
      ...(config.description === undefined ? {} : { description: config.description }),
      format,
      ...(format === 'wexora-v2' ? { schema: PRESET_SCHEMA } : {}),
      root: 'user',
      hasDocument: true,
      compatible: true,
      status: 'draft',
      version: 0,
      content,
      composition,
      config: { ...config, id },
      layers,
      rootPath: path.join(this.docRoot, id),
    })
    this.persist()
    auditLog.record({ type: 'agent-preset.import', actor: 'user', target: id, outcome: 'ok' })
    return { agentPreset: id }
  }

  remove(agentPreset: string): Record<string, never> {
    const index = this.records.findIndex((record) => record.id === agentPreset)
    if (index < 0) {
      throw new RpcFailure('agent-preset-not-found', `agent preset "${agentPreset}" not found`, {
        agentPreset,
        available: this.records.map((row) => row.id),
      })
    }
    const removed = this.records[index]
    if (removed?.trust === 'system') {
      throw new RpcFailure('agent-preset-read-only', `system agent preset "${agentPreset}" cannot be removed`, {
        agentPreset,
        reason: 'system preset is read-only',
      })
    }
    this.records.splice(index, 1)
    if (removed !== undefined) {
      try {
        fs.rmSync(removed.rootPath, { recursive: true, force: true })
      } catch {
        /* 目录可能已被外部删除 */
      }
      try {
        fs.rmSync(this.legacyDocumentPath(removed), { force: true })
      } catch {
        /* 文档可能已被外部删除 */
      }
    }
    this.persist()
    return {}
  }
}

function currentWexoraVersion(): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** 预设 id → 文件名安全片段（保留可读性，冲突时用哈希兜底）。 */
function presetSlug(id: string): string {
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 80)
  if (cleaned.length > 0) return cleaned
  return createHash('sha256').update(id).digest('hex').slice(0, 16)
}
