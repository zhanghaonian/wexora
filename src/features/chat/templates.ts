/**
 * 内置模板库（输入框下方「模板」面板的数据源）。
 *
 * 三类：PPT / Word / Excel。每条模板是一段可直接发送给智能体的 prompt，
 * 提示词里写死了 `office_write` 的 theme / preset / layout / 结构，模型
 * 不需要自己猜版式。模板只描述「要什么」，真正生成仍由 agent 调工具完成，
 * 所以同一套模板可以复用到任何模型。
 */

export type TemplateCategory = 'ppt' | 'word' | 'excel'

export interface TemplatePreview {
  kind: TemplateCategory
  /** PPT：主题 id（配色见 PPT_THEME_COLORS）。 */
  theme?: string
  /** Word：章节标题。 */
  sections?: readonly string[]
  /** Excel：表头列。 */
  columns?: readonly string[]
  /** Excel：示例数据行数。 */
  rows?: number
}

export interface TemplateItem {
  id: string
  category: TemplateCategory
  name: string
  description: string
  /** 模板标签（用于卡片角标）。 */
  tags: readonly string[]
  /** 点击后填入输入框的完整 prompt。 */
  prompt: string
  /** 预览所需元数据。 */
  preview: TemplatePreview
}

/** PPT 主题配色（与服务端 services/pptx.ts 的 PPTX_THEMES 保持一致）。 */
export const PPT_THEME_COLORS: Record<string, {
  name: string
  bg: string
  bg2?: string
  text: string
  muted: string
  accent: string
  accent2: string
  card: string
  cardLine: string
}> = {
  'dark-tech': { name: '深空科技', bg: '#0A1024', text: '#E8EEFA', muted: '#93A3C0', accent: '#3FE0C8', accent2: '#4C8DFF', card: '#121A31', cardLine: '#22304F' },
  minimal: { name: '瑞士极简', bg: '#FFFFFF', text: '#111111', muted: '#6B7280', accent: '#2F6BFF', accent2: '#111111', card: '#F5F7FA', cardLine: '#E5E7EB' },
  business: { name: '商务蓝金', bg: '#0B2545', text: '#FFFFFF', muted: '#A9C1D9', accent: '#F4B942', accent2: '#3E7BFA', card: '#123A63', cardLine: '#1E4F7A' },
  academic: { name: '学术纸感', bg: '#FAF8F3', text: '#1F2937', muted: '#6B7280', accent: '#1F4E79', accent2: '#C0392B', card: '#FFFFFF', cardLine: '#E7E2D8' },
  ink: { name: '东方水墨', bg: '#F3EFE7', text: '#1A1A1A', muted: '#6B6257', accent: '#C0392B', accent2: '#2C3E50', card: '#FFFFFF', cardLine: '#DCD3C4' },
  gradient: { name: '霓虹渐变', bg: '#1A0B2E', bg2: '#0B1E3A', text: '#F5F0FF', muted: '#B8A9D9', accent: '#FF2D95', accent2: '#00E5FF', card: '#2A1A45', cardLine: '#4A2F6E' },
  'mono-red': { name: '黑白红', bg: '#FFFFFF', text: '#111111', muted: '#6B7280', accent: '#E11D2E', accent2: '#111111', card: '#F4F4F5', cardLine: '#D4D4D8' },
  terracotta: { name: '暖砂陶土', bg: '#F6F1E9', text: '#2B2118', muted: '#8A7A6A', accent: '#C0653F', accent2: '#3E5C50', card: '#FFFFFF', cardLine: '#E4D9C8' },
  'teal-coral': { name: '青绿珊瑚', bg: '#0E3B3E', text: '#F2FBF9', muted: '#9CC7C2', accent: '#FF7A59', accent2: '#3FC1B0', card: '#124B4F', cardLine: '#1E6266' },
  'violet-yellow': { name: '紫黄活力', bg: '#241245', text: '#F7F2FF', muted: '#B9A7D6', accent: '#FFD23F', accent2: '#8B5CF6', card: '#331A5C', cardLine: '#4B2A7A' },
}

export interface TemplateCategoryInfo {
  id: TemplateCategory
  label: string
  hint: string
}

export const TEMPLATE_CATEGORIES: readonly TemplateCategoryInfo[] = [
  { id: 'ppt', label: 'PPT 模板', hint: '10 套配色 × 8 种版式' },
  { id: 'word', label: 'Word 模板', hint: '报告 / 纪要 / 计划 / 简历' },
  { id: 'excel', label: 'Excel 模板', hint: '财务 / 排期 / 销售 / 库存' },
]

const ppt = (
  id: string,
  name: string,
  description: string,
  tags: readonly string[],
  theme: string,
  preset: string,
  topic: string,
): TemplateItem => ({
  id,
  category: 'ppt',
  name,
  description,
  tags,
  prompt:
    `用 office_write 工具生成一份 PPTX 演示文稿：\n` +
    `- path: ${name}-${topic}.pptx\n` +
    `- format: "pptx"\n` +
    `- theme: "${theme}"\n` +
    `- preset: "${preset}"\n` +
    `- slides: 封面（标题 + 副标题）、章节页、内容页（每页 3-5 条要点）、对比页（左右两栏）、时间线页（3-5 个节点）、金句页、结尾页\n` +
    `内容围绕「${topic}」展开，共 12 页，中文，专业简洁，不要编造具体数字。`,
  preview: { kind: 'ppt', theme },
})

const word = (
  id: string,
  name: string,
  description: string,
  tags: readonly string[],
  topic: string,
  sections: readonly string[],
  table?: { headers: readonly string[]; rows: readonly (readonly string[])[] },
): TemplateItem => ({
  id,
  category: 'word',
  name,
  description,
  tags,
  prompt:
    `用 office_write 工具生成一份 DOCX 文档：\n` +
    `- path: ${name}-${topic}.docx\n` +
    `- format: "docx"\n` +
    `- paragraphs: 依次包含 ${sections.map((item) => `「${item}」`).join('、')}；每个章节 2-4 段，标题用 heading: true` +
    (table === undefined
      ? '\n'
      : `；其中「${sections[sections.length - 1] ?? '明细'}」章节插入一个表格 { type: "table", headers: ${JSON.stringify(table.headers)}, rows: ${JSON.stringify(table.rows)} }\n`) +
    `内容围绕「${topic}」展开，中文，正式商务风格，段落之间留白清晰。`,
  preview: { kind: 'word', sections },
})

const excel = (
  id: string,
  name: string,
  description: string,
  tags: readonly string[],
  topic: string,
  columns: readonly string[],
  rows: number,
): TemplateItem => ({
  id,
  category: 'excel',
  name,
  description,
  tags,
  prompt:
    `用 office_write 工具生成一份 XLSX 工作簿：\n` +
    `- path: ${name}-${topic}.xlsx\n` +
    `- format: "xlsx"\n` +
    `- sheets: [{ name: "${name}", headers: ${JSON.stringify(columns)}, rows: [/* ${rows} 行数据 */], widths: [14, 16, 14, 14, 12, 14], freezeHeader: true }]\n` +
    `内容围绕「${topic}」展开，中文表头，数字保留两位小数，数据自洽可核对。`,
  preview: { kind: 'excel', columns, rows },
})

export const TEMPLATES: readonly TemplateItem[] = [
  // ------------------------------------------------------------ PPT
  ppt('ppt-dark-tech', '深空科技', '深色背景 + 青蓝渐变，技术发布 / 培训首选', ['深色', '科技'], 'dark-tech', 'training', '智能体入门到实践'),
  ppt('ppt-minimal', '瑞士极简', '白底 + 大留白 + 蓝色强调，提案 / 汇报通用', ['浅色', '极简'], 'minimal', 'report', '产品年度复盘'),
  ppt('ppt-business', '商务蓝金', '深蓝 + 金色强调，董事会 / 客户汇报', ['商务', '正式'], 'business', 'pitch', '企业数字化转型方案'),
  ppt('ppt-academic', '学术纸感', '米白纸感 + 衬线标题，论文答辩 / 课题汇报', ['学术', '论文'], 'academic', 'academic', '大模型评测研究'),
  ppt('ppt-ink', '东方水墨', '宣纸底 + 朱红印章，国潮 / 文化项目', ['国潮', '东方'], 'ink', 'report', '传统文化数字化'),
  ppt('ppt-gradient', '霓虹渐变', '紫粉渐变 + 霓虹光晕，创意 / 活动发布', ['创意', '渐变'], 'gradient', 'pitch', '新品牌发布'),
  ppt('ppt-mono-red', '黑白红', '高对比黑白 + 红色强调，观点型演讲', ['高对比', '观点'], 'mono-red', 'pitch', '为什么需要智能体'),
  ppt('ppt-terracotta', '暖砂陶土', '暖砂底 + 陶土色，生活方式 / 品牌故事', ['暖色', '品牌'], 'terracotta', 'report', '品牌年度故事'),
  ppt('ppt-teal-coral', '青绿珊瑚', '深青底 + 珊瑚强调，产品发布 / 数据报告', ['产品', '数据'], 'teal-coral', 'report', '季度经营分析'),
  ppt('ppt-violet-yellow', '紫黄活力', '深紫 + 明黄，校园 / 活动 / 招聘', ['活力', '校园'], 'violet-yellow', 'pitch', '校园 AI 创新大赛'),

  // ------------------------------------------------------------ Word
  word('word-report', '正式报告', '标题 + 摘要 + 正文 + 结论的商务报告结构', ['报告', '正式'], '项目进展', ['标题', '摘要', '背景与目标', '进展与成果', '风险与应对', '下一步计划']),
  word('word-minutes', '会议纪要', '会议信息 + 议题 + 结论 + 待办的标准纪要', ['纪要', '会议'], '产品评审会', ['会议信息', '参会人员', '议题与讨论', '结论', '待办事项'], { headers: ['待办事项', '负责人', '截止日期', '状态'], rows: [['', '', '', '待开始']] }),
  word('word-plan', '项目计划', '目标 + 范围 + 里程碑 + 资源 + 风险的计划书', ['计划', '项目'], '智能体平台', ['项目目标', '范围与边界', '里程碑', '资源与分工', '风险与应对'], { headers: ['阶段', '时间', '交付物', '负责人'], rows: [['', '', '', '']] }),
  word('word-resume', '个人简历', '教育 / 经历 / 技能 / 项目的简历结构', ['简历', '求职'], 'AI 产品经理', ['个人信息', '教育经历', '工作经历', '项目经历', '技能证书']),
  word('word-contract', '简单合同', '甲方乙方 + 标的 + 金额 + 交付 + 违约的合同骨架', ['合同', '法务'], '技术服务', ['合同双方', '服务内容', '金额与支付', '交付与验收', '违约责任']),
  word('word-postmortem', '复盘报告', '目标 + 结果 + 原因 + 经验 + 行动的复盘结构', ['复盘', '总结'], '版本发布', ['目标与结果', '过程回顾', '问题与原因', '经验沉淀', '改进行动']),

  // ------------------------------------------------------------ Excel
  excel('excel-finance', '财务报表', '12 个月收入 / 成本 / 利润 / 利润率', ['财务', '月度'], '年度经营', ['月份', '收入', '成本', '利润', '利润率'], 12),
  excel('excel-schedule', '项目排期', '阶段 / 负责人 / 开始 / 结束 / 状态', ['排期', '项目'], '智能体平台', ['阶段', '负责人', '开始日期', '结束日期', '状态', '备注'], 10),
  excel('excel-sales', '销售数据', '区域 / 产品 / 销量 / 单价 / 金额', ['销售', '区域'], '季度销售', ['区域', '产品', '销量', '单价', '金额', '环比'], 15),
  excel('excel-inventory', '库存清单', 'SKU / 名称 / 库存 / 安全库存 / 状态', ['库存', '仓储'], '门店库存', ['SKU', '商品名称', '当前库存', '安全库存', '状态', '补货建议'], 12),
  excel('excel-attendance', '考勤汇总', '员工 / 出勤 / 迟到 / 请假 / 加班', ['考勤', '人事'], '月度考勤', ['员工', '部门', '出勤天数', '迟到次数', '请假天数', '加班小时'], 10),
  excel('excel-budget', '预算表', '科目 / 预算 / 实际 / 差异 / 差异率', ['预算', '财务'], '部门预算', ['科目', '预算金额', '实际金额', '差异', '差异率', '说明'], 10),

  // ------------------------------------------------------------ 更复杂的 PPT
  ppt('ppt-team', '团队介绍', '核心团队 + 分工 + 关键履历，融资 / 招聘场景', ['团队', '融资'], 'dark-tech', 'pitch', '核心团队介绍'),
  ppt('ppt-dashboard', '数据看板', '关键指标 + 趋势 + 拆解，经营分析场景', ['数据', '看板'], 'teal-coral', 'report', '经营数据看板'),
  ppt('ppt-competitor', '竞品分析', '竞品矩阵 + 优劣势 + 差异化，产品决策场景', ['竞品', '分析'], 'business', 'pitch', '竞品分析与差异化'),
  ppt('ppt-milestone', '里程碑规划', '阶段目标 + 时间线 + 交付物，项目汇报场景', ['里程碑', '规划'], 'gradient', 'training', '项目里程碑规划'),
  ppt('ppt-org', '组织架构', '层级 + 部门 + 职责，组织调整场景', ['组织', '架构'], 'minimal', 'report', '组织架构与职责'),
  ppt('ppt-case', '案例研究', '背景 + 方案 + 结果 + 复盘，客户案例场景', ['案例', '研究'], 'academic', 'report', '客户成功案例'),
  ppt('ppt-fundraising', '融资路演', '痛点 + 方案 + 市场 + 团队 + 财务，融资场景', ['融资', '路演'], 'violet-yellow', 'pitch', 'A 轮融资路演'),
  ppt('ppt-launch', '产品发布', '痛点 + 产品 + 亮点 + 定价 + 节奏，发布场景', ['发布', '产品'], 'mono-red', 'pitch', '新产品发布会'),

  // ------------------------------------------------------------ 更复杂的 Word
  word('word-business-plan', '商业计划书', '执行摘要 + 市场 + 产品 + 团队 + 财务 + 风险', ['商业', '融资'], '智能体 SaaS', ['执行摘要', '市场分析', '产品与方案', '商业模式', '团队介绍', '财务预测', '风险与应对']),
  word('word-prd', '产品需求文档', '背景 + 目标 + 用户故事 + 功能 + 验收 + 埋点', ['PRD', '产品'], '智能体工作台', ['背景与目标', '用户画像', '用户故事', '功能需求', '交互说明', '验收标准', '数据埋点']),
  word('word-weekly', '周报模板', '本周进展 + 下周计划 + 风险阻塞', ['周报', '总结'], '项目周报', ['本周概述', '进展明细', '数据指标', '下周计划', '风险与阻塞']),
  word('word-agenda', '会议议程', '议题 + 时间 + 负责人 + 预期产出', ['会议', '议程'], '产品评审会', ['会议信息', '议题列表', '时间安排', '负责人', '预期产出', '会前准备']),
  word('word-handbook', '培训手册', '目标 + 流程 + 操作 + 常见问题', ['培训', '手册'], '新员工入职', ['培训目标', '流程总览', '分步操作', '注意事项', '常见问题', '考核方式']),
  word('word-summary', '项目总结', '目标 + 结果 + 亮点 + 不足 + 经验', ['总结', '项目'], '年度项目', ['项目背景', '目标与结果', '关键亮点', '不足与反思', '经验沉淀', '后续建议'], { headers: ['指标', '目标', '实际', '达成率'], rows: [['', '', '', '']] }),

  // ------------------------------------------------------------ 更复杂的 Excel
  excel('excel-project-budget', '项目预算', '任务 / 人力 / 物料 / 预算 / 实际 / 偏差', ['项目', '预算'], '智能体平台', ['任务', '人力成本', '物料成本', '预算合计', '实际支出', '偏差'], 12),
  excel('excel-roster', '人员排班', '员工 / 班次 / 日期 / 时长 / 状态', ['排班', '人事'], '门店排班', ['员工', '班次', '日期', '开始时间', '结束时间', '时长', '状态'], 14),
  excel('excel-crm', '客户管理', '客户 / 来源 / 阶段 / 金额 / 负责人 / 跟进', ['客户', 'CRM'], '销售线索', ['客户名称', '来源渠道', '销售阶段', '预计金额', '负责人', '最近跟进', '下一步'], 15),
  excel('excel-asset', '资产台账', '资产 / 类别 / 购入 / 原值 / 折旧 / 状态', ['资产', '台账'], '固定资产', ['资产编号', '资产名称', '类别', '购入日期', '原值', '累计折旧', '状态'], 12),
  excel('excel-kpi', '绩效评估', '员工 / 指标 / 权重 / 得分 / 评级', ['绩效', 'KPI'], '季度绩效', ['员工', '指标', '权重', '目标值', '实际值', '得分', '评级'], 15),
  excel('excel-ims', '进销存', '商品 / 入库 / 出库 / 库存 / 金额', ['进销存', '库存'], '门店进销存', ['商品', '期初库存', '入库数量', '出库数量', '期末库存', '入库金额', '出库金额'], 14),
]
