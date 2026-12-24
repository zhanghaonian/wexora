<div align="center">

# Wexora

### 抵达未至之境 · 本地优先的智能体工作台

Run agents on your own machine. 在对话、工作区与 Bots 之间并行调度模型与工具，数据留在本机，装好就用。

[![Download](https://img.shields.io/badge/下载-Windows%20安装包-ffffff?style=for-the-badge&logo=windows&logoColor=000000)](https://github.com/zhanghaonian/wexora/releases/latest)
[![Website](https://img.shields.io/badge/官网-宣传页-0a0a0a?style=for-the-badge)](https://zhanghaonian.github.io/wexora/)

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

## Ship with agents, on your own machine

Wexora 把对话、工具调用、工作区、MCP 与模型管理收进同一个 Windows 桌面应用。
后端只监听 `127.0.0.1`，会话、凭据、技能与记忆全部落在本机——断网也能打开界面、翻历史、读文档。

- **一个安装包**：内置自研后端、Rust 启动器与沙箱辅助进程，无需预装 Node / Python，双击即用
- **模型自由**：7 种协议、12 家提供方，凭据本机加密，换一家不用改代码
- **能力完整**：80+ 内置工具、MCP / 技能 / 插件三层扩展、有身份的 Bots、工作流与定时任务
- **开源可审计**：MIT 许可，参数级权限审批、沙箱与哈希链审计日志随仓库提供

## Orchestrate agents

| | 能力 | 说明 |
|---|---|---|
| ✦ | **多智能体编排** | 子智能体能力交集与预算继承；多角色共享记忆与结构化产物，支持单角色重试 |
| ▣ | **Bots（有身份的本地智能体）** | 独立 home + `SOUL.md` / `MEMORY.md`，工作项看板，interval / cron / rrule 自动化（24h 补跑），Webhook / Telegram / 飞书 / GitHub 连接器 |
| ◷ | **计划、目标与任务板** | DAG 计划与人工审批闸门、目标 Token 预算、会话检查点与回滚（保留最近 10 个） |
| ◈ | **记忆与上下文治理** | global / workspace / session 三作用域事实记忆，上下文预算环、自动 compact、`WEXORA.md` / `AGENTS.md` 提示词分层 |
| ⟳ | **工作流与自动化** | 12 种工作流节点（tool / llm / branch / present / wait / http / foreach / loop / parallel / checkpoint / subagent / subworkflow）、cron 与任务中心 |

## Your dev loop, agentified

<details>
<summary><b>对话与工具</b> — 80+ 内置工具，过程全程可见</summary>

- 多轮流式输出、随时中断、会话搜索 / 置顶 / 导出 Markdown / 分叉（fork）、多模型并行
- 文件读写与 `apply_patch`、命令执行、代码搜索、Git 操作、网页抓取与搜索、语义检索
- 办公文档读写（DOCX / XLSX / PPTX）、PPT 10 套配色 × 8 种版式模板、OCR、截图、录屏、SVG 图表、TTS、浏览器 CDP、电脑操作、Notebook 执行
- 工具调用以过程组形式摊在对话流里：每一步调了什么、返回了什么，都看得见

</details>

<details>
<summary><b>MCP、技能与插件</b> — 即装即生效</summary>

- MCP 三种传输（`stdio` / `http` / `sse`），工具级 allowlist、域名 allowlist、OAuth2 刷新、连接状态可视
- 本地技能 `<名字>/SKILL.md`，用户 / 工作区 / 全局三层来源，按文件指纹缓存，导入立刻对智能体可见
- 插件市场：zip / GitHub release 资产安装、依赖安装、健康分与 SBOM 校验

</details>

<details>
<summary><b>模型接入</b> — 7 种协议、12 家提供方</summary>

- OpenAI Completions / Responses、Anthropic Messages、Ollama、Gemini、Azure OpenAI、AWS Bedrock
- 内置 DeepSeek、OpenAI、Anthropic、Qwen、Moonshot、Zhipu、MiniMax、Ollama、Gemini、Azure、Bedrock、LongCat 目录
- 自动发现模型清单、reasoning 回灌、thinking budget、prompt caching、模型对比与降级可观测
- Agent 预设：系统提示、模型、技能、权限一次配好，随时复用

</details>

<details>
<summary><b>工作区、预览与桌面能力</b></summary>

- 会话级工作区，原生目录选择与路径打开；右侧面板「开始 / 工作区文件 / 交付物 / 终端 / 浏览器 / 群聊」，支持拖拽、分屏与全屏
- 原生窗口、Windows 标题栏、系统托盘、原生菜单、命令面板（Ctrl+P）、多标签与多窗口、专注模式
- 系统通知、开机自启、全局快捷键、`electron-updater` 自动检查 GitHub Releases 一键升级

</details>

<details>
<summary><b>安全、权限与治理</b></summary>

- 三档访问模式：仅可查看 / 工作区内修改（默认）/ 完全权限（切前风险确认）
- 参数级 allow / ask / deny 规则、单次授权账本、危险命令分类、网络出站 allowlist
- 插件子进程隔离、Windows Rust Job Object 沙箱（随包分发并 SHA256 校验）、路径越界拒绝
- 凭据 AES + DPAPI 本机加密、RPC 令牌鉴权、哈希链审计（字段级脱敏、轮转导出）、一键备份与恢复

</details>

## Built for agents, not retrofitted

| Capability | Wexora | Web wrappers / CLI kits |
|---|---|---|
| 数据留在本地，仅监听 `127.0.0.1` | ✓ | — |
| 单安装包，零外部运行时依赖 | ✓ | — |
| 7 种模型协议 / 12 家提供方 | ✓ | Limited |
| 80+ 工具 + MCP / 技能 / 插件 | ✓ | Partial |
| 有身份的 Bots + 定时 / 连接器 | ✓ | — |
| 三档权限 + 参数级审批 + 沙箱 + 审计链 | ✓ | Limited |
| 原生窗口 / 托盘 / 命令面板 / 自动更新 | ✓ | — |
| MIT 开源，可审计可贡献 | ✓ | — |

## Get Wexora

- **官方网站**：<https://zhanghaonian.github.io/wexora/>（自动展示最新版本、安装包直链与更新日志）
- **Windows 安装包**：[GitHub Releases](https://github.com/zhanghaonian/wexora/releases/latest) — 下载 `Wexora-Setup-<version>.exe`，双击安装
- **应用内更新**：设置 → 系统 → 版本更新，启动后自动检查，有新版本可直接下载并一键安装重启

首次安装若出现 SmartScreen「无法识别的应用」，选择「更多信息 → 仍要运行」即可（安装包为自签证书）。

## 快速开始

需要 Node 18+（建议 20+）与 Rust 工具链（编译桌面启动器）。

```powershell
npm install
npm run dev        # 开发模式：前端热更新 + 桌面壳
npm run dist       # 打包 Windows 安装包，产物在 dist/ 下
```

构建、签名与排障见 [CONTRIBUTING.md](CONTRIBUTING.md)，运维与发布见 [docs/OPS.md](docs/OPS.md)。

## FAQ

**数据会上传吗？** 不会。后端只监听 `127.0.0.1`，会话、工作区、凭据、技能与记忆全部落在本机。

**需要装 Node / Python 吗？** 不需要。安装包内置自研后端、Rust 启动器与沙箱辅助进程。

**支持哪些模型？** 7 种协议、12 家提供方，也支持任意 OpenAI 兼容端点与本地 Ollama。

**是免费的吗？** 是。MIT 许可，完全免费开源；只需自备所用模型的 API 凭据或本地模型。

## 参与贡献

欢迎 Issue 与 Pull Request，贡献前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下联系。

## 许可证

[MIT](LICENSE) © Wexora
