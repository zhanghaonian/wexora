/**
 * 技能市场（P6-11）。
 *
 * 内置一组可一键安装的技能模板；安装走 `SkillService.create`，落用户技能。
 */
export interface SkillMarketEntry {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
  instruction: string
  allowed_tools: string[]
  /** P2-6：上游版本（更新检查用）。 */
  version: string
}

const ENTRIES: SkillMarketEntry[] = [
  {
    id: 'code-review',
    name: 'code-review',
    description: '审查代码改动，按严重程度输出问题清单',
    category: '研发',
    tags: ['code', 'review'],
    allowed_tools: ['read_file', 'list_dir', 'glob', 'search_text'],
    version: '1',
    instruction: [
      '你是代码审查员。',
      '1. 先读取相关文件，理解上下文；',
      '2. 按「严重 / 一般 / 建议」三级列出问题；',
      '3. 每个问题给出文件、行号、原因和修复建议；',
      '4. 不要直接改代码，除非用户明确要求。',
    ].join('\n'),
  },
  {
    id: 'daily-report',
    name: 'daily-report',
    description: '汇总今日任务与产出，生成 Markdown 日报',
    category: '办公',
    tags: ['report', 'daily'],
    allowed_tools: ['read_file', 'list_dir', 'search_text'],
    version: '1',
    instruction: [
      '你是日报助手。',
      '1. 读取今天的任务板 / 会话记录；',
      '2. 按「完成事项 / 进行中 / 风险 / 明日计划」四段输出；',
      '3. 每条不超过 2 行，使用 Markdown 列表。',
    ].join('\n'),
  },
  {
    id: 'data-analysis',
    name: 'data-analysis',
    description: '读取 CSV/JSON 数据，做清洗、统计与图表建议',
    category: '数据',
    tags: ['data', 'csv'],
    allowed_tools: ['read_file', 'list_dir', 'glob', 'search_text', 'run_command'],
    version: '1',
    instruction: [
      '你是数据分析助手。',
      '1. 先确认数据字段、类型和缺失值；',
      '2. 给出关键统计量与异常点；',
      '3. 需要图表时说明图表类型和坐标轴；',
      '4. 不编造数据，结论必须能追溯到输入。',
    ].join('\n'),
  },
  {
    id: 'doc-writing',
    name: 'doc-writing',
    description: '撰写 / 改写技术文档，保持术语一致',
    category: '办公',
    tags: ['doc', 'writing'],
    allowed_tools: ['read_file', 'list_dir', 'search_text', 'write_file', 'edit_file'],
    version: '1',
    instruction: [
      '你是技术文档作者。',
      '1. 先确认读者和文档目标；',
      '2. 使用清晰标题、短段落和示例；',
      '3. 保持术语一致，避免未解释的缩写；',
      '4. 输出 Markdown。',
    ].join('\n'),
  },
]

export function listSkillMarket(): SkillMarketEntry[] {
  return ENTRIES.map((entry) => ({ ...entry, tags: [...entry.tags], allowed_tools: [...entry.allowed_tools] }))
}

export function findSkillMarketEntry(id: string): SkillMarketEntry | undefined {
  const needle = String(id ?? '').trim().toLowerCase()
  const entry = ENTRIES.find((item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle)
  return entry === undefined
    ? undefined
    : { ...entry, tags: [...entry.tags], allowed_tools: [...entry.allowed_tools] }
}
