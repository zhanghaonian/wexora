<div align="center">

# Wexora

### 抵达未至之境 · 本地优先的智能体工作台

Run agents on your own machine. 在对话、工作区与 Bots 之间并行调度模型与工具，数据留在本机，装好就用。

[![Download](https://img.shields.io/badge/下载-Windows%20安装包-ffffff?style=for-the-badge&logo=windows&logoColor=000000)](https://gitcode.com/usctgf/wexora/releases/latest)
[![GitCode](https://img.shields.io/badge/GitCode-源码仓库-ff6a00?style=for-the-badge&logo=git&logoColor=ffffff)](https://gitcode.com/usctgf/wexora)
[![Website](https://img.shields.io/badge/官网-宣传页-0a0a0a?style=for-the-badge)](https://zhanghaonian.github.io/wexora/)

官网宣传页（可交互体验智能体）：https://zhanghaonian.github.io/wexora/

源码主镜像：https://gitcode.com/usctgf/wexora（GitHub：https://github.com/zhanghaonian/wexora）

![CI](https://img.shields.io/github/actions/workflow/status/zhanghaonian/wexora/ci.yml?label=CI&logo=github)
[![Release](https://img.shields.io/github/v/release/zhanghaonian/wexora?label=release)](https://github.com/zhanghaonian/wexora/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/zhanghaonian/wexora/total?label=downloads)](https://github.com/zhanghaonian/wexora/releases)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2022H2%2B-0078d4)
![License](https://img.shields.io/badge/license-MIT-2ea44f)

</div>

---

<p align="center">
  <img src="docs/assets/preview.png" alt="Wexora 桌面应用界面" width="760" />
</p>

> **v0.1.6 更新**：AI 智能搜索改为从魔搭 / Hugging Face / 内置技能市场发现新条目（不搜索本机已安装或已配置内容），结果可直接连接 / 配置 / 安装；市场连接保留 SSE 与认证字段、按传输校验必填参数、自动握手并热加载生效；重做品牌化 NSIS 安装界面；对话域插件并行加载、后端与建窗并行、内置浏览器代理按需启动，冷启动与完全加载明显更快。

## Ship with agents, on your own machine

Wexora 把对话、工具调用、工作区、MCP、技能与模型管理收进同一个 Windows 桌面应用（Electron 41 + React 18）。
后端只监听 `127.0.0.1` 并要求令牌鉴权，会话、凭据、技能与记忆全部落在本机。

- **一个安装包**：品牌化 NSIS 定制安装器（默认当前用户安装、无需管理员提权，微软雅黑 UI 与品牌头图 / 侧栏），内置自研后端、Rust 启动器与 `wexora-sandbox` 沙箱进程，无需预装 Node / Python；对话域插件并行加载与壳并行启动，安装后首次打开更快
- **模型自由**：7 种协议、12 家内置提供方、32 个目录模型，另支持自动发现、本地 Ollama 与任意兼容端点
- **真实工具链**：89 个静态注册内置工具（普通会话 83 个 + Bots 专属 6 个），外加 MCP 动态工具与声明式 HTTP 自定义工具
- **可控可回退**：Plan 逐行批注审批、Goal 预算循环、Enter 排队 / Ctrl+Enter 安全边界插话、运行中展开 / 回合结束自动折叠的过程组、按文件审阅变更与范围化回滚
- **开源可审计**：MIT 许可，参数级权限审批、Windows 受限令牌沙箱、SSRF 防护与 HMAC-SHA256 哈希链审计随仓库提供

## Orchestrate agents

| | 能力 | 说明 |
|---|---|---|
| ✦ | **多智能体编排** | `task` 4 种角色模板（researcher / implementer / reviewer / planner）与能力交集；`task_parallel` 最多 8 个任务、并发 1–4（`fail_fast`）；`orchestrate` 角色轮换编排；支持 worktree 与远程子智能体 |
| ▣ | **Bots（有身份的本地智能体）** | 独立 `data/bots/<folder>/` 家目录（`SOUL.md` / `MEMORY.md`），12 套模板、6 态工作项看板、定时/事件/Webhook 自动化（24h 补跑），5 类连接器与隔离 worktree worker |
| ◷ | **Plan、Goal 与非阻塞提问** | 计划提案落盘 `.wexora/plans/<id>.md`，支持预览 / 编辑 Markdown / 逐行批注与三种执行模式；`goal` 支持 Token 预算与最大轮次（默认上限 256 轮）；`ask_user_question` 提问卡支持「跳过全部」与「后台作答」，不阻塞 Agent 继续干活 |
| ⟳ | **排队、插话与范围化回滚** | `Enter` 排队到下一轮（当前回合结束自动执行、可撤回）；`Ctrl+Enter` 插话在当前工具批次完成后的安全边界注入（不打断进程）；检查点保留最近 10 个，回退支持「仅对话 / 仅文件 / 一起回退」预览，另有会话分叉（fork）与 `diff.revertEdit` |
| ◈ | **记忆与上下文治理** | global / workspace / session 三作用域记忆，中文二元分词 + 256 维哈希向量混合检索（无需外部 embedding）；上下文压力分档提示、80% 窗口自动压缩与手动 `/compact`（只折叠模型上下文，不删聊天记录） |
| ⟁ | **工作流与自动化** | 12 种节点（tool / llm / branch / present / wait / http / foreach / loop / parallel / checkpoint / subagent / subworkflow）、4 套模板，文件 / 消息 / Webhook 触发与 5 段 cron（最短间隔 10 秒） |

## Your dev loop, agentified

<details>
<summary><b>89 个内置工具与过程透明</b> — 真实工具名、写前观察、原子写入与溢出保护</summary>

> 五大核心能力（设计、生图、Office 文件、浏览器自动化、电脑操作）的团队上手指南见 [docs/AGENT-CAPABILITIES-GUIDE.md](docs/AGENT-CAPABILITIES-GUIDE.md)。

- **文件与代码检索**：`read_file`、`write_file`、`edit_file`、`apply_patch`、`list_dir`、`glob`、`search_text`、`view_image`、`move_file`、`delete_file`、`stat`、`wait_for_change`，以及 `index_workspace` + `semantic_search`（40 行分块、本地哈希向量）
- **终端与后台任务**：`run_command`（可转后台 job）、`job_start / job_list / job_output / job_kill`（最多 4 个并发任务、512 KiB 环形缓冲）、`run_interactive` 持久交互式 PTY
- **Git 与工作树**：`git_status`、`git_diff`、`git_log`、`git_checkpoint`、`git_commit`、`git_restore`、`git_merge_worktree`
- **网络与浏览器**：`web_fetch`（支持 `render=true` CDP 渲染）、`web_search`（DuckDuckGo → Bing 回退）、`browser_open`（系统浏览器或受控浏览器双模式）、`browser_cdp`（Chrome / Edge 自动发现与注册表定位、二进制安全分帧、多标签、元素快照 ref / CSS / 文本定位、点击 / 填充 / 下拉选择 / 组合键 / 滚动 / 条件等待 / 文件上传 / 截图回传 / 导出 PDF / 控制台日志与下载记录，崩溃自动重建，SSRF 与域名 allowlist 守卫）
- **Windows 桌面与多媒体**：剪贴板读写、`computer_use` 桌面统一闭环（observe 截图+网格坐标 / focus_window 聚焦 / ui_tree 控件枚举 / ui_action 原生 Invoke·ValuePattern 与回退点击、setValue、type、key），以及细粒度 `mouse_click` / `type_text`（中文与长文本剪贴板粘贴后恢复原剪贴板）/ `key_press`（支持 `ctrl+c`、`win+d` 组合键）/ `window_list`（UTF-8 无乱码）/ `window_click`、`screenshot`（多显示器虚拟屏 / 区域 / 窗口截图并回传压缩预览）、`ocr`、`screen_record`、`tts`
- **办公、设计与创作**：`design_render` 视觉渲染器（6 种模板 poster / social-card / infographic / cover / ui-mockup / brand-board × 6 套主题 × 自定义 HTML，输出 PNG / JPEG / PDF 并保留可编辑 HTML，自动检测文字截断/超出版心，回传预览供模型自检）；`image_generate`（OpenAI Images 含 `/images/edits` 参考图/蒙版编辑 + Gemini 原生图像模型，自动复用已配置 LLM 提供方密钥或 `WEXORA_IMAGE_API_KEY` / `OPENAI_API_KEY`，支持多图、透明背景与预览回传）；`office_write` 生成 DOCX（多级标题 / 图片嵌入 / 引用代码块 / 页眉页脚页码）/ CSV / XLSX（公式 / 货币百分比日期格式 / 自动列宽 / 筛选合并）/ PPTX（**10 主题 × 12 版式 × 4 预设**，支持配图 cover 裁剪、原生矢量 chart、metrics 卡片、notes 演讲者备注）/ PDF；`chart_svg`（多系列柱状 / 折线 / 面积 / 饼图 / 环形图与负值），`image_svg`、`document_ingest`、`sheet_calc` 与 6 个 Notebook 工具
- **记忆、计划与子智能体**：`memory_remember / forget / search`、`todo_write`、`plan_mode`、`plan_update`、`goal`、`ask_user_question`、`json_mode`、`json_output`，8 个子智能体工具与技能 / 工作流 / 日程 / 邮件草稿 / IM 通知 / SSH 隧道工具（`email_draft` 只建草稿不直接发信，`im_send` 走飞书 / 钉钉 / 企业微信 Webhook）
- **Bots 专属 6 工具**：`bot_memory`、`bot_soul`、`bot_items`、`bot_automation`、`bot_reply`、`bot_worker`（普通会话不暴露）
- **工具写保护**：路径与符号链接逃逸拦截、写入前哈希/mtime 外部修改观察、原子写入、超过 50 KB 大输出自动溢出落盘；`read-only` 模式拦截写入、执行、网络与未注册工具
- **对话呈现三档可调**：「简洁」（默认收起过程组）/「含思考」/「完整过程」；回合尾部「本轮变更」卡支持 diff 展开、标记已审（`已审`）与撤回文件修改

</details>

<details>
<summary><b>对话交互与桌面工作区</b> — 与宣传页演示完全同源</summary>

- **右侧 12 类面板**：开始（guide）、工作区文件、交付物、终端、浏览器、工具、大纲（Todo 进度 + 提问时间线跳转 + 交付物汇总）、变更（单轮 / 累计净变更范围与接受/撤销）、预览、侧边支线聊天、Bot Home 与群聊房间
- **侧边栏 3 大页面入口**：「智能体」（18 个页签）、「机器人」（10 个页签）、「MCP 与技能」（3 个页签 + AI 智能搜索）
- **消息引用与追溯**：`@` 引用最多 12 个会话或 8 个文件；执行轨迹 `trace` / 火焰图 `traceTree`；`needsMe.list` 汇总跨会话待你处理事项
- **快捷键**：`Ctrl+K` 命令面板、`Ctrl+P` 工作区文件跳转、`Ctrl+Alt+B` 右侧面板、`Ctrl+T` 浏览器、`Ctrl+\`` 终端、`Ctrl+,` 设置、`Super+Shift+W` 全局唤醒；审批卡支持 `1` / `2` 快捷决策
- **原生桌面能力**：Electron 原生窗口、系统托盘、系统通知、开机自启、`electron-updater` 检查发布更新；全局 5 套内置 Agent 预设（默认助手 / 规划顾问 / 研究助手 / 工程搭档 / 设计创作）；0.1.6 对话域插件并行加载、后端解析与建窗并行、健康轮询加快、内置浏览器代理按需启动、预生成 16 / 96 尺寸图标

</details>

<details>
<summary><b>MCP、技能与自定义工具</b> — 三层扩展生态（非插件市场）</summary>

- **MCP**：`stdio` / `http`（Streamable HTTP）/ `sse` 三种传输；`none` / `bearer` / `oauth2` / `authorizationCode` / `device` 五种认证（OAuth2 PKCE + 自动刷新）；工具 allowlist、域名 allowlist、roots / sampling / elicitation 支持；市场源接入 ModelScope 与 Hugging Face，一键连接支持填写 headers / env 与 Bearer 认证（令牌入本机凭据库），连接后自动握手拉回工具清单并热加载生效；工具以 `mcp__<server>__<tool>` 注入会话
- **AI 智能搜索**：用自然语言从魔搭社区 / Hugging Face / 内置技能市场检索新的 MCP 与技能（不搜索已安装或已连接的本机配置），内置中文 bigram / 同义词 / 拼写容错与「名称 / 标签 / 工具 / 说明」字段加权；检测到已配置模型时再做语义再排序与推荐理由，未配置时自动回退市场语义匹配，结果可直接连接 / 配置 / 安装
- **技能（Skills）**：用户层 `data/skills.json`、工作区层 `.alpha/skills/<slug>/SKILL.md`、全局层 `<dataDir>/skills/SKILL.md` 三层优先级合并，最多 8 个常驻且合计不超过 20,000 字符；内置 9 个模板（code-review / daily-report / data-analysis / doc-writing，以及新增的 visual-design / image-creation / office-deliverables / browser-automation / desktop-automation）与 ModelScope / Hugging Face 导入、版本回滚，支持 `skill` 调用与 `skill_capture` 沉淀
- **自定义 HTTP 工具**：声明式定义接口、参数 schema 与鉴权，URL/Header/Body 支持 `{{args.key}}` 占位与 `$ref:` 凭据库引用（凭据不落明文配置）
- **预设治理**：`wexora-v2` 配置（14 个配置块），优先级 `workspace > user > builtin`；支持评测集发布门禁与灰度金丝雀回滚。仓库另提供本地 SPDX-2.3 SBOM 生成与校验（`agent-p2:verify` 中的本地供应链核验脚本），与第三方插件安装无关

</details>

<details>
<summary><b>模型接入</b> — 7 种协议、12 家提供方、32 个目录模型</summary>

- **7 种协议**：`openai-completions`、`openai-responses`、`anthropic-messages`、`ollama`、`gemini-generateContent`、`azure-openai`、`bedrock-converse`
- **自动发现模型清单**：支持 `openai-completions`、`openai-responses`、`anthropic-messages`、`ollama` 四类协议在线拉取模型列表（目录中 Ollama 与 Azure 默认 `models: []`，靠发现填充）
- **12 家内置提供方（32 个目录模型）**：DeepSeek（2）、LongCat（3）、OpenAI（6）、Anthropic（4）、Qwen（3）、Moonshot（3）、Zhipu（3）、MiniMax（2）、Gemini（3）、AWS Bedrock（3），以及 Ollama 与 Azure OpenAI（动态发现）
- **稳定性与成本控制**：最多 5 次指数退避重试；**降级链只在首 token 产出前生效**（已开始流式输出后不静默换模型）；Anthropic 主链路 prompt caching；上下文占用到约 80% 窗口自动 compact
- **模型对比与 Agent 预设**：`modelCompare` 为**串行**对比（最多 6 个模型，便于对照输出质量与成本；需要并行执行任务请用 `task_parallel`）；5 套内置预设开箱即用

</details>

<details>
<summary><b>Bots：有身份的本地智能体团队</b></summary>

- **家目录与人格**：`data/bots/<folder>/` 下维护 `SOUL.md`（8 KB 上限）与 `MEMORY.md`（4 KB 上限），自动生成 `AGENTS.md` / `CLAUDE.md`；提供 **12 套模板**（从模板创建的工作流自动化默认 `enabled: false`，避免未经确认自动跑）
- **5 类运行期连接器**：`webhook`、`feishu`（飞书）、`lark`（Lark）、`telegram`、`github`（不含邮件 / Slack / Discord 运行期连接器）
- **自动化触发**：`schedule`（`interval` / `daily` / `weekdays` / `weekly` / `cron` / `rrule`，支持 24 小时补跑）、`event`、`webhook`（`/api/bot-hook/<token>`，HMAC-SHA256 签名校验）；支持 `lookAround` 环境感知与 `memoryUpkeep` 记忆整理
- **工作项与执行隔离**：工作项状态 `planned / working / waiting / needs_you / done / canceled`；`bot_worker` 在独立分支 `bot/<folder>/<item>-n` 的 worktree 中干活；Bot 房间支持 `@botName` 定向派活
- **迁移导入**：支持从 OpenClaw / Hermes / OpenBot 导入（当前不提供反向导出 RPC）

</details>

<details>
<summary><b>安全、权限与治理</b></summary>

- **三档访问模式**：`read-only`（仅可查看）/ `workspace-write`（工作区内修改，默认）/ `danger-full-access`（完全权限，切换前风险确认）
- **三种信任来源**：`local` / `server` / `auto`；`server` 来源会话会被强制收敛为 `workspace-write` 且禁 shell、禁网络
- **审批与规则**：工具参数级 `allow / ask / deny` 规则；会话级批准在当前回合结束时清空，不跨回合遗留；PowerShell `-EncodedCommand` 会按 UTF-16LE 解码后做危险命令扫描
- **网络与 SSRF 防护**：出站域名 allowlist + `urlGuard` 拦截内网/元数据地址请求（仅显式设置 `WEXORA_TOOL_ALLOW_PRIVATE_HOSTS=1` 才放行）
- **Windows 内核级沙箱**：Rust `wexora-sandbox.exe` 使用 Job Object + `CreateRestrictedToken`（`WRITE_RESTRICTED` 仅对工作区与临时目录授予写 ACE），沙箱不可用时**失败关闭**（退出码 127，绝不裸奔执行）；非 Windows 平台为普通进程派生
- **凭据与审计**：凭据以 AES-256-GCM 信封加密，主密钥由 Windows DPAPI（CurrentUser）保护并支持密钥轮换（`.credential-key.dpapi`）；审计写入 `audit.jsonl` 的 **HMAC-SHA256 哈希链**（8 MB 轮转并保留锚点、敏感字段脱敏）；恢复备份前自动生成恢复前快照

</details>

## Built for agents, not retrofitted

| Capability | Wexora | Web wrappers / CLI kits |
|---|---|---|
| 数据留在本地，仅监听 `127.0.0.1` + 令牌鉴权 | ✓ | — |
| 单安装包，零外部运行时依赖 | ✓ | — |
| 7 种模型协议 / 12 家提供方 / 32 目录模型 | ✓ | Limited |
| 89 内置工具 + MCP / 技能 / HTTP 自定义工具 | ✓ | Partial |
| Plan 逐行批注 + Goal 循环 + 排队/安全边界插话 | ✓ | — |
| 有身份的 Bots + worktree worker + 定时/连接器 | ✓ | — |
| 三档权限 + 受限令牌沙箱 + SSRF 防护 + HMAC 审计链 | ✓ | Limited |
| 原生窗口 / 托盘 / Ctrl+K 命令面板 / 自动更新 | ✓ | — |
| MIT 开源，可审计可贡献 | ✓ | — |

## Get Wexora

- **官方网站**：<https://zhanghaonian.github.io/wexora/>（自动展示最新版本、安装包直链与更新日志，内嵌可交互的真实同源演示）
- **源码仓库**：[GitCode](https://gitcode.com/usctgf/wexora)（主镜像） / [GitHub](https://github.com/zhanghaonian/wexora)
- **Windows 安装包**：[GitCode Releases](https://gitcode.com/usctgf/wexora/releases/latest)（国内直链，推荐） / [GitHub Releases](https://github.com/zhanghaonian/wexora/releases)（海外镜像） — 下载 `Wexora-Setup-0.1.6.exe` 安装（品牌化 NSIS 非一键模式，可自定义安装目录，默认当前用户安装跳过提权；安装器会通过 `WM_CLOSE` / 必要时 `taskkill` 先关闭正在运行的 Wexora，安装完成默认勾选 README 链接）
- **应用内更新**：设置 → 系统 → 版本更新，启动后自动检查，有新版本可直接下载并一键安装重启

首次安装若出现 SmartScreen「无法识别的应用」，选择「更多信息 → 仍要运行」即可（安装包为自签证书）。
当前 Release 工作流（`.github/workflows/release.yml`）发布 **Windows x64** 安装包；跨平台工作流（`cross-platform.yml`）只做 macOS / Linux 检查与 Linux 目录打包验证，不提供 macOS / Linux 正式安装包。

## 快速开始

需要 Node 20+（建议 22+）与 Rust 工具链（编译启动器与 `wexora-sandbox` 沙箱辅助进程）。

```powershell
npm install
npm run dev        # 开发模式：构建后端 + 并行启动 Vite 前端、后端服务与 Electron 壳

# 质量检查与测试（均来自 package.json 实际脚本）
npm run check      # 分层边界 / 协议兼容 / 闭包与钉版检查 + 三端 tsc --noEmit + RPC 契约
npm test           # Vitest 单元测试
npm run verify:all # 汇总验证脚本（scripts/run-verify.mjs）
npm run docs:check # 文档相对链接与 dsh 客户端栈版本一致性检查

# 打包（Windows）
npm run pack       # 仅产出未安装目录包（build-exe.ps1 -Dir，适合快速验证）
npm run dist       # 完整构建 NSIS 安装包（scripts/build-exe.ps1），产物在 dist/ 下
```

构建、签名与排障见 [CONTRIBUTING.md](CONTRIBUTING.md)，运维与发布见 [docs/OPS.md](docs/OPS.md)。

## FAQ

**数据会上传吗？** 不会上传到我们的服务器（我们没有云端托管后端）。后端只绑定 `127.0.0.1`，会话、工作区、凭据、技能与记忆全部落在本机；只有当你主动调用云端模型 API 或使用联网检索工具时，相关提示词/查询才会发给你所选的提供方。

**需要装 Node / Python 吗？** 作为最终用户不需要。安装包内置后端运行时依赖（经 `collect:server` 精简收集）、Rust 启动器与沙箱辅助进程。只有从源码开发才需要 Node 与 Rust。

**支持哪些扩展方式？有插件市场吗？** 当前扩展走三条正式通道：**MCP 服务**（`stdio` / `http` / `sse`，工具名 `mcp__<server>__<tool>`）、**技能**（三层 `SKILL.md` 目录/JSON 来源）、**声明式 HTTP 自定义工具**（`{{args.key}}` + `$ref:` 凭据引用）。没有独立的第三方插件安装市场；SBOM 校验是本地供应链治理工具，不是插件安装器。

**Bots 能接哪些聊天渠道？** 运行期连接器为 `webhook`、`feishu`、`lark`、`telegram`、`github` 五种，出站 IM 通知工具 `im_send` 额外支持钉钉和企业微信 Webhook。不支持 Gmail 收发或 Slack / Discord 运行期连接器；`email_draft` 只生成本地邮件草稿。

**支持哪些模型？** 7 种协议、12 家内置提供方共 32 个目录模型，全部 7 类协议均支持在线发现模型清单与本地 Ollama。

**是免费的吗？** 是。MIT 许可，完全免费开源；只需自备所用模型的 API 凭据或本地模型。

## 参与贡献

欢迎 Issue 与 Pull Request，贡献前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下联系。

## 许可证

[MIT](LICENSE) © Wexora
