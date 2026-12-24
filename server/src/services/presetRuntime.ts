/**
 * P4-16：预设组合运行时。
 *
 * 把预设里的 `subagents.templates` / `workflow.id` / `mcp.servers` /
 * `skills.include` 解析成运行时可消费的结构，并校验引用是否存在。
 * 之前这些字段只存在于预设文档里，没有代码真正读取。
 */
import type { AgentPresetConfig } from './agentPresetSchema.js'
import {
  findSubagentTemplate,
  validateTemplateReferences,
  type SubagentTemplate,
} from './subagentTemplates.js'

export interface PresetRuntime {
  presetId: string
  /** 解析后的子智能体模板（按预设顺序，缺失的跳过）。 */
  templates: SubagentTemplate[]
  /** 缺失的模板名（校验 / 告警用）。 */
  missingTemplates: string[]
  /** 默认工作流 id（预设 workflow.id）。 */
  workflowId?: string
  /** 允许的 MCP server 名（预设 mcp.servers）。 */
  mcpServers: string[]
  /** 技能 include 列表。 */
  skillsInclude: string[]
  /** 子智能体并发上限。 */
  maxConcurrent?: number
}

export function resolvePresetRuntime(
  config: AgentPresetConfig | undefined,
  presetId = '',
): PresetRuntime {
  const templates = config?.subagents?.templates ?? []
  const missing = validateTemplateReferences(templates).missing
  const resolved = templates
    .map((name) => findSubagentTemplate(name))
    .filter((template): template is SubagentTemplate => template !== undefined)
  const out: PresetRuntime = {
    presetId,
    templates: resolved,
    missingTemplates: missing,
    mcpServers: config?.mcp?.servers ? [...config.mcp.servers] : [],
    skillsInclude: config?.skills?.include ? [...config.skills.include] : [],
  }
  if (config?.workflow?.id !== undefined) out.workflowId = config.workflow.id
  if (config?.subagents?.maxConcurrent !== undefined) {
    out.maxConcurrent = config.subagents.maxConcurrent
  }
  return out
}

/** P4-16：预设引用是否全部可解析（用于发布门禁 / 试运行）。 */
export function presetRuntimeIssues(config: AgentPresetConfig | undefined): string[] {
  const runtime = resolvePresetRuntime(config, config?.id ?? '')
  const issues: string[] = []
  if (runtime.missingTemplates.length > 0) {
    issues.push(`subagents.templates 引用了不存在的模板：${runtime.missingTemplates.join(', ')}`)
  }
  return issues
}