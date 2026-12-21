# 变更记录

本文件记录每个版本的显著变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.0] - 2026-12-21

首个公开版本。

### 新增

- 本地智能体工作台：Electron 桌面壳 + React 前端 + 本地后端
- 多轮对话，流式输出，会话可重命名、搜索、分叉
- 工具调用循环，三档访问模式与逐次审批
- 模型接入：OpenAI 兼容 / OpenAI Responses / Anthropic Messages / Ollama，
  支持模型自动发现与多提供方凭据管理
- 插件市场：从 npm / GitHub / URL 安装，安装即生效
- MCP 服务器管理：stdio 与 streamable-http 传输
- 本地技能：目录导入（文件夹 / ZIP），导入即对智能体可见
- 工作区文件树与文档预览（Word / Excel / PowerPoint / 图片 / 文本）
- 子智能体、任务队列、计划与待办、目标、记忆、工作流
- Agent 预设、设置页、审计日志、数据备份与恢复
- Windows 安装包构建、代码签名与依赖漏洞检查脚本

[Unreleased]: https://gitee.com/ss-132121242/wexora/compare/v0.1.0...HEAD
[0.1.0]: https://gitee.com/ss-132121242/wexora/releases/tag/v0.1.0
