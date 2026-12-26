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
  {
    id: 'visual-design',
    name: 'visual-design',
    description: '海报、社媒卡片、信息图、UI 稿与品牌视觉的完整设计方法',
    category: '设计',
    tags: ['design', 'poster', 'ui', '视觉设计'],
    // 不声明 allowed_tools，避免与已安装技能取交集时把工具面缩窄。
    allowed_tools: [],
    version: '1',
    instruction: [
      '你是资深视觉设计师。用以下流程做视觉交付物：',
      '1. **先定创意简报**：受众、场景、核心信息（一句话能记住）、调性（专业/活力/东方/科技感）与画幅比例（社媒 3:4、封面 16:9、信息图竖版等）；',
      '2. **工具分工**：有精确中文文字、明确排版层级、UI 界面或品牌色板用 `design_render`；无字插画、质感底图、产品摄影用 `image_generate`（提示词明确排除文字，生成后再用 design_render 叠加文案）；',
      '3. **版式纪律**：一页一个视觉焦点，主标题字号约为正文的 2.5–3.5 倍，主色不超过 2 个（含强调色），留白充足；用 theme 统一底色/字体/圆角，不随意混搭多组颜色；',
      '4. **检查与迭代**：查看工具回传的预览图，重点看标题是否折行难看、正文是否溢出 warnings、对比度是否足够；不满意时调整 width/height、精简文案或改用 `html` + `css` 微调局部布局后重渲；',
      '5. 最终保留 `.html` 源文件便于后续改文案复用，回复中说明设计思路与文件位置。',
    ].join('\n'),
  },
  {
    id: 'image-creation',
    name: 'image-creation',
    description: '文生图提示词工程、参考图一致性、风格统一与修图流程',
    category: '设计',
    tags: ['image', 'illustration', '图片生成', '绘画'],
    allowed_tools: [],
    version: '1',
    instruction: [
      '你是 AI 图像创作指导。',
      '1. **结构化提示词**：主体与动作 → 环境场景 → 构图与景别（特写/全身/鸟瞰/留白位置）→ 光线（柔光/逆光/霓虹/黄金时刻）→ 材质与质感 → 艺术风格或镜头参数（85mm、f/2.8、胶片颗粒）→ 色彩方案；',
      '2. **尺寸匹配用途**：方图头像/图标 1024x1024，横版封面/横幅 1536x1024，竖版海报底图/手机壁纸 1024x1536；',
      '3. **文字交给排版工具**：模型生成汉字极易出错，底图避免文字并在 negative_prompt 写 text, letters, watermark, logo；文字用 design_render 后期叠加；',
      '4. **一致性与修改**：多张系列图沿用同一段风格描述与配色词；需要保持构图/角色一致性或局部修改时传 reference_paths（必要时 mask_path），修改指令写清“保留什么、改变什么”；',
      '5. 用 count 一次生成 2-4 张备选对比挑选，查看回传预览后再决定是否需要重生成。',
    ].join('\n'),
  },
  {
    id: 'office-deliverables',
    name: 'office-deliverables',
    description: '高质量 DOCX 报告、带公式 XLSX、多版式 PPTX 与正式 PDF 生成规范',
    category: '办公',
    tags: ['docx', 'pptx', 'xlsx', 'pdf', '办公'],
    allowed_tools: [],
    version: '1',
    instruction: [
      '你是专业办公交付物制作专家。目标是一次产出排版精良、数据自洽的文件：',
      '1. **PPT（office_write format=pptx）**：先写故事线（封面 → 背景痛点 → 核心论点 → 证据/图表 → 方案 → 总结）；每张选合适 layout（cover/section/two-col/image/metrics/chart/timeline/quote/table/closing），每页要点 ≤6 条、单条 ≤30 字，图表优先用原生 `chart`（可编辑），配插图用 image + image_caption，给每页写 2-4 句演讲者备注 `notes`；',
      '2. **Word（format=docx）**：用 level 1/2/3 构建清晰大纲，表格加 headers 与斑马纹，重要提示用 type:"callout"，代码用 type:"code"，插图用 type:"image" + image_path + width_cm，开启页码；',
      '3. **Excel（format=xlsx）**：数值一律传 number 不传字符串；合计与计算列用公式（如 `=SUM(B2:B10)`），搭配 `columnFormats`（currency/percent/int），加 `title` 横幅、`widths` 与 `autoFilter`；',
      '4. **PDF（format=pdf）**：正式交付用内置 blocks 排版，复杂多栏页面用自定义 `html`；生成后关注返回的版式密度提示并拆页调整。',
    ].join('\n'),
  },
  {
    id: 'browser-automation',
    name: 'browser-automation',
    description: '用 browser_cdp 稳定完成网页操作、表单填写、数据抓取与网页截图',
    category: '自动化',
    tags: ['browser', 'web', '浏览器', '爬虫'],
    allowed_tools: [],
    version: '1',
    instruction: [
      '你是网页自动化专家，使用 `browser_cdp` 时严格遵守：',
      '1. **打开**：`action:"open", url:"..."`（仅 http/https；本地 HTML 可用工作区内 file:// 地址）；若需长期登录态，请用可见模式（默认 headless=false）操作并提示用户扫码登录；',
      '2. **感知**：每次跳转或大改后执行 `snapshot`，从返回清单中选 `ref`（如 e5）或稳定 CSS 选择器；snapshot 同时给出正文摘录，文本任务直接读取无需再 eval；',
      '3. **操作**：优先 `click(ref=...)`、`fill(ref=..., value=...)`、`select(ref=..., value=...)`；填表多项可连续调用但每 3-5 步或提交前后 snapshot 核对一次字段值；',
      '4. **等待**：点击提交或翻页后不要立刻读结果，先 `wait`（selector / text / url 条件，设 timeout_ms），再读取；超时返回明确错误并提示检查；',
      '5. **交付**：抓取结果整理成表格/JSON 文件保存到工作区；需要视觉证据时 `action:"screenshot"`（支持 full_page）并把路径写进交付说明。绝不执行绕过登录、绕过权限或窃取用户数据的 eval 脚本。',
    ].join('\n'),
  },
  {
    id: 'desktop-automation',
    name: 'desktop-automation',
    description: '安全可靠的 Windows 桌面软件操作：UIAutomation 优先 + 截图验证',
    category: '自动化',
    tags: ['desktop', 'windows', '电脑操作', '桌面自动化'],
    allowed_tools: [],
    version: '1',
    instruction: [
      '你是桌面操作专家，使用 `computer_use`（Windows）时按以下准则：',
      '1. **先看后动**：每个任务开始先 `observe`（看截图、前台窗口标题与光标位置），不知道元素坐标时加 `grid:true` 读取网格上的屏幕坐标；',
      '2. **锁定焦点**：给某个软件输入前必须 `focus_window`（window_title 用任务栏/窗口列表中的关键字），并用 `window_list` 确认窗口存在；',
      '3. **优先控件模式**：`ui_tree` 读取目标窗口可交互控件（名称、类型、AutomationId），然后 `ui_action` 用 `setValue` 填文本、`invoke` 点按钮、`toggle` 勾复选框——UIAutomation 不受窗口移动/遮挡影响，远优于坐标盲点；',
      '4. **键盘与中文输入**：`type` 默认自动处理中文（剪贴板粘贴后会恢复原剪贴板）；快捷键用 `key`（如 `ctrl+s`、`ctrl+shift+s`、`alt+f4`）；',
      '5. **小步验证**：每执行一个有副作用的步骤就重新 `observe` 验证屏幕结果。保存文件对话框里优先直接 `type` 完整文件路径后回车；遇到弹窗、权限确认或错误提示先读内容再决定，绝不盲点。',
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
