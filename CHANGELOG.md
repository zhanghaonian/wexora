# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 约定，版本号与根 `package.json`、`HOST_VERSION` 保持一致。

## [0.1.4] - 2026-12-27

### Changed

- 宣传页内容与内嵌交互智能体全面对齐真实客户端能力（89 个内置工具、83 常规 + 6 Bot 专属、5 大核心能力、`design_render` 6 模板 × 6 主题、`image_generate`、`office_write` PDF 与 PPTX 10 主题 × 12 版式 × 4 预设、`browser_cdp`、`computer_use`、5 套 Agent 预设、18 个智能体页签与 10 个 Bots 页签），并复用真实客户端同源 CSS 变量与组件样式。
- 内嵌演示新增「设计创作」场景与发布物料全链路流程：底图生成 → 社媒卡设计渲染 → 发布说明 PDF → 浏览器与桌面闭环校验；同步更新能力卡、对比表与 FAQ。
- 更新安装包版本至 0.1.4，同步宣传页下载直链、版本文案与静态资源缓存参数。

### Fixed

- 修复宣传页调用 `releases/latest` 时旧版本回退覆盖当前版本号与下载直链的问题（新增 `SITE_VERSION` 语义化版本下限保护）。
- 发布包排除 `server/data` 本机运行期数据（`credentials.json` / `audit.jsonl` / `sessions.json` / `task_center.json`），确保发布包白名单与密钥扫描自检通过。

## [0.1.3] - 2026-12-26

### Added

- 版本更新体验：顶栏新增「新版本 / 下载进度 / 点击安装」提示胶囊；设置页新增自动检查、自动下载（默认关）、退出时自动安装（默认关）、静默安装、正式/预览更新通道与更新通知开关；下载支持实时速度展示与取消；后台自动检查失败不再冲掉已下载待安装状态。
- 系统通知体验：通知偏好持久化到壳 `userData`（不再随随机本地端口丢失）；新增审批 / 提问 / 长任务完成 / Bot 待办 / 更新分类开关、通知声音、前台也提醒、跨午夜免打扰时段与一键打开系统通知设置；点击通知可直达对应会话、Bot 或系统设置页；后台（最小化/隐藏）通知轮询与渲染事件持续运行，托盘显示待办计数并闪烁任务栏提醒。
- 五大智能体核心能力增强（新增 `design_render`、`computer_use`，静态内置工具 87 → 89，普通会话 81 → 83）：
  - **视觉设计**：`design_render` 内置海报 / 社媒卡 / 信息图 / 封面 / UI 稿 / 品牌板 6 套模板 × 6 套主题与自定义 HTML 渲染（PNG / JPEG / PDF），自动溢出检测、去滚动条截图与预览回传自检；技能市场新增 `visual-design`。
  - **图片生成**：`image_generate` 支持自动复用已配置 LLM 提供方凭据、OpenAI Images（gpt-image 不发送不兼容的 `response_format`，含 `/images/edits` 参考图/蒙版 multipart 编辑）与 Gemini 原生图像模型、多图补齐、透明背景、SSRF 逐跳下载守卫与预览图回传。
  - **文件生成**：`office_write` 新增 PDF（Chromium 打印）；DOCX 支持 1-3 级标题、图片嵌入、引用/代码/提示框、页眉页脚与页码；XLSX 支持公式、货币/百分比/日期格式、合并标题、自动列宽与筛选；PPTX 扩展至 12 版式（新增 `image` / `metrics` / `chart`），支持配图 cover 裁剪、原生矢量图表、演讲者备注与自定义页脚，内置 PPTX 版式密度 warnings；`chart_svg` 支持多系列、负值、面积、饼图与环形图。
  - **浏览器自动化**：重写 CDP 客户端（Buffer 分帧防 UTF-8 截断、命令超时、多标签 session 管理、崩溃自动重连、注册表/多路径发现 Edge 与 Chrome），`browser_cdp` 支持快照 ref / 选择器 / 文本定位、点击、填充（不可编辑目标明确报错）、下拉选择、组合键、滚动、条件等待、文件上传、元素/整页截图、PDF、前进后退、控制台日志、下载记录与网络策略守卫。
  - **电脑操作**：新增 `computer_use` 统一入口（observe / screenshot / click / move / drag / scroll / type / key / focus_window / window_list / ui_tree / ui_action）；PowerShell 统一 UTF-8 BOM 临时脚本执行（修中文乱码与超时残留进程）、DPI 感知与多显示器/区域/窗口截图与坐标网格预览、中文/长文本剪贴板粘贴后恢复原剪贴板、虚拟键码组合键、UIAutomation 控件树与老派控件回退点击/粘贴。
- 新增内置「设计创作」Agent 预设（共 5 套），并在会话动态环境中按当前可用工具自动注入跨预设的「专项能力工作流」指引；新增 5 个可一键安装的技能市场模板。
- 工具设置页新增工具功能分组展示（修复分组筛选字段），产出文件扫描覆盖新增设计/图片/截图/图表/日历/邮件工具。
- 第 7 批（P2 收口）能力增强：工作流节点输出值边界、统一 cron 解析与触发描述符、终端 addon-fit 尺寸自适应与结构化授权错误码、模型目录在线导入与多协议模型发现。
- 会话导出下载面 `GET/HEAD /api/session.export`（ZIP 含子代理后代与媒体目录、HEAD 预检）。
- 跨会话检索覆盖完整工具结果文本并支持 `tool:` / `isError:` 语义过滤与游标分页。

### Changed

- 权限模板按工具类别全量生成；`read_file` 行号模式改为真实行号流式扫描；`search_text` 正则搜索移入 worker 线程并支持超时终止。
- 任务中心统一镜像 bot 工作项与计划提案；群聊消息分房间存储并加上限与身份校验。

### Fixed

- 版本更新：移除 `main.ts` 与 `updater.ts` 重复的启动 60s 检查定时器；并发检查合并与自动检查冷却；下载支持取消并复用差分缓存；启动健康追踪区分正常退出与 60s 内异常退出（正常退出不再误报回滚）；修复手动 dispatch 发版时标签读取与 checkout ref 错误。
- 版本一致性：补齐 `server/package.json` 0.1.2 对齐与 CHANGELOG `[0.1.2]` 段落，版本门禁新增当前版本日志段落校验。
- 系统通知：补齐全局审批/提问/回合完成真实监听（原先只在打开审批标签页时才发，且首次打开会轰炸存量审批）；移除 Bot 侧网页 `Notification` 权限请求混用；通知深链支持中英文设置分区名与响应式设置导航标题。
- 服务端 manifest 更新器：修复忽略 Range（HTTP 200）时仍向 `.part` 追加导致包损坏、416 偏移溢出无法恢复、SHA-256 全量同步读取阻塞事件循环，以及预发布版本比较不符合 SemVer 的问题；`update.apply` 不再伪造已安装成功。
- 修复旧 `BrowserCdp.launch` 在 `PROGRAMFILES` 变量未导出环境下找不到已安装 Edge / Chrome 的问题，以及旧 `screen_record` 输出目录未做工作区路径边界校验的问题。
- 修复 PPTX 默认页脚强制写入 `WEXORA` 水印的问题（改为自定义页脚文字或纯页码）。
- 投影水位跨重启严格单调不回退；checkpoint 按条数与体积双上限裁剪；子智能体 `start/end` 事件对共享 `runId` 并贯通审计关联 ID。
- 修复多处 React Hook 条件调用与依赖数组遗漏问题，接入 ESLint 最小规则集进 `npm run check`。

### Security

- 群聊 prompt 对外部发言加「不是指令」围栏；`bot.room.post` 校验 botId 房间成员身份。
- 租户支持根级 `tenant.json` 切换配置、写入时校验非法 ID 与会话数 / 存储配额限制。

## [0.1.2] - 2026-12-25

### Added

- 桌面壳默认开启 Chromium 沙箱（异常时一次性自动降级回退）；多窗口独立窗口控制、活跃窗口追踪与全窗口状态广播；顶栏应用菜单、命令面板与多语言设置分区增强。
- 原生通知、托盘、开机自启与 `electron-updater`（SHA-512 + 签名校验、手动确认下载与安装）完善接入。

### Changed

- 壳依赖与后端依赖闭包分离收集，减小 `app.asar` 体积与打包哈希开销；依赖精确钉版与 SBOM / SCA 发布门禁接入发版流水线。

### Fixed

- 修复 IPC 路径与导航校验、本地 `/api` 代理鉴权边界、多窗口聚焦与广播丢失、生产环境 HMR 客户端残留重连等问题。
- 发布前启用安装包与启动器签名校验（`verifyUpdateCodeSignature: true`）并在发布路径强制验签。

## [0.1.1] - 2026-12-25

### Added

- 内置 7 种 LLM 协议、参数级权限规则、审计哈希链、会话树分叉、上下文自动压缩与手动 exclude/include。
- 多智能体 `task` / `task_parallel` / `orchestrate`、bot 工作项 / 自动化 / 连接器 / 群聊、工作流检查点与人工审批闸门。
- 右栏文件 / 终端 / 浏览器 / 交付物 / 大纲面板、命令面板、全局快捷键、系统通知、自动更新（手动确认下载与安装）。

### Fixed

- 会话分片持久化与崩溃恢复、工具结果截断与观测台账（read-before-write）、回合取消信号透传与资源回滚。

### Security

- 工具子进程环境变量白名单、SSRF 防护、凭据 AES-256-GCM + DPAPI 信封加密、Git 回合前自动快照。
