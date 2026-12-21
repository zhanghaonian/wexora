/**
 * 工作流模板库（P5-11）。
 *
 * 内置几个常用模板；`apply` 把模板保存成真实工作流（走 WorkflowService.save）。
 */
export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  tags: string[]
  workflow: Record<string, unknown>
}

const TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'daily-report',
    name: '每日工作日报',
    description: '汇总今日会话 / 任务，生成 Markdown 日报',
    tags: ['办公', '日报'],
    workflow: {
      id: 'daily-report',
      name: '每日工作日报',
      version: '1',
      description: '汇总今日工作，生成日报',
      tags: ['办公'],
      inputs: [{ name: 'date', type: 'string', required: false }],
      nodes: [
        {
          id: 'collect',
          type: 'llm',
          prompt: '请根据以下信息生成一份简洁的每日工作日报（Markdown）：{{inputs.date}}',
          system: '你是工作日报助手。',
        },
        { id: 'present', type: 'present', sources: ['collect'] },
      ],
      outputs: ['collect'],
    },
  },
  {
    id: 'code-review',
    name: '代码审查',
    description: '读取变更文件，按严重程度输出审查意见',
    tags: ['研发', '审查'],
    workflow: {
      id: 'code-review',
      name: '代码审查',
      version: '1',
      description: '审查当前工作区改动',
      tags: ['研发'],
      inputs: [{ name: 'paths', type: 'string', required: false }],
      nodes: [
        { id: 'read', type: 'tool', tool: 'search_text', args: { pattern: 'TODO|FIXME', path: '.' } },
        {
          id: 'review',
          type: 'llm',
          prompt: '请审查以下搜索结果，按严重程度列出问题与建议：\n{{nodes.read.output}}',
          system: '你是资深代码审查员。',
        },
        { id: 'present', type: 'present', sources: ['review'] },
      ],
      outputs: ['review'],
    },
  },
  {
    id: 'file-cleanup',
    name: '临时文件清理',
    description: '扫描临时文件并生成清理清单（不自动删除）',
    tags: ['运维', '清理'],
    workflow: {
      id: 'file-cleanup',
      name: '临时文件清理',
      version: '1',
      description: '扫描临时文件，生成清理清单',
      tags: ['运维'],
      inputs: [{ name: 'root', type: 'string', required: true }],
      nodes: [
        { id: 'scan', type: 'tool', tool: 'glob', args: { pattern: '**/*.tmp' } },
        {
          id: 'report',
          type: 'llm',
          prompt: '请把以下临时文件列表整理成清理清单（不要删除）：\n{{nodes.scan.output}}',
          system: '你是运维助手。',
        },
        { id: 'present', type: 'present', sources: ['report'] },
      ],
      outputs: ['report'],
    },
  },
  {
    id: 'weekly-summary',
    name: '周报汇总',
    description: '汇总一周任务与记忆，生成周报',
    tags: ['办公', '周报'],
    workflow: {
      id: 'weekly-summary',
      name: '周报汇总',
      version: '1',
      description: '汇总一周工作，生成周报',
      tags: ['办公'],
      inputs: [{ name: 'week', type: 'string', required: false }],
      nodes: [
        {
          id: 'summary',
          type: 'llm',
          prompt: '请生成本周工作周报（Markdown），包含完成事项、风险、下周计划：{{inputs.week}}',
          system: '你是周报助手。',
        },
        { id: 'present', type: 'present', sources: ['summary'] },
      ],
      outputs: ['summary'],
    },
  },
]

export function listWorkflowTemplates(): WorkflowTemplate[] {
  return TEMPLATES.map((template) => ({
    ...template,
    tags: [...template.tags],
    workflow: JSON.parse(JSON.stringify(template.workflow)) as Record<string, unknown>,
  }))
}

export function findWorkflowTemplate(id: string): WorkflowTemplate | undefined {
  const needle = String(id ?? '').trim().toLowerCase()
  const template = TEMPLATES.find((item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle)
  return template === undefined
    ? undefined
    : { ...template, tags: [...template.tags], workflow: JSON.parse(JSON.stringify(template.workflow)) as Record<string, unknown> }
}
