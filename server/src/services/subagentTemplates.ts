/**
 * 子智能体模板（P4-12）。
 *
 * 内置「研究员 / 实现者 / 审查员 / 规划者」四个角色模板；用户可新增 /
 * 删除。`task` 工具传 `template` 时，自动套用角色的 prompt / 工具面。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface SubagentTemplate {
  id: string
  name: string
  description: string
  prompt: string
  tools?: string[]
  /** L-8：模板声明的模型（优先于角色路由表与父会话模型，低于 args.model）。 */
  model?: { provider: string; model: string; reasoningEffort?: string }
  /** P1-8：允许写入的目录。 */
  writeScope?: string[]
  /** P1-8：沙箱级别。 */
  sandbox?: 'none' | 'workspace' | 'full'
  builtin: boolean
}

const BUILTIN: SubagentTemplate[] = [
  {
    id: 'builtin-researcher',
    name: 'researcher',
    description: '研究员：收集事实、对比方案、给出来源',
    prompt:
      '你是研究员。请只基于可验证的信息回答，标注来源；不确定的地方明确说不确定；最后给出 3~5 条要点。',
    tools: ['read_file', 'list_dir', 'glob', 'search_text', 'web_fetch', 'web_search'],
    builtin: true,
  },
  {
    id: 'builtin-implementer',
    name: 'implementer',
    description: '实现者：按约束改代码 / 写文件，完成后说明改动',
    prompt:
      '你是实现者。先读相关文件，再做最小必要修改；不要重构无关代码；完成后列出改动文件和验证方式。',
    tools: ['read_file', 'list_dir', 'glob', 'search_text', 'write_file', 'edit_file', 'run_command'],
    builtin: true,
  },
  {
    id: 'builtin-reviewer',
    name: 'reviewer',
    description: '审查员：检查正确性、边界、测试与风险',
    prompt:
      '你是审查员。请检查正确性、边界条件、错误处理、测试覆盖和安全风险；按严重程度列出问题，不要重复实现。',
    tools: ['read_file', 'list_dir', 'glob', 'search_text'],
    builtin: true,
  },
  {
    id: 'builtin-planner',
    name: 'planner',
    description: '规划者：把任务拆成可执行步骤与依赖',
    prompt:
      '你是规划者。请把任务拆成 3~8 个可验证步骤，标出依赖和风险；不要开始实现。',
    tools: ['read_file', 'list_dir', 'glob', 'search_text'],
    builtin: true,
  },
]

const FILE = path.join(ensureDataDir(), 'subagent-templates.json')

function load(): SubagentTemplate[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { templates?: SubagentTemplate[] }
    return Array.isArray(parsed.templates) ? parsed.templates : []
  } catch {
    return []
  }
}

let custom: SubagentTemplate[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, JSON.stringify({ templates: custom }, null, 2), 'subagent-templates')
}

export function listSubagentTemplates(): SubagentTemplate[] {
  return [...BUILTIN, ...custom].map((template) => ({
    ...template,
    ...(template.tools === undefined ? {} : { tools: [...template.tools] }),
    ...(template.model === undefined ? {} : { model: { ...template.model } }),
  }))
}

export function findSubagentTemplate(name: string): SubagentTemplate | undefined {
  const needle = String(name ?? '').trim().toLowerCase()
  return listSubagentTemplates().find(
    (template) => template.id.toLowerCase() === needle || template.name.toLowerCase() === needle,
  )
}

export function createSubagentTemplate(input: {
  name: string
  description?: string
  prompt: string
  tools?: string[]
  model?: { provider: string; model: string; reasoningEffort?: string }
  writeScope?: string[]
  sandbox?: 'none' | 'workspace' | 'full'
}): SubagentTemplate {
  const name = String(input.name ?? '').trim()
  if (name.length === 0) throw new Error('template name is required')
  if (String(input.prompt ?? '').trim().length === 0) throw new Error('template prompt is required')
  if (listSubagentTemplates().some((template) => template.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`template already exists: ${name}`)
  }
  const template: SubagentTemplate = {
    id: `tpl-${randomUUID()}`,
    name,
    description: String(input.description ?? '').trim(),
    prompt: String(input.prompt).trim(),
    ...(Array.isArray(input.tools) ? { tools: input.tools.filter((tool) => typeof tool === 'string') } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(Array.isArray(input.writeScope) ? { writeScope: input.writeScope.filter((item) => typeof item === 'string') } : {}),
    ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
    builtin: false,
  }
  custom.push(template)
  persist()
  return template
}

export function getSubagentTemplate(name: string): SubagentTemplate | undefined {
  return findSubagentTemplate(name)
}

/** P4-7：更新自定义模板（内置模板只读，返回 undefined）。 */
export function updateSubagentTemplate(
  id: string,
  patch: {
    name?: string
    description?: string
    prompt?: string
    tools?: string[]
    model?: { provider: string; model: string; reasoningEffort?: string }
    writeScope?: string[]
    sandbox?: 'none' | 'workspace' | 'full'
  },
): SubagentTemplate | undefined {
  const index = custom.findIndex((template) => template.id === id)
  if (index < 0) return undefined
  const current = custom[index]
  const name = patch.name === undefined ? current.name : String(patch.name).trim()
  if (name.length === 0) throw new Error('template name is required')
  if (patch.prompt !== undefined && String(patch.prompt).trim().length === 0) {
    throw new Error('template prompt is required')
  }
  const duplicated = listSubagentTemplates().some(
    (template) => template.id !== id && template.name.toLowerCase() === name.toLowerCase(),
  )
  if (duplicated) throw new Error(`template already exists: ${name}`)
  const next: SubagentTemplate = {
    ...current,
    name,
    ...(patch.description === undefined ? {} : { description: String(patch.description).trim() }),
    ...(patch.prompt === undefined ? {} : { prompt: String(patch.prompt).trim() }),
    ...(patch.tools === undefined ? {} : { tools: patch.tools.filter((tool) => typeof tool === 'string') }),
    ...(patch.model === undefined ? {} : { model: patch.model }),
    ...(patch.writeScope === undefined ? {} : { writeScope: patch.writeScope.filter((item) => typeof item === 'string') }),
    ...(patch.sandbox === undefined ? {} : { sandbox: patch.sandbox }),
  }
  custom[index] = next
  persist()
  return next
}

/** P4-7：校验预设里引用的子智能体模板是否存在。 */
export function validateTemplateReferences(names: readonly string[]): { ok: boolean; missing: string[] } {
  const missing = names.filter((name) => findSubagentTemplate(name) === undefined)
  return { ok: missing.length === 0, missing }
}

export function removeSubagentTemplate(id: string): boolean {
  const before = custom.length
  custom = custom.filter((template) => template.id !== id)
  if (custom.length === before) return false
  persist()
  return true
}
