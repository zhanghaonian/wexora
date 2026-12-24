<div align="center">

<img src="public/logo-mark-256.png" alt="Wexora" width="96" height="96" />

# Wexora

### 抵达未至之境 · 本地优先的智能体工作台

把对话、工具调用、工作区、MCP 与模型管理收进同一个 Windows 桌面应用。<br/>
数据留在本机，能力一层层长出来，装好就能用。

[![官网](https://img.shields.io/badge/官网-宣传页-0a63c4?style=for-the-badge)](https://zhanghaonian.github.io/wexora/)
[![下载](https://img.shields.io/badge/下载-Windows%20安装包-1a7fd4?style=for-the-badge&logo=windows)](https://github.com/zhanghaonian/wexora/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-2ea44f?style=for-the-badge)](LICENSE)

![CI](https://img.shields.io/github/actions/workflow/status/zhanghaonian/wexora/ci.yml?label=CI&logo=github)
[![Release](https://img.shields.io/github/v/release/zhanghaonian/wexora?label=release)](https://github.com/zhanghaonian/wexora/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/zhanghaonian/wexora/total?label=downloads)](https://github.com/zhanghaonian/wexora/releases)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2022H2%2B-0078d4)
![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)

</div>

---

<p align="center">
  <img src="docs/assets/preview.png" alt="Wexora 桌面应用界面预览" width="760" />
</p>

## 为什么是 Wexora

| | 卖点 | 说明 |
|---|---|---|
| 🔒 | **本地优先，数据不出门** | 后端只监听 `127.0.0.1`，会话、工作区、凭据、技能全部落在本机；断网也能打开界面、翻历史、读文档 |
| 📦 | **开箱即用，一个安装包** | 不用先装 Node / Python 或任何运行时，也不用配环境变量；双击安装、启动即用，升级就是覆盖安装 |
| 🧩 | **模型自由，不被绑定** | OpenAI 兼容、Responses、Anthropic、Ollama 四种协议并存；自建网关、本地推理、第三方中转都能接，模型清单自动发现 |
| 🌱 | **两层扩展，按需生长** | MCP 接外部工具，技能目录沉淀方法论；两层互不干扰，装了就生效，不用重启 |
| 🛠️ | **能力完整，不只是聊天** | 工具调用、文件预览、任务编排、子智能体、记忆、工作流、审计与备份都在一个应用里 |
| 🖥️ | **界面即桌面** | 原生窗口、原生菜单、系统托盘、文件选择器、路径打开，交互细节对齐成熟桌面产品 |
| 📜 | **开放透明，可审计** | MIT 许可，接口契约清晰，安全审计与供应链检查脚本随仓库提供 |

## 能力全景

<details>
<summary><b>💬 智能体对话</b> — 流式、可中断、过程可见</summary>

- 多轮对话、流式输出、随时中断
- 会话可重命名、搜索、分叉（fork），历史完整留存
- 多模型并行，按会话切换模型
- 附件与多模态输入
- 回答中的工具调用过程可见：每一步调了什么、返回了什么，都摊在对话流里

</details>

<details>
<summary><b>🔧 工具与权限</b> — 三档访问、逐次审批</summary>

- 内置工具注册中心，工具按能力分组
- 三档访问模式：只读 / 工作区可写 / 完全访问
- 危险操作逐次审批，授权粒度到单次调用，回合结束即失效
- 工具输出超限时自动截断，长任务不被撑爆

</details>

<details>
<summary><b>🤖 模型接入</b> — 四种协议、多提供方并存</summary>

- OpenAI 兼容、OpenAI Responses、Anthropic Messages、Ollama
- 多提供方并存，各自持有独立凭据
- 一键发现可用模型，内置常见提供方默认端点
- 凭据本机加密存储，支持轮换与清除
- Agent 预设：系统提示、模型、技能、权限一次配好，随时复用

</details>

<details>
<summary><b>🔌 MCP 与技能</b> — 即装即生效</summary>

- **MCP 服务器**：stdio 与 streamable-http 双传输，握手后自动拉取工具清单，卡片上直接看到连接状态与工具数量
- **本地技能**：`<名字>/SKILL.md` 或平铺的 `<名字>.md`，导入文件夹或 ZIP 即可
- 导入的技能**立刻对智能体可见**，不需要重启
- 技能来源分三层：用户目录、工作区目录、全局目录，按修改时间缓存

</details>

<details>
<summary><b>📁 工作区与文件预览</b> — 原生文件能力</summary>

- 会话级工作区，文件树、路径打开、目录选择都走系统原生能力
- 右侧面板：指南页 / 工作区文件 / 文档预览三态切换，可全屏
- 文档预览覆盖 Word、Excel、PowerPoint 与常见文本、图片格式
- 智能体产出的文件自动汇入「产出」列表，一点即看

</details>

<details>
<summary><b>🗂️ 会话与任务</b> — 子智能体、任务队列、记忆</summary>

- 子智能体：主对话可派生独立任务，互不干扰，结果回传
- 任务队列：多条指令排队执行，可随时查看输出、随时停止
- 计划与待办：长任务的步骤可见、可勾选、可回看
- 目标：把一次会话拆成可追踪的目标，支持暂停、恢复、完成
- 记忆：跨会话沉淀关键事实，按相关性召回并注入上下文
- 工作流：把重复流程固化成可运行的编排

</details>

<details>
<summary><b>⚙️ 设置与治理</b> — 审计、备份、鉴权</summary>

- 设置页分域：通用、系统、模型、插件、Agent 预设、网络出站、保密性链接
- 系统设置：系统通知、开机自启、版本更新（自动检查 GitHub Releases）
- 审计日志：记录关键操作，可导出
- 数据备份与恢复：一键快照，出问题能回滚
- 本机 RPC 令牌鉴权，外部进程不能随意驱动你的智能体

</details>

## 架构一览

```text
┌─────────────────────────────────────────────────────────────┐
│                    Wexora 桌面应用 (Electron)                │
│  ┌───────────────┐        IPC / 本机 RPC (令牌鉴权)          │
│  │  前端 UI       │ ◀───────────────────────────────────┐    │
│  │  对话 / 预览   │                                     │    │
│  └───────────────┘                                     ▼    │
│                                          ┌──────────────────┐│
│                                          │  本地后端服务     ││
│                                          │  127.0.0.1        ││
│                                          │  Agent / Tools /  ││
│                                          │  Memory / Jobs    ││
│                                          └────────┬─────────┘│
│                                                   │          │
│  ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────┴─────┐   │
│  │ 模型提供方  │ │ MCP 服务器  │ │  技能目录   │ │ 本机数据  │   │
│  │ 4 种协议    │ │ stdio/http │ │ SKILL.md   │ │ SQLite/  │   │
│  └────────────┘ └────────────┘ └────────────┘ │ 工作区    │   │
│                                                └──────────┘   │
└─────────────────────────────────────────────────────────────┘
```

## 下载与更新

- **官方网站**：<https://zhanghaonian.github.io/wexora/> — 自动展示最新版本、安装包直链与更新日志
- **Windows 安装包**：[GitHub Releases](https://github.com/zhanghaonian/wexora/releases/latest) — 下载 `Wexora Setup <version>.exe`，双击安装
- **应用内更新**：设置 → 系统 → 版本更新，启动后自动检查 GitHub Releases，有新版本可直接下载并一键安装重启

## 快速开始

需要 Node 18+（建议 20+）与 Rust 工具链（用于编译桌面启动器）。

```powershell
npm install
npm run dev        # 开发模式：前端热更新 + 桌面壳
npm run dist       # 打包 Windows 安装包，产物在 dist/ 下
```

更完整的构建、签名与排障说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与贡献

欢迎 Issue 与 Pull Request。贡献前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

- 报告缺陷：请附上复现步骤、期望结果与实际结果
- 提交功能：先开 Issue 讨论范围，避免做完发现方向不一致
- 安全问题：请按 [SECURITY.md](SECURITY.md) 私下联系，不要公开提 Issue

## 许可证

[MIT](LICENSE) © Wexora
