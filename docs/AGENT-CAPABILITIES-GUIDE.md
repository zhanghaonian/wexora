# Wexora 智能体能力上手指南（设计 · 生图 · 文件 · 浏览器 · 电脑操作）

本文面向团队成员日常使用与二次开发，说明智能体当前的能力边界、工具分工、推荐提示词与常见排障。所有参数名与枚举值均与代码实现一致（`server/src/tools/capabilityTools.ts`）。

## 1. 总览

- **89 个静态注册内置工具**：普通会话可用 **83 个**，另有 **6 个 Bots 专属工具**（`bot_memory`、`bot_soul`、`bot_items`、`bot_automation`、`bot_reply`、`bot_worker`），外加动态 MCP 工具与声明式 HTTP 自定义工具。
- **5 套内置 Agent 预设**：默认助手（`default`）、规划顾问（`planner`）、研究助手（`researcher`）、工程搭档（`engineer`）、**设计创作（`creator`）**。做视觉或交付物任务可直接切到「设计创作」。
- **5 个内置技能模板**（技能市场可一键安装，不限制工具交集）：
  - `visual-design`（视觉设计）：`design_render` 与 `image_generate` 的分工、版式纪律与自检流程。
  - `image-creation`（图片生成）：提示词结构、尺寸选择、负向提示词、参考图一致性。
  - `office-deliverables`（办公交付）：DOCX / XLSX / PPTX / PDF 的排版与数据规范。
  - `browser-automation`（浏览器自动化）：`snapshot → ref 操作 → wait 验证` 标准闭环。
  - `desktop-automation`（桌面自动化）：`observe → 锁定焦点 / ui_tree → 操作 → 再 observe` 安全闭环。
- **动态工作流指引**：系统提示词会按当前会话实际启用的工具面自动裁剪注入「视觉设计 / 文件办公 / 浏览器 / 电脑桌面」指引，被禁用的工具不会被模型幻觉调用。

## 2. 快速上手

1. 打开一个会话：做海报、UI 稿、品牌物料优先选 **「设计创作」** 预设；通用办公或自动化任务用 **「默认助手」** 即可。
2. （可选但推荐）在「MCP 与技能 → 技能市场」安装对应模板，例如 `visual-design` 或 `office-deliverables`。
3. 直接下需求，必要时附上输出路径、尺寸、品牌色和参考文件。可直接复制的示例：
   - **海报**：「给『Wexora 2.0 发布』做一张竖版科技风海报，主色 #2F6BFF，突出本地优先与五大智能体能力，输出 PNG 到 `output/launch-poster.png`。做完检查有没有文字截断。」
   - **配图 + 社媒卡**：「先用文生图生成一张无字的未来感玻璃质感底图（竖版 1024x1536，避免任何文字和水印），再把它作为背景用 `design_render` 叠加中文标题『本地优先的 AI 工作台』，输出 3:4 社媒卡。」
   - **季度汇报三件套**：「读取 `data/q4-sales.xlsx` 汇总数据，生成一份 10 页汇报 PPT（深色主题、含原生柱状图和指标卡页、每页写演讲者备注）和一份配套 Word 分析报告，页眉写部门名、开启页码。」
   - **网页自动化**：「用浏览器打开 https://example.com 的报名页，先 snapshot 找输入框，填入测试信息并勾选协议，提交前先截图给我看，不要直接点最终支付按钮。」
   - **桌面软件操作**：「打开记事本（或聚焦已打开的记事本窗口），用 `ui_tree` 找到编辑区，写入一段中文周报标题和三条要点，保存到桌面 `weekly.txt` 后再截图确认。」

---

## 3. 五大能力详解

### 3.1 视觉设计：`design_render`

把「精确排版 + 中文文字 + UI 结构」交给 HTML/Chromium 渲染，**不要用文生图模型画带中文的海报或界面**。

- **6 种模板与默认画布尺寸**：

  | template | 用途 | 默认尺寸（px） |
  |---|---|---|
  | `poster` | 竖版海报 | 1080 × 1440 |
  | `social-card` | 社媒卡片（小红书/公众号卡片等） | 1080 × 1440 |
  | `infographic` | 信息图 | 1200 × 1500 |
  | `cover` | 横幅封面（16:9） | 1600 × 900 |
  | `ui-mockup` | 桌面/Web UI 界面稿 | 1440 × 900 |
  | `brand-board` | 品牌视觉板（色板/字体/组件） | 1600 × 1000 |

- **6 套主题（`theme`）**：`minimal`、`dark-tech`、`editorial`、`gradient`、`fresh`、`ink`。
- **输出与自检**：
  - `format`：`png`（默认）/ `jpeg` / `pdf`；`scale` 清晰度倍数 1–3（默认 2）；`path` 扩展名会自动按 `format` 校正。
  - 默认同时保存同名可编辑 `.html` 源文件（`save_html: false` 可关闭）；自定义 HTML 可用 `html` 字符串或工作区内 `html_path`，并用 `css` 追加样式。
  - `items` 数组可传卡片/指标/色板数据（字段按模板读取 `title`/`label`/`value`/`text`/`color`/`tag`/`image`）。
  - 返回结果自带 `warnings`（文字截断、超出画布）并回传 1x 预览图给模型检查。看到 `warnings` 时模型应主动缩短文案、调大画布或拆页，而不是直接交付。
- **辅助工具**：`chart_svg`（多系列柱状/折线/面积/饼图/环形图与负值）、`image_svg`。

### 3.2 图片生成：`image_generate`

适合无字插画、质感底图、产品图、摄影风格场景，以及基于参考图的修改。

- **凭据自动解析顺序**（无需手动配齐所有变量）：
  1. 参数显式传入的 Key / `base_url`；
  2. `WEXORA_IMAGE_API_KEY` / `OPENAI_API_KEY`（环境变量或凭据服务）；
  3. 图像生成设置（`image-generation`）或 `WEXORA_IMAGE_PROVIDER`；
  4. **已配置的 LLM 提供方**：自动复用 OpenAI / Gemini 或兼容端点的密钥，并从模型列表里识别图像模型。
- **接口协议**：`provider` 默认 `auto`（也可强制 `openai` / `gemini`）。
  - OpenAI Images：`gpt-image` 系列不发送不被接受的 `response_format`；传 `reference_paths` 时走 `/images/edits` multipart 上传，配 `mask_path` 可做局部重绘；上游只返回 1 张但 `count` 更大时会自动补齐。
  - Gemini：`generateContent`（`inlineData` 输出），支持参考图与 `imageConfig.aspectRatio`。
- **常用参数**：
  - `size`：`1024x1024`（方图，默认）、`1536x1024`（横版）、`1024x1536`（竖版）。
  - `count`：1–4 张；`background: "transparent"` 透明背景（gpt-image 支持）；`output_format`：`png`/`jpeg`/`webp`。
  - `negative_prompt`：建议固定写 `text, letters, watermark, logo` 减少画面乱字。
  - 结果保存在 `output.paths`，首图默认回传预览（`preview: false` 可关）；内置限流/5xx 重试与图片 URL 逐跳 SSRF 防护。
- **黄金搭配**：`image_generate` 出无字底图 → `design_render` 用 `html` + `css`（或模板 `items[].image`）叠加精确中文标题与按钮。这样既有质感又不会有错字。

### 3.3 文件生成：`office_write` 等

统一入口 `office_write`（`format` 支持 `docx`、`xlsx`、`pptx`、`csv`、`pdf`），产出文件会自动进入右侧 **「交付物」** 面板，方便预览和下载。

- **Word（`docx`）**
  - 内容块 `paragraphs`：支持 level 1–3 多级标题、普通段落、表格（`headers` + 斑马纹）、图片（`type: "image"` + `image_path` + `width_cm`）、分页，以及 `quote`（引用）、`code`（代码块）、`callout`（提示框）。
  - 页眉页脚与页码：`title`（文档元数据/页眉）、`header_text`、`footer_text`、`page_numbers`（默认 true）。
- **Excel（`xlsx`）**
  - `sheets` 每个工作表支持：`title`（顶部合并标题横幅）、`headers`、`rows`、`widths`（列宽，支持自动列宽）、`freezeHeader`、`autoFilter`、`tabColor`、`columnFormats`（`text`/`number`/`int`/`currency`/`percent`/`date`）。
  - 公式直接写以 `=` 开头的字符串（如 `"=SUM(B2:B10)"`），或 `{ "formula": "...", "format": "currency" }` 对象；数值务必传 number 而非字符串。文件已开启打开时自动重算（`fullCalcOnLoad`）。
- **PPT（`pptx`）**
  - **10 套主题（`theme`）× 4 套预设（`preset`：`training`/`pitch`/`report`/`academic`）× 12 种版式（`layout`）**：
    `cover`、`section`、`content`、`quote`、`two-col`、`timeline`、`compare`、`table`、`image`、`metrics`、`chart`、`closing`。
  - 配图：`image`（PNG/JPG，自动 cover 裁剪嵌入）、`image_position`（`right`/`top`/`background`）、`image_caption`。
  - 指标卡：`metrics: [{ value, label, note }]`；原生可编辑矢量图表：`chart: { type: "bar" | "line", title, labels, values }`。
  - 每页可写 `notes`（演讲者备注）；内容过密时返回 `warnings` 提示拆页。默认页脚不再硬编码 `WEXORA`，可用 `footer_text` 自定义品牌名。
- **PDF 与 CSV**
  - `format: "pdf"`：支持 `paragraphs` 结构化内容块（`blocksToPrintHtml` 排版）或自定义 `html`（多栏、复杂视觉页），经 Chromium 高质量打印。
  - `format: "csv"`：传二维数组 `rows`。
- **辅助与读取**：`document_ingest` 解析已有文档，`sheet_calc` 做表格计算，`email_draft` 生成邮件草稿（只建草稿不直接发信），`chart_svg` 生成矢量图表。

### 3.4 浏览器自动化：`browser_cdp` 与 `browser_open`

- **找浏览器**：自动查找 Edge / Chrome，优先级为环境变量 → 常见安装路径 → Windows 注册表 `App Paths`，找不到时不再静默失败。
- **运行模式**：`headless` 默认 `false`（用户可见浏览器窗口，适合登录、扫码与监督操作）；`design_render` 等纯渲染任务内部使用独立 headless 实例，互不干扰。
- **稳定闭环**：`open` → `snapshot`（返回 `e1`、`e3` 等 `ref` 和页面正文摘录）→ `click` / `fill` / `select`（传 `ref` 或 `selector`）→ `wait` → `text` / `screenshot` 验证。
- **全部 action**：
  `open`、`tabs`、`new_tab`、`switch_tab`、`close_tab`、`snapshot`、`click`、`fill`、`type`、`select`、`press`、`scroll`、`wait`、`text`、`html`、`screenshot`、`pdf`、`upload`、`back`、`forward`、`reload`、`console`、`downloads`、`eval`、`close`。
- **关键细节**：
  - `fill` 对不可编辑目标（如误抓到 `<label>`）会明确报错，不会静默假成功；`press` 支持 `Control+a` 等组合键；`wait` 支持 selector / text / url 条件或 `ms` 固定等待。
  - `upload` 传 `files`（工作区内文件路径数组）给 `<input type="file">`；`screenshot` 支持 `full_page` 并回传图片预览；`pdf` 直接把网页存成 PDF。
  - 多标签用 `tabs` 查看 `target_id` / `index`，再 `switch_tab` / `close_tab`。
  - 传输层采用 Buffer `\0` 二进制安全分帧（不再截断 UTF-8），有命令超时与崩溃状态自动重置；导航与下载受 SSRF 与域名 allowlist 守卫。
- **`browser_open`**：用系统默认浏览器打开 URL，或打开受控浏览器供后续 CDP 接管。

### 3.5 电脑操作：`computer_use` 与细粒度桌面工具

适用于没有网页接口的本地 Windows 客户端软件。所有截图坐标均为屏幕物理像素（已做 DPI 感知），支持多显示器全虚拟屏。

- **统一入口 `computer_use`** 的 12 个 action：
  `observe`、`screenshot`、`click`、`move`、`drag`、`scroll`、`type`、`key`、`focus_window`、`window_list`、`ui_tree`、`ui_action`。
- **标准安全闭环**：
  1. **先看**：`observe`（返回压缩预览图、前台窗口标题/位置/尺寸、光标坐标和窗口列表）；找坐标不准时加 `grid: true` 叠加 100px 坐标网格，或用 `screenshot` 配 `window_title` / `width`+`height` 截指定窗口或区域。
  2. **锁定焦点**：`focus_window`（`window_title` 子串匹配，不区分大小写）或按 `pid`。
  3. **优先用控件树而不是盲点坐标**：
     - `ui_tree`：枚举目标窗口的可交互控件（名称、控件类型、AutomationId）。
     - `ui_action`：`ui_mode` 支持 `invoke`（点按钮）、`setValue`（写文本）、`toggle`（勾复选框）、`select`、`focus`、`click`；用 `name` 或更精确的 `automation_id` 指定控件，可用 `control_type`（如 `Button`/`Edit`）过滤。
     - 自动回退：老派控件不支持 ValuePattern 时自动「点击控件中心聚焦 → Ctrl+A → 粘贴」；不支持 InvokePattern 时回退鼠标点击控件中心。
  4. **键盘与鼠标**：`type` 对中文和长文本自动走剪贴板粘贴并**恢复原剪贴板**（`method` 可强制 `paste`/`keys`，`clear_first: true` 先清空输入框）；`key` 支持 `ENTER`、`ctrl+c`、`win+d`、`alt+f4` 等；坐标操作支持 `click`（`double_click`/`button`/`count`）、`drag`、`scroll`。
  5. **验证**：操作后再 `observe` 确认界面状态变化。
- **细粒度独立工具**（适合简单单步任务）：`screenshot`、`mouse_click`、`type_text`、`key_press`、`window_list`、`window_click`、`screen_record`（录制帧序列），另有 `ocr`、`tts` 与剪贴板读写工具。
- **底层保障**：Windows 操作统一通过临时 UTF-8 BOM `.ps1` + `-File` 执行 PowerShell（避免命令行引号转义与长度上限问题），控制台输出强制 UTF-8 修复中文乱码，参数用 argv 传递防注入，超时或中断时用 `taskkill` 清理进程树。

---

## 4. 权限与安全说明

| 工具 | 权限级别 / 审批策略 | 说明 |
|---|---|---|
| `design_render` | `write` / `always` | 涉及无头浏览器渲染与文件写入，默认每次请求确认（可在权限设置调整） |
| `computer_use` | `exec` / `always` | 可操控真实鼠标键盘与桌面软件，默认每次确认；建议人在场监督 |
| `image_generate` | 写入/网络权限 | 生成图片写入工作区，联网调用上游接口（SSRF 守卫） |
| `office_write` / `chart_svg` | `write` | 工作区内文件写入，路径逃逸与符号链接拦截、写前哈希/mtime 检查、原子写入 |
| `browser_cdp` | 网络/执行权限 | URL 可导航性校验、工作区文件访问约束、域名 allowlist |

通用保护：`read-only` 模式会拦截写入、执行与未注册工具；超过 50 KB 的大输出自动溢出落盘，避免撑爆上下文。

## 5. 89 个内置工具分组速查

- **文件与代码检索**：`read_file`、`write_file`、`edit_file`、`apply_patch`、`list_dir`、`glob`、`search_text`、`view_image`、`move_file`、`delete_file`、`stat`、`wait_for_change`、`index_workspace`、`semantic_search`
- **终端与后台任务**：`run_command`、`job_start`、`job_list`、`job_output`、`job_kill`、`run_interactive`
- **Git 与工作树**：`git_status`、`git_diff`、`git_log`、`git_checkpoint`、`git_commit`、`git_restore`、`git_merge_worktree`
- **网络与浏览器**：`web_fetch`、`web_search`、`browser_open`、`browser_cdp`
- **Windows 桌面与多媒体**：`computer_use`、`mouse_click`、`type_text`、`key_press`、`window_list`、`window_click`、`screenshot`、`ocr`、`screen_record`、`tts` 与剪贴板读写工具
- **办公、设计与创作**：`design_render`、`image_generate`、`office_write`、`chart_svg`、`image_svg`、`document_ingest`、`sheet_calc` 与 6 个 Notebook 工具
- **记忆、计划、子智能体与协同**：`memory_remember`、`memory_forget`、`memory_search`、`todo_write`、`plan_mode`、`plan_update`、`goal`、`ask_user_question`、`json_mode`、`json_output`、8 个子智能体工具、`skill` 与 `workflow_*`、日程 / 邮件草稿（`email_draft`）/ IM 通知（`im_send`）、`ssh_tunnel` 等
- **Bots 专属（6 个，普通会话不暴露）**：`bot_memory`、`bot_soul`、`bot_items`、`bot_automation`、`bot_reply`、`bot_worker`

> 普通会话 83 个 + Bots 专属 6 个 = 89 个静态内置工具（另有 MCP 动态工具与自定义 HTTP 工具）。分组口径与 README「89 个内置工具与过程透明」一致；运行 `npm run verify:capabilities` 可对五大核心能力做 30 项端到端自检。

## 6. 常见问题（FAQ）

1. **生图提示找不到 API Key？**
   优先在「设置 → 模型提供方」里确认已配置 OpenAI 或 Gemini 的 Key（会自动复用）；或设置环境变量 `WEXORA_IMAGE_API_KEY`（兼容接口地址可用 `WEXORA_IMAGE_URL` 或调用参数 `base_url`，提供方用 `WEXORA_IMAGE_PROVIDER`，模型可用 `WEXORA_IMAGE_MODEL` 或参数 `model` 指定）。
2. **海报或社媒卡文字太多被截断怎么办？**
   工具会自动在返回里给 `warnings`。可以缩短文案、拆成两张卡片、换更宽松的 `width`/`height`，或对自定义 `html` 调整字号与行距；模板本身用 `overflow: hidden` 固定画布，所以务必关注 `warnings` 而不是只看文件是否生成。
3. **网页自动化需要登录态或扫码？**
   保持 `headless` 默认（`false`）以可见模式打开浏览器，手动完成登录后让智能体继续用同一个浏览器实例操作；操作结束后可用 `action: "close"` 关闭受控浏览器。
4. **桌面点击位置偏了？**
   优先改用 `ui_tree` + `ui_action`（不受窗口移动和 DPI 缩放影响）；必须按坐标点击时，先 `observe`（`grid: true`）并参考返回的 `originX`/`originY` 与物理像素尺寸换算。
5. **为什么 `design_render` 和 `computer_use` 老是要我确认？**
   两者在权限表里默认是 `always` 确认（前者写文件并渲染网页，后者直接控制真实电脑）。信任任务时可在工具权限弹窗选择会话内允许，或在「设置 → 工具权限」调整对应策略。
