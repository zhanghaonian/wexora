/**
 * agentPreset 域：Agent 预设（系统提示词）。
 *
 * 对齐框架的 agentPresetEntry：{ id, trust: 'system'|'user', isDefault, name?, description?, broken? }。
 * 内容是一段 markdown，会话通过 agentPreset 引用。内置预设不可删除。
 * 持久化：`data/agent-presets.json`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface AgentPresetEntry {
  id: string
  trust: 'system' | 'user'
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
}

interface AgentPresetRecord extends AgentPresetEntry {
  content: string
}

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
`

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
`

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
`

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
`

const BUILTIN: AgentPresetRecord[] = [
  {
    id: 'default',
    trust: 'system',
    isDefault: true,
    name: '默认助手',
    description: '通用任务助手',
    content: DEFAULT_CONTENT,
  },
  {
    id: 'planner',
    trust: 'system',
    isDefault: false,
    name: '规划顾问',
    description: '拆解目标、制定方案、跟踪执行',
    content: ROLE_PLANNER,
  },
  {
    id: 'researcher',
    trust: 'system',
    isDefault: false,
    name: '研究助手',
    description: '检索资料、归纳证据、整理结论',
    content: ROLE_RESEARCHER,
  },
  {
    id: 'engineer',
    trust: 'system',
    isDefault: false,
    name: '工程搭档',
    description: '编写代码、排查问题、辅助调试',
    content: ROLE_ENGINEER,
  },
]

export class AgentPresetService {
  private readonly file = path.join(ensureDataDir(), 'agent-presets.json')
  private records: AgentPresetRecord[] = []

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { presets?: AgentPresetRecord[] }
      const user = parsed.presets ?? []
      // 内置始终在，用户层覆盖同名条目。
      const byId = new Map<string, AgentPresetRecord>()
      for (const preset of [...BUILTIN, ...user]) byId.set(preset.id, preset)
      this.records = [...byId.values()]
    } catch {
      this.records = [...BUILTIN]
      this.persist()
    }
  }

  private persist(): void {
    const user = this.records.filter((r) => r.trust === 'user')
    safeAtomicWriteFileSync(this.file, JSON.stringify({ presets: user }), 'agent-presets')
  }

  private entry(record: AgentPresetRecord): AgentPresetEntry {
    return {
      id: record.id,
      trust: record.trust,
      isDefault: record.isDefault,
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.description === undefined ? {} : { description: record.description }),
      ...(record.broken === undefined ? {} : { broken: record.broken }),
    }
  }

  list(): { presets: AgentPresetEntry[]; authorable: boolean; hasDocument: boolean } {
    return { presets: this.records.map((r) => this.entry(r)), authorable: true, hasDocument: true }
  }

  select(sessionId: string, agentPreset: string): { agentPreset: string } {
    const record = this.records.find((r) => r.id === agentPreset)
    if (record === undefined) throw new RpcFailure('agent-preset-not-found', `agent preset "${agentPreset}" not found`, { agentPreset, available: this.records.map((row) => row.id) })
    void sessionId
    return { agentPreset: record.id }
  }

  read(agentPreset: string): { agentPreset: string; trust: 'system' | 'user'; content: string; name?: string; description?: string } {
    const record = this.records.find((r) => r.id === agentPreset)
    if (record === undefined) throw new RpcFailure('agent-preset-not-found', `agent preset "${agentPreset}" not found`, { agentPreset, available: this.records.map((row) => row.id) })
    return {
      agentPreset: record.id,
      trust: record.trust,
      content: record.content,
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.description === undefined ? {} : { description: record.description }),
    }
  }

  copy(from: string, agentPreset: string, name?: string): { agentPreset: string } {
    const source = this.records.find((r) => r.id === from)
    if (source === undefined) throw new RpcFailure('agent-preset-not-found', `agent preset "${from}" not found`, { agentPreset: from, available: this.records.map((row) => row.id) })
    if (this.records.some((r) => r.id === agentPreset)) {
      throw new RpcFailure('agent-preset-invalid', `agent preset "${agentPreset}" already exists`, { agentPreset, reason: 'already exists' })
    }
    this.records.push({
      id: agentPreset,
      trust: 'user',
      isDefault: false,
      ...(name === undefined ? {} : { name }),
      description: source.description,
      content: source.content,
    })
    this.persist()
    return { agentPreset }
  }

  remove(agentPreset: string): Record<string, never> {
    const index = this.records.findIndex((r) => r.id === agentPreset)
    if (index < 0) throw new RpcFailure('agent-preset-not-found', `agent preset "${agentPreset}" not found`, { agentPreset, available: this.records.map((row) => row.id) })
    if (this.records[index]?.trust === 'system') {
      throw new RpcFailure('agent-preset-read-only', `system agent preset "${agentPreset}" cannot be removed`, { agentPreset, reason: 'system preset is read-only' })
    }
    this.records.splice(index, 1)
    this.persist()
    return {}
  }
}
