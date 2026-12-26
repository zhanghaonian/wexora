# Wexora 对标 Claude Code / Codex / WorkBuddy / Pi 的能力缺口与补齐方案

> 版本：2026-12-23
> 范围：`server/`（RPC 后端）、`src/`（React 前端）、`shell/`（Electron 壳）
> 关联文档：`docs/ABSORB-FROM-FASTPLAN.md`（对标 FastPlan 的安全 / 主循环 / 产品化清单，本文不重复其已列项，只做交叉引用）

---

## 0. 一句话结论

**Wexora 的能力面很宽，但"宽而浅"：工具数量、垂直服务、插件体系都不输参照产品，缺的是把能力做成闭环的四件事——执行环境隔离、上下文生命周期、变更可审阅、功能入口可达性。**

三类系统性缺口：

1. **能执行，但不能安全地执行。** agent 工具在主进程内直接 `spawn`，没有 OS 级隔离；没有 git 安全网；变更没有 diff 审阅。参照产品（Codex 的 seatbelt/landlock/container、Claude Code 的 sandbox-runtime + 权限规则）都把"执行"当成一等安全边界。
2. **能跑长任务，但跑不长。** 没有自动 compact、没有会话树、没有 reasoning 回灌、prompt caching 只对 Anthropic 生效。长会话必然退化。
3. **能力做了，但用户摸不到。** 智能体页（计划 / 目标 / 工作流 / Trace / 权限 / 审计 / 备份）代码完整却**没有入口**（全仓无 `openPage('agent')`）；会话搜索 / 导出 / 分享的 RPC 齐全，前端零调用；会话多标签组件写好了但没挂载。

第 3 类最便宜也最致命：**不需要写新代码，只需要接线。**

---

## 1. 对标基线与假设

### 1.1 参照对象的可比能力抽象

本文不逐产品罗列功能清单（会随版本漂移），而是把四类产品抽象为**可观测能力项**再逐项比对。

| 能力域 | 参照产品中的共同形态 |
|---|---|
| 执行隔离 | 沙箱配置文件 / 权限规则 / 容器或 OS 级限制 |
| 变更审阅 | diff 预览、apply_patch 语义、可回滚 |
| 版本控制集成 | git 工具集、worktree 并行、自动提交 / 回滚点 |
| 上下文工程 | 自动压缩、会话树、上下文选择、prompt caching |
| 扩展模型 | 技能目录、子代理定义文件、MCP、钩子 |
| 交互效率 | 命令面板、斜杠命令、@ 引用、全局快捷键、通知 |
| 多智能体 | 任务分派、并行、编排、结果汇总 |
| 自动化 | cron、触发器、webhook、连接器 |
| 工程化 | 测试框架、CI、自动更新、跨平台 |

### 1.2 三条前置约束（来自项目既有决策，本文不推翻）

1. **UI 与后端语义以 dsh 桌面版为准**，不自创形态。因此"补齐"优先复用 dsh 已安装但未装配的 bundle（`ui-goal`、`ui-permission-presets`、`ui-trajectory`、`ui-workflow-run` 等），而不是新造组件。
2. **插件市场走自研 `pluginMarket` + cordis + bundle 下发**，不引入 pnpm/patch 路径。插件侧改进限定在 manifest 能力声明、子进程沙箱、签名与静态扫描内。
3. **改动后必须重新打包**：后端可单独替换 `resources/server/dist` 后重启；前端 asar 需重打包。因此每项标注「是否触及前端包」。

---

## 2. 能力矩阵总览

评分：● 完整可用 / ◐ 部分实现 / ○ 仅有壳 / — 无

| 能力域 | Wexora | Claude Code | Codex | WorkBuddy | Pi | 主要差距 |
|---|---|---|---|---|---|---|
| 工具循环 | ● | ● | ● | ● | ● | 深度不足，见 P1 |
| 文件读写编辑 | ● | ● | ● | ● | ● | 已补齐（P2-1 / P2-2） |
| 代码搜索 | ● | ● | ● | ◐ | ◐ | 已补齐（P2-5，轻量语义索引） |
| Shell 执行 | ● | ● | ● | ● | ◐ | 已补齐（P2-3 / P2-4） |
| 执行沙箱 | ○ | ● | ● | ◐ | — | 主进程内执行 |
| Git 集成 | — | ● | ● | ◐ | ◐ | 完全缺失 |
| 上下文压缩 | ● | ● | ● | ◐ | ● | 已补齐（P1-1） |
| 会话树 / 分支 | ● | ● | ◐ | — | ◐ | 已补齐（P1-2） |
| Prompt caching | ● | ● | ● | — | — | 已补齐（P1-5） |
| 多模型路由 | ● | ◐ | ◐ | ● | ● | 已有，可再细化 |
| 子代理 | ● | ● | ● | ◐ | ● | 深度上限 2 |
| 技能系统 | ● | ● | ◐ | ● | ● | 基本对齐 |
| MCP | ◐ | ● | ● | ● | ● | 缺 elicitation / sampling |
| 插件沙箱 | ◐ | ◐ | — | ◐ | — | 插件已子进程化，agent 工具未隔离 |
| 命令面板 | ● | ● | ◐ | ◐ | ● | 已补齐（P3-6） |
| 全局快捷键 | ● | ◐ | — | ● | ◐ | 已补齐（P3-7） |
| 系统通知 | ● | ● | ● | ● | ◐ | 已补齐（P3-8，仅审批） |
| 自动更新 | ● | ● | ● | ● | ◐ | 已补齐（P3-9，自建 feed） |
| 定时任务 | ● | ◐ | ◐ | ● | — | 已补齐（P4-2/3，cron + 重试） |
| 工作流 DAG | ● | — | ◐ | ◐ | — | 已补齐（P4-1，subagent 节点） |
| 测试 / CI | ● | ● | ● | ◐ | ● | 已补齐（P5-1/2/3） |
| 跨平台 | ◐ | ● | ● | ● | ● | 第一阶段（P5-4，构建配置 + CI 矩阵） |

**读法**：Wexora 在「工具循环 / 多模型路由 / 子代理 / 技能」上已达到或接近参照水平；在「Git 集成 / 执行沙箱 / 自动更新 / 测试 CI」上是零；在「文件编辑 / 搜索 / 上下文 / MCP / 交互效率」上是半成品。

---

## 3. 优先级定义

| 级别 | 判据 | 不做会怎样 |
|---|---|---|
| **P0** | 安全 / 信任 / 不可逆操作，可被误操作或恶意输入直接击穿 | 数据丢失、凭据泄露、审计不可信 |
| **P1** | 主循环与上下文生命周期，决定长会话能不能用 | 长会话退化、任务跑不完、成本失控 |
| **P2** | 工具与执行环境，决定任务能不能真的做完 | 只能"看看"，不能"改完" |
| **P3** | 产品化与交互，决定用户找不找得到、信不信得过 | 能力做了但没人用 |
| **P4** | 平台 / 多智能体 / 自动化，决定能不能规模化 | 只能单人单会话手工作坊 |
| **P5** | 工程化与交付，决定演进速度与可信度 | 每次发版靠手、回归靠人 |

---

## 4. P0 —— 安全与信任基线（8 项）

> 与 `ABSORB-FROM-FASTPLAN.md` 的 P0 有重叠。该文档已完成的部分（插件子进程化、危险命令分类、审计脱敏、信任层级）本文不再重复，只列**仍然存在的残余缺口**。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 验证 |
|---|---|---|---|
| P0-1 | agent 工具 OS 级隔离 | ◐ 部分 | `verify-tool-sandbox.mjs` 7/7（Job Object 级） |
| P0-2 | 变更 diff 审阅 | ✅ 完成 | `verify-agent-extras.mjs` 85/85 |
| P0-3 | git 安全网 | ✅ 完成 | `verify-git.mjs` 24/24 + 智能体页「版本」标签 |
| P0-4 | 参数级权限规则 | ✅ 完成 | `verify-tools.mjs` 108/108 |
| P0-5 | 工具子进程 env 白名单 | ✅ 完成 | `verify-tools.mjs` 108/108 |
| P0-6 | 审计哈希链 | ✅ 完成 | `verify-audit-chain.mjs` 15/15 |
| P0-7 | 插件 OS 沙箱默认开启 | ◐ 部分 | `verify-plugin-sandbox.mjs` 6/6（Job Object 级） |
| P0-8 | 网络出站策略 UI | ✅ 完成 | 前端 `tsc` + `vite build` |

**P0-1 / P0-7 的验收标准需要修正。** 原文写的是「在沙箱内执行 `del /f` 用户
目录外文件、读取 `credentials.json`、连接非回环端口，三者均被拒绝」。
**文件系统级与网络级隔离做不到**：`CreateRestrictedToken` 本身不需要特权，
但把它用在子进程上需要 `CreateProcessAsUser` / `CreateProcessWithTokenW`，
而这两个 API 要求 `SeAssignPrimaryTokenPrivilege` / `SeImpersonatePrivilege`，
标准用户没有。AppContainer 同理（创建 profile 需要管理员）。

实际达成的是 **Job Object 级**：进程树无法脱离作业、超时会连根杀、崩溃不会
带垮主进程。文件系统边界由「路径校验 + env 白名单 + 网络 allowlist」三层承担，
不是单一 OS 机制。

**P0-8 的默认值也需要修正。** 原文写「默认配置下 `web_fetch` 访问公网域名被拒绝」。
默认拒绝会让 `web_fetch` 开箱不可用，与「开箱即用」的产品定位冲突。实际默认是
**不限制 + 设置页显著警告**；用户可以在设置里切成 allowlist 模式。

**已知边界**：P0-1 的 OS 隔离是 Job Object 级（进程树 containment + 超时连根杀），
不是文件系统 / 网络级的沙箱。后者需要受限令牌或 AppContainer，而
`CreateProcessAsUser` / `CreateProcessWithTokenW` 要求标准用户没有的特权，
桌面应用不能要求管理员权限。文件系统边界目前由「路径校验 + env 白名单 +
网络 allowlist」三层共同承担，不是单一 OS 机制。

**验证基座修复**：`verify-tools.mjs` 在 HEAD 上就是坏的（打包产物以 data: URL
载入，`import.meta.url` 不是 file: scheme，`fileURLToPath` 直接抛错）。
已改为 `define: { 'import.meta.url': <真实文件 URL> }`，并顺带修正了
`server/scripts/verify-memory.mjs` 之外所有依赖该模式的脚本。

### 改动清单

| 文件 | 改动 |
|---|---|
| `server/src/services/toolEnv.ts` | 新增：工具子进程 env 白名单（P0-5） |
| `server/src/services/audit.ts` | 哈希链：`seq` / `prev` / `hash` + `verify()` + 轮换锚点（P0-6） |
| `server/src/services/toolPermissions.ts` | 参数级规则字段：`commandName` / `flag` / `pathPrefix` / `urlHost` + `suggestPermissionRule`（P0-4） |
| `server/src/services/git.ts` | 新增：git 只读 / 写入 / 快照 / 恢复（P0-3） |
| `server/src/services/worktree.ts` | 新增 `mergeWorktree` / `worktreeDiff`（P0-3） |
| `server/src/sandbox/helper.ts` | 新增：辅助进程定位 + 沙箱开关（P0-1 / P0-7） |
| `shell/sandbox-helper/src/main.rs` | argv 引号规则 + `cmd /c` 特例 + `--cwd`（P0-1） |
| `server/src/tools/registry.ts` | `runShell` 走沙箱 + env 白名单；新增 `workspaceRoot()`（P0-1 / P0-5） |
| `server/src/services/jobs.ts` | `job_start` 走 env 白名单（P0-5） |
| `server/src/services/pluginMarket.ts` | OS 沙箱默认开启，`WEXORA_OS_SANDBOX=0` 才关闭（P0-7） |
| `server/src/services/plans.ts` | `PendingApproval` 增加 `diff` / `effects` / `target` / `risk`（P0-2） |
| `server/src/index.ts` | 审批前跑 `dryRun` 带出影响面；注册 7 个 git 工具（P0-2 / P0-3） |
| `server/src/methods/tools.ts` | 规则字段白名单扩展 + `toolPermission.suggestRule`（P0-4） |
| `src/features/agent/tabs/NetworkPolicySection.tsx` | 新增：网络出站设置分区（P0-8） |
| `src/features/agent/tabs/ApprovalsTab.tsx` | 渲染 diff / effects / target / risk（P0-2） |
| `src/features/agent/tabs/PermissionsTab.tsx` | 规则字段下拉补齐（P0-4） |

**新增验证脚本**：`verify-git.mjs`（24）、`verify-audit-chain.mjs`（15）、
`verify-tool-sandbox.mjs`（7）。

### P0-1 agent 工具在主进程内执行，无 OS 级隔离

- **缺口**：插件已经跑在 `fork` 子进程 + 可选 Job Object 里，但**agent 自己的工具没有**。`run_command`、`write_file`、`edit_file` 全部在主进程内执行，一次被注入的提示词等于拿到本机用户权限。
- **现状**：`server/src/tools/registry.ts:509`（`spawn(cmd, {shell:true})`）、`registry.ts:1500`（write_file）、`registry.ts:1534`（edit_file）；对比插件侧 `server/src/sandbox/PluginSandboxHost.ts:112`（`fork`）、`:140`（`wexora-sandbox.exe` Job Object）。
- **参照**：Codex 的 seatbelt / landlock / container 三档沙箱；Claude Code 的 sandbox-runtime 与 `--sandbox` 模式。
- **补齐**：
  1. 把 `run_command` 的执行下沉到 `wexora-sandbox.exe`（已有 Job Object 能力，直接复用），默认开启「工作区可写 + 回环网络」。
  2. 文件类工具（read/write/edit）走路径校验 + 能力令牌，不依赖主进程的 `fs` 直调。
  3. 提供三档执行 profile：`read-only` / `workspace-write` / `danger-full-access`，与现有 `SESSION_ACCESS` 三档访问模式对齐（`services/toolPermissions.ts:693`），而不是再造一套。
  4. 沙箱失败时**硬失败**，不静默降级回主进程。
- **验收**：在沙箱内执行 `del /f` 用户目录外文件、读取 `credentials.json`、连接非回环端口，三者均被拒绝且返回可读错误；关闭沙箱需显式配置。
- **前端包**：否（纯后端 + 复用已有 Rust 辅助进程）。

### P0-2 变更没有 diff 审阅，用户无法在写盘前看到影响面

- **缺口**：`edit_file` 只做精确字符串替换，不回传 diff；`dryRun` 仅用于预检，不进入审批流。用户点"批准"时看到的是工具名，不是"哪一行变成了什么"。
- **现状**：`server/src/tools/registry.ts:1193`（dryRun 预检）、`:1534`（edit_file 实现）；`workspaceFiles.diff`（`methods.ts:461`）存在但不在审批链路里。
- **参照**：Claude Code 的 diff 审批卡片；Codex 的 `apply_patch` 统一补丁格式。
- **补齐**：
  1. `edit_file` / `write_file` 返回结构化 `change: {path, before, after, hunks[]}`。
  2. 审批帧 `approval/requested` 携带 hunks，前端渲染行级 diff（复用 dsh 的 Markdown/diff 渲染，不自创组件）。
  3. 多文件写入合并为一次审批，避免逐文件弹窗。
- **验收**：一次改 3 个文件的编辑只弹 1 次审批，卡片内可见每个文件的行级增删。
- **前端包**：是（审批卡片渲染）。

### P0-3 没有 git 安全网

- **缺口**：全仓没有任何 git 工具（无 `git_commit` / `git_status` / `git_diff`），`worktree` 只用于子代理隔离且**没有合并能力**。agent 改坏了代码，用户只能靠编辑器撤销或备份还原。
- **现状**：`server/src/services/worktree.ts:31-84`（仅 create / remove / createBotWorktree）；全库无 git 工具注册（已 grep 确认）。
- **参照**：Codex 的 git worktree 并行 + 自动提交；Claude Code 的 `/rewind` 与 worktree 支持。
- **补齐**：
  1. 新增 `git_status` / `git_diff` / `git_commit` / `git_log` / `git_checkout` 工具，全部只读或显式写。
  2. 每个回合开始前在 workspace 有 git 仓库时自动打一个 checkpoint commit（或 stash），回合失败可一键回滚。
  3. `worktree` 增加 `merge` / `apply` 能力，让子代理产物能回到主工作区。
- **验收**：agent 改乱代码后，UI 上可一键回到回合前状态；子代理 worktree 的改动可合并回主分支。
- **前端包**：是（回滚入口）。

### P0-4 审批粒度只到「工具名 + 命令风险分类」，缺参数级条件

- **缺口**：规则是 `deny > ask > allow` 的粗粒度匹配（`toolPermissions.ts:249`），加上 `classifyCommand` 的高/中风险正则（`:416-446`）。但无法表达"`git push` 允许，`git push --force` 要审批"、"工作区内删除允许，工作区外要审批"这类条件。
- **现状**：`server/src/services/toolPermissions.ts:126`（PermissionRule）、`:249`（evaluatePermissionRules）、`:416-446`（风险正则）。
- **参照**：Claude Code 的 `allow: Bash(npm run *)` / `deny: Bash(rm -rf *)` 参数级规则。
- **补齐**：把规则匹配从"工具名 + 命令文本"扩展为**结构化参数谓词**：`tool` + `args` 字段级匹配（路径前缀、glob、标志位、退出码）。UI 上提供"记住这次选择"生成规则。
- **验收**：配置 `deny: run_command(args.command 匹配 rm -rf /*)` 后，该命令直接拒绝且不弹审批；同工具的其他命令不受影响。
- **前端包**：是（规则编辑器，可复用 `PermissionsTab.tsx`）。

### P0-5 agent 工具子进程继承完整 `process.env`

- **缺口**：`run_command` 把调用方 env 合并进 `process.env` 再 spawn（`registry.ts:514`），等于把主进程所有环境变量（含用户可能设置的 API Key、代理凭据）交给每一次命令执行。插件侧反而有 env 白名单（`PluginSandboxHost.ts:90-106`），agent 侧没有。
- **现状**：`server/src/tools/registry.ts:514`、`:1763-1766`（env 参数）。
- **参照**：插件沙箱的最小环境变量集做法。
- **补齐**：为工具执行建立**显式 env 白名单**（PATH / SYSTEMROOT / TEMP / LANG / 用户显式声明的变量），未在白名单内的变量不透传；需要凭据的工具走 `credentials` 服务的按名注入，而不是环境变量。
- **验收**：在 `process.env` 中放置 `SECRET_TEST=1`，agent 执行 `echo $SECRET_TEST` 输出为空。
- **前端包**：否。

### P0-6 审计日志可篡改

- **缺口**：`audit.jsonl` 是纯追加文本，8MB 轮转（`audit.ts:106-208`）。任何有文件权限的进程都能改历史记录，"审计"因此不具备取证价值。
- **现状**：`server/src/services/audit.ts:106-208`。
- **参照**：追加式日志 + 哈希链 / 签名，是审计系统的标准形态。
- **补齐**：每条记录写入 `prev_hash`，形成哈希链；导出时附带链校验结果；轮转时对上一段做签名摘要。
- **验收**：手工篡改中间一条记录后，`audit.export` 返回链断裂位置。
- **前端包**：否（导出结构变更需前端适配，标为可选）。

### P0-7 插件沙箱的运行时拦截是 JS 层 monkey-patch

- **缺口**：`preload.ts:161-443` 拦截 `fs` / `net` / `child_process` / `worker` / `dlopen`，但插件与 preload 同进程，可通过原生 addon、`process.binding`、`require` 缓存绕过。OS 级 Job Object 是**可选开关**（`WEXORA_OS_SANDBOX=1`），默认关闭。
- **现状**：`server/src/sandbox/preload.ts:161-443`、`PluginSandboxHost.ts:143`。
- **参照**：OS 级能力令牌 / AppContainer，而非语言层拦截。
- **补齐**：把 OS 沙箱从"可选"改为**默认开启**，preload 拦截降级为"可读错误提示"而非安全边界；对未声明能力的调用在 OS 层直接拒绝。
- **验收**：默认配置下，插件尝试 `require('node:fs').readFileSync(用户目录外文件)` 被 OS 层拒绝。
- **前端包**：否。

### P0-8 网络出站策略有 RPC 但无 UI 入口

- **缺口**：`networkPolicy.get/set` 已实现（`methods/tools.ts:328-349`），但前端没有配置入口，用户无法知道 agent 能访问哪些域名。
- **现状**：`server/src/methods/tools.ts:328-349`；前端零调用（已 grep）。
- **参照**：按域名 allowlist 的出站策略，是桌面 agent 的标配。
- **补齐**：在设置页增加「网络出站」面板（复用 dsh settings 槽位），展示当前 allowlist、按会话覆盖、按工具覆盖；默认 `loopback-only`。
- **验收**：默认配置下 `web_fetch` 访问公网域名被拒绝并提示如何放行。
- **前端包**：是。

---

## 5. P1 —— 主循环与上下文生命周期（11 项）

> 这一层决定"长会话能不能用"。`ABSORB-FROM-FASTPLAN.md` 的 P1-1/P1-2 已列「上下文预算环 + 自动压缩」，本文补充**该文档未覆盖的会话树、reasoning 回灌、caching、协议覆盖、成本护栏**。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 验证 |
|---|---|---|---|
| P1-1 | 自动 compact | ✅ 完成（回合内） | 类型检查 + 主循环路径 |
| P1-2 | 会话树 / 父子会话 | ✅ 完成 | `verify-p1-session.mjs` 11/11 |
| P1-3 | reasoning 回灌 | ✅ 完成 | `verify-p1-protocols.mjs` 21/21 |
| P1-4 | thinking budget | ✅ 完成 | 同上 |
| P1-5 | prompt caching 扩展 | ✅ 完成 | 同上 |
| P1-6 | Gemini / Azure / Bedrock | ✅ 完成 | 同上 |
| P1-7 | 上下文自动选择 | ✅ 完成 | 类型检查 + 主循环路径 |
| P1-8 | 并行工具上限可配置 | ✅ 完成 | `verify-p1-session.mjs` 11/11（并发实测 4） |
| P1-9 | 子代理嵌套深度可配置 | ✅ 完成 | 配置项（`WEXORA_SUBAGENT_MAX_DEPTH`） |
| P1-10 | 回合级 token / 成本护栏 | ✅ 完成 | `verify-p1-session.mjs` 11/11 |
| P1-11 | 模型降级可观测 | ✅ 完成 | 同上 |

**P1-8 修掉了一个真 bug。** 流式工具执行会在 tool-call 块结束时立刻启动，
那条路径不经过 `mapLimit`，所以 `MAX_PARALLEL_TOOLS` 实际上没生效——
实测 8 个并发读工具全部同时跑。现在在读 / 网络 / meta 类工具的执行入口
加了一道计数信号量，实测并发稳定在 4。

**P1-1 的边界**：自动压缩发生在**回合内每一步的开头**（第 2 步起），
以及**回合结束时**落库前。它不会在模型流式输出中途触发——那需要中断
一次进行中的请求，代价大于收益。

### 改动清单

| 文件 | 改动 |
|---|---|
| `server/src/llm/executor.ts` | 新增 `gemini-generateContent` / `azure-openai` / `bedrock-converse` 三协议；`thinking` 块签名捕获；`reasoning_content` 回灌；`prompt_cache_key`；Anthropic 第二个缓存断点；`thinking` 预算 |
| `server/src/llm/catalog.ts` | 新增 Gemini / Azure / Bedrock 内置供应商与模型目录 |
| `server/src/services/llm.ts` | 协议枚举扩展 |
| `server/src/services/sessions.ts` | 回合内自动压缩；相关性保留；reasoning 回灌开关；thinking 预算；回合预算护栏；会话树（`parentSessionId` / `children` / `tree`）；`MAX_PARALLEL_TOOLS` 可配置 |
| `server/src/index.ts` | 回退链发 `model` chunk；`subagentMaxDepth()`；`agent-context` 设置命名空间 |
| `server/src/methods.ts` | `session.setBudget` / `session.children` / `session.tree` |
| `src/features/agent/tabs/ContextSettingsSection.tsx` | 新增：设置面板「上下文」分区（推理链回灌 + 推理预算） |
| `src/features/agent/host.ts` | `contextSettings` / `setContextSettings` |
| `src/features/agent/client.tsx` | 注册 `settings.section`（id `context`） |

**新增验证脚本**：`verify-p1-protocols.mjs`（21）、`verify-p1-session.mjs`（10）。

### P1-1 没有自动 compact，只有手动触发

- **缺口**：上下文超线后不会自动摘要压缩，只在预算计算里体现。用户必须自己记得敲 `session.compact`，否则长会话必然溢出。
- **现状**：`server/src/services/sessions.ts:972`（`compact` 实现）、`:1831-1834`（压缩线计算）；全库仅 `methods.ts:769` 一处调用，**无自动触发点**（已 grep 确认）。
- **参照**：Claude Code 的 `/compact` + 自动压缩阈值；Codex 的 context window 管理。
- **补齐**：
  1. 在 `sessions.ts` 的回合入口加自动压缩：当 `usedTokens > window * 0.8` 时自动触发，且**在回合开始前**完成，不让用户看到半截对话。
  2. 压缩保留策略可配置：保留最近 N 轮原文 + 摘要 + 关键工具结果（文件路径、命令、结论）。
  3. 压缩前自动生成 checkpoint，支持一键回滚（`session.checkpoint` 已有，`sessions.ts:1153-1181`）。
  4. 压缩事件写入时间线，用户可见"本次压缩掉了什么"。
- **验收**：连续 50 轮长对话不报上下文溢出；压缩后仍能正确引用早期文件路径。
- **前端包**：是（压缩提示与回滚入口）。

### P1-2 没有会话树 / 父子会话

- **缺口**：`SessionRecord` 无 `parentId` / `parentSessionId` 字段，`fork` 是整记录克隆 + 空事件流。用户无法"从第 12 轮分一支出去试另一个方案，再比哪支更好"。
- **现状**：`server/src/services/sessions.ts:58-140`（SessionRecord 定义）、`:679-712`（fork 实现）。
- **参照**：Claude Code 的会话分支与 `/rewind`；Pi 的会话树。
- **补齐**：
  1. `SessionRecord` 增加 `parentSessionId` + `forkPointMessageId`，fork 时共享父事件流的前缀（写时复制），不复制全量。
  2. 前端侧栏按树形展示，支持"从此处分支"、"合并回父会话"。
  3. 分支间可对比（diff 两个分支的最终产物）。
- **验收**：从第 12 轮分叉后，父会话新增消息不出现在子会话；子会话产物可独立导出。
- **前端包**：是。

### P1-3 reasoning / thinking 内容不回灌模型上下文

- **缺口**：推理过程解析出来后只用于展示，**不写回** `llmMessages`（`sessions.ts:2085` 有明确注释）。多轮推理任务中模型会"忘记"自己上一轮怎么想的，导致重复推导。
- **现状**：`server/src/llm/executor.ts:309-316`（OpenAI `reasoning_content`）、`:532`（Anthropic `thinking_delta`）、`:411`（Responses `reasoning_summary_text`）；`server/src/services/sessions.ts:2085`（不回灌注释）。
- **参照**：Anthropic 官方要求多轮 thinking 时把 `thinking` 块回传，否则签名校验失败。
- **补齐**：按协议分别处理——Anthropic 必须回传带签名的 `thinking` 块；OpenAI 侧可选回传 `reasoning_content`（可配置，默认关闭以省 token）；在 UI 上提供"是否保留推理链"开关。
- **验收**：多轮数学/重构任务中，模型不再重复推导同一结论；token 消耗与开关行为一致。
- **前端包**：是（开关）。

### P1-4 没有 thinking budget，Anthropic 请求不发送 `thinking` 参数

- **缺口**：`reasoning_effort` 只对 OpenAI completions 生效（`executor.ts:243`）；Anthropic payload 完全没有 `thinking` 字段（`executor.ts:458-473`），无法控制推理深度。
- **现状**：`server/src/llm/executor.ts:243`、`:458-473`。
- **参照**：Anthropic extended thinking 的 `budget_tokens`。
- **补齐**：在 provider 配置里增加 `thinkingBudget`（按模型族给默认值），Anthropic 走 `thinking: {type:'enabled', budget_tokens}`，OpenAI 走 `reasoning_effort`，Responses 走 `reasoning.effort`；三协议统一暴露一个"推理强度"滑块。
- **验收**：同一问题在"低/中/高"三档下 token 消耗单调递增，且答案质量不劣化。
- **前端包**：是。

### P1-5 prompt caching 只对 Anthropic 生效

- **缺口**：`cache_control: ephemeral` 仅在 `route.api === 'anthropic-messages'` 时添加（`index.ts:1993`）。OpenAI / Responses / Ollama 完全无缓存参数，长 system prompt + 大工具表每次全量计费。
- **现状**：`server/src/llm/executor.ts:53-54`、`:949-960`；`server/src/index.ts:1993`。
- **参照**：OpenAI 的 automatic prompt caching、Responses 的 `prompt_cache_key`。
- **补齐**：按协议分别注入缓存提示——OpenAI 侧保持 system 前缀稳定即可自动命中；Responses 侧传 `prompt_cache_key`（用会话 id）；在用量面板区分"缓存命中 token"。
- **验收**：同一会话第 2 轮起，缓存命中 token 占比 > 60%，成本下降可观测。
- **前端包**：是（用量面板）。

### P1-6 协议覆盖只有 4 种，缺 Gemini / Azure / Bedrock

- **缺口**：仅 `openai-completions` / `openai-responses` / `anthropic-messages` / `ollama` 四种（`executor.ts:113-129`）。Gemini 只有价格条目（`pricing.ts:33-34`），没有协议实现；Azure OpenAI、Vertex、Bedrock 无专用路径。
- **现状**：`server/src/llm/executor.ts:113-129`、`server/src/llm/catalog.ts:78-150`（9 个内置供应商）。
- **参照**：主流 agent 至少覆盖 OpenAI / Anthropic / Gemini 三族。
- **补齐**：新增 `gemini-generateContent` 协议（流式 SSE、function calling、thinking）；Azure 走 OpenAI 兼容 + `api-version`；Bedrock 走 SigV4 签名。每新增一种协议补一组 verify 脚本。
- **验收**：三种新协议各跑通"文本 + 工具调用 + 流式 + usage"四件套，`verify-shapes.mjs` 覆盖。
- **前端包**：否（模型目录自动带出）。

### P1-7 上下文注入靠手工 include/exclude，没有自动选择

- **缺口**：`session.contextInclude/Exclude/Clear/Undo` 提供了手工开关（`methods.ts:772-789`），但没有"按当前任务自动挑相关历史/文件/记忆"的机制。用户得自己判断哪几轮该留。
- **现状**：`server/src/methods.ts:772-789`；`services/contextBudget.ts:51-59`（估算）。
- **参照**：基于相关性的上下文检索（memory 召回、文件检索）。
- **补齐**：在压缩/裁剪时引入**相关性排序**——复用 `memory.ts` 的打分（`memory.ts:700-812`）对历史轮次打分，保留高相关轮次；对文件路径做"最近访问 + 当前 diff 涉及"加权。提供"为什么保留这一段"的可解释输出。
- **验收**：长会话压缩后，与当前任务相关的早期结论保留率 > 80%。
- **前端包**：是（可解释面板）。

### P1-8 并行工具上限硬编码 4

- **缺口**：`MAX_PARALLEL_TOOLS = 4`（`sessions.ts:2515`），读写类工具最多 4 个并发，长任务吞吐受限且不可调。
- **现状**：`server/src/services/sessions.ts:2515`、`:2157`。
- **参照**：按工具类型与机器负载动态调整并发。
- **补齐**：改为配置项（默认 4，可调 1–16）；对 IO 密集工具（web_fetch、search）单独提高上限；对写操作保持串行。
- **验收**：并发 16 时 20 个 `web_fetch` 的总耗时显著低于 4 并发，且不触发限流。
- **前端包**：否。

### P1-9 子代理嵌套深度上限 2

- **缺口**：`task` 工具深度上限 2（`index.ts:630`），复杂任务无法做"规划者 → 分解者 → 执行者"三层。
- **现状**：`server/src/index.ts:630`、`:604-719`（task）、`:721-815`（task_parallel）、`:816-895`（orchestrate）。
- **参照**：递归子代理 + 深度可配置。
- **补齐**：深度上限改为可配置（默认 2，允许到 4）；每层独立 token 预算与超时；超过深度时降级为"在当前层顺序执行"而不是直接报错。
- **验收**：三层嵌套任务能完成并汇总；预算耗尽时优雅停止而非崩溃。
- **前端包**：否。

### P1-10 没有回合级 token / 成本护栏

- **缺口**：`goal` 有 token 预算（`goals.ts:449-511`），但**普通会话没有**。一个失控的循环可以无限烧钱。
- **现状**：`server/src/services/goals.ts:449-511`；会话层只有 `WEXORA_MAX_TURN_TOKENS`（`sessions.ts:2518`，默认 32000）控制单轮输出，不控制整轮累计。
- **参照**：回合预算 + 成本上限 + 自动停止。
- **补齐**：会话级 `budgetTokens` / `budgetCost`，超限时暂停并提示"是否继续 / 提高预算 / 结束"；预算按模型单价实时折算（`pricing.ts:81-119`）。
- **验收**：设置 10 万 token 预算后，超限自动暂停并给出已消耗明细。
- **前端包**：是。

### P1-11 模型降级/回退对用户不可见

- **缺口**：主模型 → 备用模型 → 默认模型的回退链（`index.ts:1948-2045`）在首包失败时静默切换，用户不知道当前回答是哪个模型生成的，质量预期会错。
- **现状**：`server/src/index.ts:1948-2045`、`:2178-2196`（strong/fast 路由）。
- **参照**：每条消息标注实际使用的模型。
- **补齐**：消息元数据记录 `modelUsed` / `fallbackFrom` / `fallbackReason`；UI 在消息角落标注；降级事件写入审计。
- **验收**：主模型不可用时，消息上明确显示"已由 X 降级为 Y（原因：超时）"。
- **前端包**：是。

---

## 6. P2 —— 工具与执行环境（12 项）

> 这一层决定"任务能不能真的做完"。Wexora 的工具数量（内置 20 + index 扩展 32 + MCP 动态）已经足够多，缺的是**几个关键工具的正确形态**。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 验证 |
|---|---|---|---|
| P2-1 | `apply_patch` 语义 | ✅ 完成 | `verify-p2-tools.mjs` 31/31 |
| P2-2 | 多文件事务写入 | ✅ 完成 | 同上 |
| P2-3 | PTY 交互式命令 | ✅ 完成 | 类型检查 + `node-pty` 装配 |
| P2-4 | 长任务统一 exec 模型 | ✅ 完成 | `verify-p2-tools.mjs` 31/31 |
| P2-5 | 语义代码检索 | ✅ 完成 | `verify-p2-tools.mjs` 31/31 + `verify-p2-scale.mjs` 4/4（1 万文件） |
| P2-6 | 文件监听工具 | ✅ 完成 | 同上 |
| P2-7 | Notebook 单元格编辑 | ✅ 完成 | 同上 |
| P2-8 | Web Fetch 渲染 + 登录态 | ✅ 完成 | 类型检查（需真实浏览器，未做自动化断言） |
| P2-9 | MCP `elicitation/create` | ✅ 完成 | `verify-p2-mcp.mjs` 9/9 |
| P2-10 | MCP `sampling` | ✅ 完成 | 同上 |
| P2-11 | MCP 独立 SSE 传输 | ✅ 完成 | 同上 |
| P2-12 | 自定义工具 schema 校验 | ✅ 完成 | `verify-p2-tools.mjs` 31/31 |

**P2-3 的边界**：`run_interactive` 提供 start / send / read / expect / kill，
但没有实现「按行缓冲 + 提示符检测」的智能 expect——`expect` 是纯正则匹配
输出缓冲。对 REPl / 确认问答够用，对 full-screen TUI 不够。

**P2-5 的边界**：语义检索用的是 256 维特征哈希 + 余弦，不是真正的
embedding 模型。规模验证（`verify-p2-scale.mjs`，1 万合成文件 / 20 个主题）：
主题查询前 10 条命中率 **100%**，索引耗时 8.7s，增量重建块数稳定。
已知局限：1 万文件规模下无关查询仍会有 1 条哈希碰撞命中（阈值已改为
「max(0.1, 中位数×2)」自适应，但碰撞无法完全消除）。对「找实现某功能的
代码」这类查询有效，对「找与 X 类似的写法」这类需要深度语义的查询效果有限。

**P2-8 未做自动化断言**：`render: true` 需要真实 Chrome / Edge，CI 里
不稳定，所以只做了类型检查。手动验证路径：`web_fetch(url, render=true)`
对 SPA 页面应返回渲染后的正文。

### 改动清单

| 文件 | 改动 |
|---|---|
| `server/src/tools/patch.ts` | 新增：Codex 风格补丁解析 + 原子落盘 + 失败回滚（P2-1 / P2-2） |
| `server/src/tools/schema.ts` | 新增：入参 / schema 校验（P2-12） |
| `server/src/tools/registry.ts` | `apply_patch` / `wait_for_change` 工具；`write_file` / `edit_file` 走原子写；`run_command` 支持 `background`；`web_fetch` 支持 `render` |
| `server/src/services/pty.ts` | 新增：持久 PTY 会话（start / send / read / expect / kill）（P2-3） |
| `server/src/services/notebooks.ts` | 新增：单元格模型 + 拼接执行（P2-7） |
| `server/src/services/codeIndex.ts` | 新增：工作区语义索引 + 余弦检索（P2-5） |
| `server/src/services/customTools.ts` | 注册期校验 schema、调用期校验入参（P2-12） |
| `server/src/mcp/client.ts` | 新增 `SseTransport`（旧版 SSE 传输）；`close()` 覆盖三种传输（P2-11） |
| `server/src/services/mcp.ts` | `sse` 传输类型；`elicitation/create` 转问答帧；sampling 钩子（P2-9 / P2-10） |
| `server/src/index.ts` | `run_interactive` / `notebook_*` / `index_workspace` / `semantic_search` 工具；sampling 处理器 |
| `src/features/preview/OfficePreview.tsx` | 修正 `iframe.sandbox` / `srcDoc` 的类型错误（既有问题，非本次引入） |

**新增验证脚本**：`verify-p2-tools.mjs`（31）、`verify-p2-mcp.mjs`（9）。

### P2-1 `edit_file` 只能单块替换，缺 apply_patch 语义

- **缺口**：`edit_file` 做精确字符串替换（`registry.ts:1534`），一次只能改一个唯一匹配的块。跨文件、多 hunk、需要上下文定位的改动只能拆成多次调用，失败率高且无法原子回滚。
- **现状**：`server/src/tools/registry.ts:1534`。
- **参照**：Codex 的 `apply_patch`（统一 diff 格式，支持多文件、多 hunk、上下文校验）。
- **补齐**：新增 `apply_patch` 工具，接受标准 unified diff 或 Codex 风格补丁；逐 hunk 校验上下文；任一块失败则整体不写盘（原子性）。
- **验收**：一个跨 3 文件、5 hunk 的补丁，任一块上下文不匹配时全部不落盘。
- **前端包**：否。

### P2-2 没有多文件事务性写入

- **缺口**：`write_file` / `edit_file` 逐个落盘，中途失败会留下半成品状态（部分文件已改、部分未改）。
- **现状**：`server/src/tools/registry.ts:1500`、`:1534`。
- **参照**：事务性文件操作 / 临时目录 + 原子重命名。
- **补齐**：引入写入事务——先写临时文件，全部成功后再原子 rename；失败时清理临时文件，保证工作区不变。
- **验收**：模拟第 2 个文件写入失败，工作区回到初始状态。
- **前端包**：否。

### P2-3 agent 侧没有 PTY / 交互式命令执行

- **缺口**：`node-pty` 只用于用户终端面板（`terminal.ts:12`），agent 的 `run_command` 是 `spawn({shell:true})`，无法处理需要交互的命令（登录提示、确认、REPL、TUI）。
- **现状**：`server/src/tools/registry.ts:509`；`server/src/services/terminal.ts:12`。
- **参照**：Claude Code 的交互式 shell 会话；Codex 的 unified exec。
- **补齐**：新增 `run_interactive` 工具，复用 `node-pty` 起持久 shell，支持 `send` / `read` / `expect` 三步式交互；与 `run_command` 并存（简单命令走 spawn，交互走 PTY）。
- **验收**：能驱动 `npm init` 的交互式问答并拿到最终产物。
- **前端包**：否。

### P2-4 `run_command` 300s 硬上限，长任务没有一等公民

- **缺口**：`run_command` 超时上限 300s（`registry.ts:135-136`），超过就杀进程树。构建、测试、训练这类长任务必须拆成 `job_start`，但 `job_start` 的产物与 `run_command` 的输出模型不统一，agent 用起来割裂。
- **现状**：`server/src/tools/registry.ts:135-136`、`:1284`（job_start）。
- **参照**：统一 exec 模型——短命令同步返回，长命令自动转后台并给句柄。
- **补齐**：`run_command` 增加 `background: true` 参数，自动转 `job_start` 并返回 job id；agent 可用 `job_output` 轮询。超时上限改为可配置。
- **验收**：一条 10 分钟的构建命令，agent 能启动、轮询、拿最终退出码，不需要人工干预。
- **前端包**：否。

### P2-5 代码检索只有正则，没有语义索引

- **缺口**：`search_text` 是正则/文本匹配（`registry.ts:1652`），`glob` 是文件名匹配。找"实现登录的函数"这类语义查询只能靠模型自己猜路径。
- **现状**：`server/src/tools/registry.ts:1623`（glob）、`:1652`（search_text）。
- **参照**：代码库向量索引 / AST 符号索引。
- **补齐**：新增 `index_workspace` + `semantic_search` 工具。实现可分两级：先用轻量方案（符号提取 + BM25），再用可选向量方案（复用 `memory.ts` 的特征哈希，或接本地 embedding）。索引结果按文件 mtime 增量更新。
- **验收**：对 1 万文件仓库，"登录鉴权相关代码"查询的前 10 条结果命中率 > 70%。
- **前端包**：否（可选加索引进度 UI）。

### P2-6 没有文件监听工具

- **缺口**：`triggers.ts` 有 file 触发器（`triggers.ts:138-172`，fs.watch），但那是给工作流用的，agent 工具面没有 `watch` / `wait_for_change`。
- **现状**：`server/src/services/triggers.ts:138-172`。
- **参照**：`wait_for_file` / `watch` 类工具。
- **补齐**：新增 `wait_for_change` 工具，支持"等待某文件变化 / 等待某进程退出 / 等待某端口就绪"，带超时。
- **验收**：agent 能启动 dev server 并等待端口就绪后继续。
- **前端包**：否。

### P2-7 Notebook 只能执行，不能编辑单元格

- **缺口**：`notebook_exec` 只跑代码（`index.ts:1260`），`services/notebook.ts` 明确非容器级隔离（`:4-5`）。没有单元格增删改、没有输出持久化、没有变量状态管理。
- **现状**：`server/src/index.ts:1260`、`server/src/services/notebook.ts:4-5`。
- **参照**：Jupyter 式单元格模型。
- **补齐**：把 notebook 做成一等会话对象：单元格 CRUD、执行结果持久化、内核状态复用、Markdown 单元格。隔离至少做到独立子进程 + 资源上限。
- **验收**：一个 5 单元格的 notebook，变量在第 3 单元格定义、第 5 单元格可用。
- **前端包**：是。

### P2-8 Web Fetch 无 JS 渲染与登录态

- **缺口**：`web_fetch` 是 HTML→文本（`registry.ts:1802`），SPA 页面拿不到内容；`browserCdp` 有真实渲染（`browserCdp.ts:109-134`）但没和 `web_fetch` 打通，也没有登录态复用。
- **现状**：`server/src/tools/registry.ts:1802`、`server/src/services/browserCdp.ts:109-134`。
- **参照**：Playwright 渲染 + 持久化 profile。
- **补齐**：`web_fetch` 增加 `render: true` 走 CDP；引入持久化浏览器 profile（cookie/登录态），让用户登录一次后 agent 可复用。
- **验收**：抓取一个 React SPA 页面，能拿到渲染后的正文；复用登录态抓取需要登录的页面成功。
- **前端包**：否。

### P2-9 MCP 缺 `elicitation/create`

- **缺口**：新版 MCP 的人机交互请求（服务端向客户端要输入）未实现。MCP 服务器无法在长流程中向用户确认。
- **现状**：`server/src/mcp/client.ts`（未实现，`ABSORB-FROM-FASTPLAN.md:197` 已记录）。
- **参照**：MCP elicitation 规范。
- **补齐**：实现 `elicitation/create` 处理，转成 Wexora 的 `ask_user_question` 审批流（`questions.ts:473`），复用现有 UI。
- **验收**：一个会请求用户输入的 MCP 服务器，能在 Wexora 里弹出输入框并回传结果。
- **前端包**：否（复用现有问答 UI）。

### P2-10 MCP 缺 `sampling`

- **缺口**：MCP 服务器的 `sampling/createMessage` 请求不支持（`mcp.ts:287` 明确标注）。服务器无法借用客户端的 LLM 能力。
- **现状**：`server/src/services/mcp.ts:287`。
- **参照**：MCP sampling 规范。
- **补齐**：实现 sampling 请求，转发到当前会话的模型（走 `llm/executor.ts`），带模型与预算限制。
- **验收**：一个请求 sampling 的 MCP 服务器能拿到模型补全结果。
- **前端包**：否。

### P2-11 MCP 缺独立 SSE 传输

- **缺口**：只有 stdio + Streamable HTTP（`client.ts:48`、`:282`），市场条目里的 `sse` 被当 http 处理（`marketCatalog.ts:384`），GET SSE 流未实现（`client.ts:299`）。
- **现状**：`server/src/mcp/client.ts:48`、`:282`、`:299`；`server/src/services/marketCatalog.ts:384`。
- **参照**：MCP 的 SSE 传输（旧版规范仍大量使用）。
- **补齐**：实现独立 SSE 传输（GET 事件流 + POST 消息），并在市场条目里正确区分。
- **验收**：一个只提供 SSE 端点的 MCP 服务器能正常连接并列出工具。
- **前端包**：否。

### P2-12 自定义工具缺 schema 校验与热更新

- **缺口**：`customTool.*` 支持注册 HTTP 工具（`methods/tools.ts:391-416`），但没有 JSON Schema 校验、没有版本、没有失败熔断。
- **现状**：`server/src/methods/tools.ts:391-416`、`server/src/services/customTools.ts:162`。
- **参照**：工具 schema 校验 + 版本化。
- **补齐**：注册时校验 JSON Schema；运行时按 schema 校验入参；工具失败计入 `toolRetry` 熔断；支持版本与回滚。
- **验收**：注册一个 schema 非法的工具被拒绝；运行时不合法入参在调用前被拦截。
- **前端包**：是（工具编辑器）。

---

## 7. P3 —— 产品化与交互（15 项）

> **这一层是性价比最高的。** 下面前 5 项几乎不需要写新代码，只需要把已有的 RPC / 组件接上入口。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 说明 |
|---|---|---|---|
| P3-1 | 智能体页接线 | ✅ 完成 | 侧栏新增「智能体」入口（`SidebarNav` ITEMS） |
| P3-2 | 会话搜索 UI | ✅ 完成 | 命令面板输入即搜（`session.search`） |
| P3-3 | 会话导出 / 分享 UI | ✅ 完成 | 命令面板两项（Markdown 下载 / 复制分享链接） |
| P3-4 | 会话多标签挂载 | ✅ 完成 | `SessionTabs` 挂到 `ChatDomain`，改为不依赖 ctx |
| P3-5 | 分屏 | ✅ 完成 | 右栏两栏并排（主 + 次标签），非「两个会话」 |
| P3-6 | 命令面板扩展 | ✅ 完成 | 导航 / 会话 / 应用三组 + 会话搜索 |
| P3-7 | 全局快捷键 | ✅ 完成 | `Super+Shift+W`（macOS `Command+Shift+W`）唤出窗口 |
| P3-8 | 系统通知 | ✅ 完成 | 审批待处理时通知（仅窗口不在前台） |
| P3-9 | 自动更新 | ✅ 完成 | 自建 feed（`latest.json`）+ sha256 校验，未引入 electron-updater |
| P3-10 | 开机自启 | ✅ 完成 | `app.setLoginItemSettings` |
| P3-11 | 多窗口 | ✅ 完成 | 新窗口 + `?session=<id>` 定位会话 |
| P3-12 | 日志面板 | ✅ 完成 | 读主进程 `main.log` 尾部，可过滤 / 导出 |
| P3-13 | 明暗切换控件 | ✅ 完成 | 设置面板「外观」分区（明 / 暗 / 跟随系统） |
| P3-14 | Ctrl+P 文件跳转 | ✅ 完成 | 命令面板文件模式（`workspaceFiles.tree`） |
| P3-15 | Agent Bridge 占位处理 | ✅ 完成 | 接真实数据（上下文占用 / 用量 / 模型分布） |

**P3-5 的边界**：框架的 conversation 渲染器是单会话，**做不到「两个会话并排」**。
实现的是**右栏分屏**：任意两个标签（文件预览 / 终端 / 浏览器 / 交付物…）左右并排。
这覆盖了「边看代码边看终端」这类真实需求，但不是文档原本设想的「两个会话对比」。

**P3-9 的边界**：没有引入 `electron-updater`（它要求配置 publish provider，
而 Wexora 的更新源是自建的）。实现的是最小可用链路：`latest.json` 比对版本 →
下载 → sha256 校验 → 交给系统安装器并退出。**更新源需要自己部署**，
`latest.json` 格式：`{ version, url, sha256?, notes?, releasedAt? }`。

**P3-8 的触发点**：目前只接了「审批待处理」（`ApprovalsTab` 轮询时发现新审批）。
回合完成 / 子任务失败的通知需要订阅框架的 conversation 事件流，那要在
cordis 插件里做，本次没有接。

### 改动清单

| 文件 | 改动 |
|---|---|
| `src/features/sidebar-nav/SidebarNav.tsx` | 侧栏加「智能体」入口（P3-1） |
| `src/features/chat/rpc-bridge.ts` | 新增：RPC / 会话切换桥（供不在 slot 树里的组件用） |
| `src/features/chat/command-palette.tsx` | 重写：导航 / 会话 / 应用三组 + 会话搜索 + Ctrl+P 文件跳转（P3-2/3/6/14） |
| `src/features/chat/session-tabs.tsx` | 重写为不依赖 ctx，挂到 `ChatDomain`（P3-4） |
| `src/features/chat/appearance-section.tsx` | 新增：设置面板「外观」分区（P3-13） |
| `src/features/chat/system-section.tsx` | 新增：设置面板「系统」分区（通知 / 开机自启 / 更新）（P3-8/9/10） |
| `src/features/chat/notify.ts` | 新增：系统通知封装（P3-8） |
| `src/features/chat/log-viewer.tsx` | 新增：日志面板（P3-12） |
| `src/features/chat/chrome.ts` | 注入 RPC / 会话桥；注册外观 / 系统设置分区 |
| `src/features/chat/chrome-components.tsx` | Agent Bridge 接真实数据（P3-15） |
| `src/features/chat/ChatDomain.tsx` | 挂载 `SessionTabs` / `LogViewer`；处理 `?session=` |
| `src/features/preview/right-panel-store.ts` | 分屏状态（`split` / `secondaryId` / `toggleSplit`）（P3-5） |
| `src/features/preview/RightPanel.tsx` | 两栏渲染 + 分屏按钮（P3-5） |
| `src/features/preview/right-panel.css` | 分屏样式 |
| `src/features/agent/tabs/ApprovalsTab.tsx` | 新审批时发系统通知（P3-8） |
| `shell/src/main.ts` | 全局快捷键 / 通知 / 开机自启 / 更新 / 多窗口 / 日志 IPC（P3-7/8/9/10/11/12） |
| `shell/src/preload.ts` | 对应桥方法 |

### P3-1 智能体页代码完整但没有任何入口

- **缺口**：`src/features/agent/` 下有 13 个标签页（计划 / 任务 / 目标 / 子代理 / 工作流 / 用量 / Trace / 工具 / 权限 / 审批 / 审计 / 备份 / 记忆），全部接真实 RPC，但侧栏没有入口，全仓无 `openPage('agent')`。**用户根本打不开。**
- **现状**：`src/features/agent/`（13 个 tab 组件）、`src/features/pages/PageHost.tsx:133`、`src/features/pages/store.ts:11`、`src/features/chat/SidebarNav.tsx:55-60`（无 agent 项）。
- **参照**：dsh 桌面版的设置/智能体入口形态（按既有决策，不自创）。
- **补齐**：
  1. 在侧栏或设置页加「智能体」入口，路由到 `PageHost` 的 agent 视图。
  2. 首次进入时按 dsh 的信息架构分组（概览 / 行为 / 安全 / 数据），不要平铺 13 个 tab。
  3. 把「审批」「权限」两个高频 tab 提到会话内快捷入口（composer 旁），而不是藏在设置里。
- **验收**：从主界面 2 次点击内能到达计划、权限、审批三个页面。
- **前端包**：是（仅接线，无新逻辑）。

### P3-2 会话搜索后端有、前端零调用

- **缺口**：`session.search` 已实现（标题 + 全部消息全文匹配，最多 20 条，`sessions.ts:567-592`），前端没有任何调用。用户找历史会话只能靠侧栏肉眼翻。
- **现状**：`server/src/services/sessions.ts:567-592`；前端零调用（已 grep）。
- **参照**：Claude Code 的 `/resume` 搜索；桌面 agent 的会话检索。
- **补齐**：在命令面板（`command-palette.tsx`）加"搜索会话"，输入即搜、回车跳转；支持按时间/工作区过滤。
- **验收**：输入关键词能命中 3 个月前会话中的某条消息并跳转。
- **前端包**：是。

### P3-3 会话导出 / 分享后端有、前端零调用

- **缺口**：`session.export`（markdown/json）、`session.share`（token 分享）都已实现（`methods.ts:648-654`、`sessions.ts:1240-1256`），前端零调用。
- **现状**：`server/src/methods.ts:648-654`、`server/src/services/sessions.ts:1240-1256`。
- **参照**：会话导出为 Markdown / 分享链接。
- **补齐**：会话菜单加"导出"（md/json/含附件打包）与"分享"（生成只读链接，可撤销）。
- **验收**：导出的 Markdown 可在外部渲染，图片附件一并打包。
- **前端包**：是。

### P3-4 会话多标签组件写好了但没挂载

- **缺口**：`src/features/chat/session-tabs.tsx` 完整实现，但**无任何引用**（`session-tabs.tsx:43`）。同一时间只能看一个会话。
- **现状**：`src/features/chat/session-tabs.tsx:43`（无引用）。
- **参照**：多标签并行查看会话。
- **补齐**：挂载到 `ChatDomain`，支持 Ctrl+T 新标签、标签拖拽排序、会话状态保持。
- **验收**：同时打开 3 个会话，切换时各自滚动位置与输入草稿保留。
- **前端包**：是。

### P3-5 无分屏

- **缺口**：`session-tabs.tsx:5` 明确写"分屏未做"。无法左边看代码、右边看 agent 改。
- **现状**：`src/features/chat/session-tabs.tsx:5`。
- **参照**：IDE 式分屏。
- **补齐**：在已有多标签基础上加左右分屏（两个会话 / 会话 + 文件预览），复用右栏 `RightPanel` 的布局机制。
- **验收**：左会话右文件，两边独立滚动。
- **前端包**：是。

### P3-6 命令面板只有 5 条命令

- **缺口**：Ctrl/Cmd+K 只注册了 5 条（聚焦输入框 / 设置 / 刷新 / 重启 / 关于，`command-palette.tsx:25-56`）。而项目已有 200+ RPC 方法、13 个 agent 标签页、全部会话与技能。
- **现状**：`src/features/chat/command-palette.tsx:25-56`。
- **参照**：VS Code 式命令面板。
- **补齐**：把 RPC 方法、页面跳转、会话、技能、MCP 服务器、模型切换、最近文件全部纳入；支持模糊搜索与最近使用排序。
- **验收**：Ctrl+K 输入"权限"能直达权限页；输入会话标题能跳转。
- **前端包**：是。

### P3-7 没有全局快捷键

- **缺口**：`globalShortcut` 零引用（已 grep 确认）。应用不在前台时无法唤出。
- **现状**：全仓无 `globalShortcut`。
- **参照**：全局唤起（如 Cmd+Shift+Space）。
- **补齐**：注册全局快捷键唤出主窗口 / 聚焦输入框；可配置、可关闭；与系统快捷键冲突时提示。
- **验收**：应用在后台时按全局快捷键能唤出并聚焦输入框。
- **前端包**：否（Electron 主进程）。

### P3-8 没有系统通知

- **缺口**：只有 Web `Notification`（`bots/BotsSidebarSection.tsx:134`），没有 Electron 原生通知。长任务完成、审批等待、子代理失败时用户不在应用内就完全不知道。
- **现状**：`src/features/bots/BotsSidebarSection.tsx:134`。
- **参照**：原生通知 + 点击跳转。
- **补齐**：接入 Electron `Notification`；事件源包括：回合完成、审批待处理、子代理失败、定时任务完成、备份完成。支持"通知后跳转对应会话"。
- **验收**：应用最小化时，审批请求能弹出系统通知，点击后定位到该会话。
- **前端包**：是。

### P3-9 没有自动更新

- **缺口**：`docs/OPS.md:96` 明示"自动更新通道待接入；当前手动替换安装包"。`package.json` 无 `electron-updater`，`build.publish` 为空。
- **现状**：`docs/OPS.md:96`；`package.json`（无 `electron-updater`）；`host.updateInfo` 为占位（`methods.ts:246-251`）。
- **参照**：electron-updater + 自建更新源。
- **补齐**：
  1. 接入 `electron-updater`，配置 GitHub Releases 或对象存储作为更新源。
  2. 更新前自动 `backup.create`（`methods.ts:354`），失败可 `backup.restore`。
  3. 支持内网镜像与"跳过此版本"。
  4. 后端 `resources/server/dist` 与前端 asar 一起版本化，避免版本错配。
- **验收**：从 v0.1.0 升级到 v0.1.1，重启后版本号正确、数据不丢、失败可回滚。
- **前端包**：是（更新提示 UI）。

### P3-10 没有开机自启

- **缺口**：无 `app.setLoginItemSettings` 调用。
- **现状**：`shell/src/main.ts` 无相关代码。
- **参照**：开机自启 + 托盘常驻。
- **补齐**：设置页加开关；自启时最小化到托盘，不弹窗。
- **验收**：开启后重启系统，应用在托盘就绪且不抢焦点。
- **前端包**：是（设置项）。

### P3-11 没有多窗口

- **缺口**：单窗口单实例（`main.ts:981-1015`、`:1468-1473`）。无法把某个会话独立出来放在第二屏。
- **现状**：`shell/src/main.ts:981-1015`、`:1468-1473`。
- **参照**：会话独立窗口。
- **补齐**：会话可"在新窗口打开"，共享同一后端与数据；窗口间会话状态同步。
- **验收**：两个窗口同时打开同一会话，一边发送另一边实时更新。
- **前端包**：是。

### P3-12 没有日志面板与错误上报

- **缺口**：主进程只落盘 `main.log`（`main.ts:198-224`），UI 无日志查看；无 Sentry / 遥测 / 错误上报（全仓零引用）。用户遇到问题只能靠猜。
- **现状**：`shell/src/main.ts:198-224`。
- **参照**：日志面板 + 可选遥测。
- **补齐**：
  1. UI 加日志面板（按进程/级别过滤，可导出）。
  2. 错误统一走 `error.describe`（`methods.ts` 已有），UI 展示可操作的错误码与建议。
  3. 遥测默认关闭，显式开启后上报匿名崩溃与性能指标。
- **验收**：复现一个后端异常，UI 上能看到错误码、堆栈摘要、建议操作，并可一键导出日志。
- **前端包**：是。

### P3-13 没有明暗主题切换控件

- **缺口**：暗色由 `body[data-ds-dark-theme]` 接管，外观面板只有密度/字号/代码字体（`appearance.tsx:9-19`），**没有明暗切换**，只能跟随系统。
- **现状**：`src/features/chat/appearance.tsx:9-19`；`index.html:85-93`（跟随 `prefers-color-scheme`）。
- **参照**：明/暗/跟随系统三档。
- **补齐**：外观面板加三档切换；`AppearanceControls` 组件已实现但未引用（`appearance.tsx:45`），直接挂载。
- **验收**：切换明暗后立即生效，重启后保持。
- **前端包**：是（仅接线）。

### P3-14 宣传了 Ctrl+P 文件跳转但没有实现

- **缺口**：指南页写 `Ctrl + P` 打开工作区文件（`preview/RightPanel.tsx:249`），但**没有对应处理器**。这是"文档承诺了功能但功能不存在"，比单纯缺失更伤信任。
- **现状**：`src/features/chat/preview/RightPanel.tsx:249`。
- **参照**：VS Code 的 Quick Open。
- **补齐**：实现 Ctrl+P 模糊文件搜索（走 `workspaceFiles.tree` + `glob`），回车在右栏预览。
- **验收**：Ctrl+P 输入文件名片段能模糊匹配并打开。
- **前端包**：是。

### P3-15 Agent Bridge 视图是纯占位

- **缺口**：`chrome-components.tsx:37-46` 显示"该视图尚未接入数据源"。用户点开是一个空壳。
- **现状**：`src/features/chat/chrome-components.tsx:37-46`。
- **参照**：无。
- **补齐**：要么接入真实数据（推荐，复用 `agent/tabs/` 已有组件），要么在入口上隐藏并标注"开发中"，不要给用户一个空视图。
- **验收**：入口要么可用，要么不可见。
- **前端包**：是。

---

## 8. P4 —— 平台 / 多智能体 / 自动化（10 项）

> 这一层决定"能不能规模化"。Wexora 的 bot 体系（`bot.*` 全套）与工作流 DAG 已经比参照产品宽，缺的是**状态持久化、节点完备性、协作模型**。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 验证 |
|---|---|---|---|
| P4-1 | 工作流 subagent / subworkflow 节点 | ✅ 完成 | `verify-p4.mjs` 21/21 |
| P4-2 | cron 调度 | ✅ 完成 | 同上 |
| P4-3 | 定时任务重试 + 通知 | ✅ 完成 | 类型检查 + 审计 |
| P4-4 | goals/plans/todos/tasks 落盘 | ✅ 完成 | `verify-p4.mjs` 21/21 |
| P4-5 | worktree 合并 | ✅ 完成（P0-3 已实现） | `verify-git.mjs` 24/24 |
| P4-6 | 自定义 agent 定义文件 | ✅ 完成 | `verify-p4.mjs` 21/21 |
| P4-7 | 任务依赖 DAG 视图 | ✅ 完成 | 类型检查（纯 SVG 布局） |
| P4-8 | 远程 A2A 协议 | ✅ 完成 | `verify-p4.mjs` 21/21 |
| P4-9 | 模型对比入口 | ✅ 完成 | `verify-p4.mjs` 21/21 |
| P4-10 | bot 会话与普通会话统一 | ✅ 完成 | `verify-p4.mjs` 21/21 |

**P4-5 在 P0-3 就做了**：`worktree.mergeWorktree` 与 `git_merge_worktree` 工具
当时一起实现，这里不重复。

**P4-10 的实际情况**：bot 会话**本来就在** `SessionRecord` 上（`botId` 字段），
共享消息存储 / 搜索 / 导出。真正的缺口是 **bot 的 MEMORY.md 是文件态，
`memory.search` 搜不到**。现在 `BotService` 有一个记忆钩子，每次写 MEMORY.md
都按行同步进 `memory` 域（`scope: workspace`，`scopeId: bot:<id>`），
普通会话也能召回 bot 记住的事实。

**P4-8 的边界**：协议故意做小——一个方法（`agent.task`）、一个 JSON 体、
一个 bearer token。不做流式、不做取消、不做进度。远端 agent 必须显式配置
（`remoteAgent.set`），不做自动发现。适合「把任务派到另一台机器」，
不适合「跨机器的长任务编排」。

### 改动清单

| 文件 | 改动 |
|---|---|
| `server/src/workflow/artifacts.ts` | 移除 subagent/subworkflow 的校验拒绝，改为校验必填字段（P4-1） |
| `server/src/services/cron.ts` | 新增：cron 解析 + 下一次触发时间（P4-2） |
| `server/src/services/scheduler.ts` | 支持 cron；失败重试 + 退避 + 连续失败停用 + 失败回调（P4-2/3） |
| `server/src/services/state-persist.ts` | 新增：内存态定时快照 + 脏检查（P4-4） |
| `server/src/services/goals.ts` | 落盘 `goals.json`（P4-4） |
| `server/src/services/plans.ts` | 落盘 `plans.json`（P4-4） |
| `server/src/services/todos.ts` | 落盘 `todos.json`（P4-4） |
| `server/src/services/tasks.ts` | 落盘 `tasks.json`（P4-4） |
| `server/src/services/agentFiles.ts` | 新增：`.wexora/agents/*.md` 解析（P4-6） |
| `server/src/services/remoteAgents.ts` | 新增：远程 agent 注册表 + 客户端（P4-8） |
| `server/src/services/bots.ts` | 记忆钩子（P4-10） |
| `server/src/methods.ts` | `agent.task` RPC（P4-8） |
| `server/src/methods/tools.ts` | `remoteAgent.list/set` + 持久化（P4-8） |
| `server/src/index.ts` | 工作流 subagent/subworkflow 接线；task 工具 `remote` 参数；bot 记忆同步；scheduler 失败回调 |
| `src/features/agent/tabs/TaskDag.tsx` | 新增：任务依赖 DAG（P4-7） |
| `src/features/agent/tabs/TasksTab.tsx` | 列表 / DAG 视图切换（P4-7） |
| `src/features/agent/tabs/CompareTab.tsx` | 新增：模型对比（P4-9） |
| `src/features/agent/AgentSection.tsx` | 注册「模型对比」标签（P4-9） |

**新增验证脚本**：`verify-p4.mjs`（21）。

### P4-1 工作流缺 subagent / subworkflow 节点

- **缺口**：工作流引擎支持 tool/llm/branch/present/wait/http/foreach/loop/parallel/checkpoint 十种节点，但 **subagent 与 subworkflow 节点在校验阶段就被拒绝**（`artifacts.ts:179`），执行时返回 `{skipped:true}`（`engine.ts:318-342`）。这意味着工作流无法编排子智能体，只能编排工具。
- **现状**：`server/src/workflow/artifacts.ts:179`、`server/src/workflow/engine.ts:318-342`。
- **参照**：可编排子代理的工作流。
- **补齐**：实现 `subagent` 节点（复用 `index.ts:604-719` 的 task 能力）与 `subworkflow` 节点（递归调用 `WorkflowService.run`）；补最大深度与预算传递。
- **验收**：一个"规划 → 3 个并行子代理实现 → 汇总"的工作流能跑通。
- **前端包**：是（节点编辑器）。

### P4-2 定时任务不是 cron，只是间隔

- **缺口**：`scheduler.ts` 每 30s tick，只支持"每 N 秒/分/时"（`intervalMs >= 10000`），**没有 cron 表达式**。无法表达"每天 9 点"、"每周一 8:30"、"每月 1 号"。
- **现状**：`server/src/services/scheduler.ts:29-30`、`:73-96`、`:123-132`。
- **参照**：cron / rrule 标准表达式。
- **补齐**：引入 cron 解析（或 rrule），保留 interval 作为快捷方式；支持时区（按用户本地时区）；支持"错过后补跑/跳过"策略。
- **验收**：`0 9 * * 1-5` 在工作日 9:00 触发，周末不触发。
- **前端包**：是（表达式编辑器，带人类可读预览）。

### P4-3 定时任务失败无重试、无通知

- **缺口**：调度失败只写 taskCenter failed（`scheduler.ts:134-158`），没有重试、没有独立通知。夜间任务失败要等用户早上自己发现。
- **现状**：`server/src/services/scheduler.ts:134-158`；`services/jobs.ts` 也无失败重试。
- **参照**：指数退避重试 + 失败通知。
- **补齐**：失败按 `1m/5m/30m` 退避重试 N 次；最终失败发系统通知 + 写审计；支持"连续失败 M 次自动停用"。
- **验收**：一个必然失败的任务重试 3 次后停用，并产生一条通知。
- **前端包**：是。

### P4-4 goals / plans / todos / tasks 状态全部不落盘

- **缺口**：四个服务都用内存 `Map`（`goals.ts:103-105`、`plans.ts:142-144`、`todos.ts:134-136`、`tasks.ts:68-69`）。**进程重启即丢**。计划审批到一半重启，计划就没了。
- **现状**：`server/src/services/goals.ts:103-105`、`plans.ts:142-144`、`todos.ts:134-136`、`tasks.ts:68-69`。
- **参照**：持久化状态机。
- **补齐**：统一落盘到 `dataDir` 下的 JSON（与现有存储一致，不引入数据库）；启动时恢复；写操作走原子写（`utils/atomic-write.ts`）；为每个实体加 `revision` 做并发控制（goals 已有）。
- **验收**：创建计划 → 重启 → 计划与审批状态完整恢复。
- **前端包**：否。

### P4-5 worktree 缺合并与冲突解决

- **缺口**：`worktree.ts` 只能 create / remove / createBotWorktree（`worktree.ts:31-84`），**没有 merge / apply**。子代理在 worktree 里的成果无法回到主工作区，只能靠用户手工复制。
- **现状**：`server/src/services/worktree.ts:31-84`。
- **参照**：worktree → PR → merge 的标准链路。
- **补齐**：增加 `mergeWorktree`（`git merge --no-ff`）、`applyWorktreeDiff`（生成补丁应用到主工作区）、冲突时返回冲突文件列表与三方合并入口。
- **验收**：子代理在 worktree 改 3 个文件，一键合并回主分支；冲突时给出可读的冲突列表。
- **前端包**：是。

### P4-6 没有 `.claude/agents` 等价的自定义 agent 定义文件

- **缺口**：agent 只能通过 `agentPreset`（系统提示词 markdown）和 `subagentTemplate`（JSON）配置，**没有项目级的 agent 定义文件**。团队无法把"项目专用子代理"提交进仓库共享。
- **现状**：`server/src/services/agent-presets.ts:15-35`、`server/src/services/subagentTemplates.ts:24-62`；`promptLayers.ts:55-140` 只处理 `WEXORA.md` / `AGENTS.md` 提示词槽位。
- **参照**：`.claude/agents/*.md`（frontmatter 声明 name/description/tools/model）。
- **补齐**：支持 `.wexora/agents/*.md`（同时兼容 `.claude/agents`），frontmatter 声明 `name` / `description` / `tools` / `model` / `maxTurns`；项目级与用户级合并，项目级优先。
- **验收**：在项目里放一个 `.wexora/agents/reviewer.md`，`task` 工具能直接调用它。
- **前端包**：否（可选加管理 UI）。

### P4-7 任务依赖没有 DAG 可视化

- **缺口**：`tasks.ts` 支持 `dependsOn`（`tasks.ts:19-55`），但前端没有依赖图视图，只能看列表。复杂任务链无法判断阻塞关系。
- **现状**：`server/src/services/tasks.ts:19-55`；`agent/tabs/TasksTab.tsx`（列表视图）。
- **参照**：任务 DAG 图。
- **补齐**：任务板加 DAG 视图（复用 dsh 的图组件或轻量 SVG），支持拓扑排序、关键路径高亮、阻塞链路提示。
- **验收**：一个 10 任务的依赖链，DAG 视图能正确显示阻塞关系。
- **前端包**：是。

### P4-8 没有远程 A2A agent 协议

- **缺口**：子代理只在本地进程内（`subagents.ts:387-515`），无法把任务派给另一台机器上的 agent，也没有 agent 间通信协议。
- **现状**：`server/src/services/subagents.ts:387-515`。
- **参照**：A2A / ACP 类 agent 间协议。
- **补齐**：定义 agent 间 RPC（任务下发 / 状态查询 / 结果回传 / 取消），支持通过 `ssh_tunnel`（`index.ts:1845`）或 HTTP 连接远程 agent；本地子代理走同一抽象的进程内实现。
- **验收**：把一个子代理任务派到另一台机器执行，结果回传并汇总。
- **前端包**：否（可选加远程 agent 管理）。

### P4-9 模型对比能力没有产品化入口

- **缺口**：`modelCompare.run` RPC 已实现（`methods.ts` 运维观测区），但前端没有入口。用户无法"同一问题让 3 个模型答，并排看"。
- **现状**：`server/src/methods.ts`（`modelCompare.run`）；前端零调用。
- **参照**：多模型并排对比。
- **补齐**：会话内加"对比模式"，选 2–4 个模型并行回答同一 prompt，并排展示 + 用量对比。
- **验收**：同一问题 3 个模型并排回答，各自 token 与耗时可见。
- **前端包**：是。

### P4-10 bot 会话与普通会话是两套互不相通的模型

- **缺口**：`bot.*` 有独立的会话/记忆/soul/items 体系（`methods/bots.ts` 等），与普通 `session.*` 不共享。bot 产生的对话无法被普通会话引用，反之亦然。
- **现状**：`server/src/methods/bots.ts` 等；`services/bots.ts:580-597`（生成 `AGENTS.md` / `CLAUDE.md`）。
- **参照**：统一的会话模型，bot 只是会话的一种角色。
- **补齐**：让 bot 会话复用 `SessionRecord`（加 `role: 'bot'` 字段），共享消息存储、搜索、导出、记忆索引；保留 bot 专属的 soul/items 作为扩展字段。
- **验收**：在普通会话里能搜索到 bot 会话的消息；bot 会话可导出为同一格式。
- **前端包**：是。

---

## 9. P5 —— 工程化与交付（9 项）

> 这一层决定"演进速度"。当前状态是：**没有单测、没有 CI、没有自动更新、只有 Windows**。

### 实施状态（2026-12-23）

| ID | 项 | 状态 | 验证 |
|---|---|---|---|
| P5-1 | 单测框架 + 覆盖率 | ✅ 完成 | vitest，33 个测试文件（以 `npm test` 实测为准） |
| P5-2 | CI 流水线 | ✅ 完成 | `.github/workflows/ci.yml` + `cross-platform.yml` |
| P5-3 | pre-push 钩子 | ✅ 完成 | `.githooks/pre-push`（按改动面跑测试） |
| P5-4 | 跨平台（macOS/Linux） | ◐ 第一阶段 | 构建配置 + CI 矩阵；打包 / 签名未做 |
| P5-5 | SQLite + schema 迁移 | ◐ 第一阶段 | schema 版本化 + 迁移注册表；SQLite 未做 |
| P5-6 | i18n 运行时切换 | ✅ 完成 | 走框架 `locale.setLocale`；日期/数字走 `Intl` |
| P5-7 | 性能基线 + 启动归因 | ✅ 完成 | `scripts/bench-startup.mjs` + 启动分段日志 |
| P5-8 | 文档与代码对齐 | ✅ 完成 | 补 `CONTRIBUTING.md` / `SECURITY.md`；`check-docs.mjs` 校验死链 + 客户端栈版本 |
| P5-9 | 发布包自检 | ✅ 完成 | `verify-dist.mjs` 接进 `build-exe.ps1` |

**P5-4 只做了第一阶段。** 代码层的可移植性其实已经不错：所有 Windows 专属
服务（剪贴板 / 截屏 / 电脑操作 / DPAPI）都有 `process.platform !== 'win32'`
的降级路径，`killTree` / `jobs` 也有 POSIX 分支。这一阶段补的是
`electron-builder` 的 linux/mac target 与 CI 矩阵。**没做的是**：Rust 沙箱
辅助进程（`windows-sys`，Windows-only）、macOS 签名与公证、Linux 打包验证。

**P5-5 只做了第一阶段。** 给 goals / plans / todos / tasks 四个 JSON 存储加了
`_schemaVersion` 与迁移注册表（`store/schema.ts`），字段变更走迁移表而不是
读时兼容。**没做的是**：把会话事件 / 审计 / 用量迁到 SQLite——那要等数据量
真的成为问题（单会话 4000 事件上限、审计 8MB 轮转，目前都还有余量）。

### 改动清单

| 文件 | 改动 |
|---|---|
| `vitest.config.ts` | 新增：单测配置 + 覆盖率门禁（行 80 / 分支 70 / 函数 80） |
| `server/tests/*.test.ts` | 新增：cron / patch / schema / diff / budget / schema-migrate（82 个测试） |
| `.github/workflows/ci.yml` | 新增：静态检查 + 单测 + 验证脚本 + 构建冒烟 + 打包冒烟 |
| `.github/workflows/cross-platform.yml` | 新增：macOS / Linux 矩阵 |
| `.githooks/pre-push` | 新增：按改动面跑测试 |
| `scripts/check-docs.mjs` | 新增：文档死链检查 |
| `scripts/bench-startup.mjs` | 新增：启动性能基线 |
| `scripts/build-exe.ps1` | 接进发布包自检（P5-9） |
| `CONTRIBUTING.md` | 新增 |
| `SECURITY.md` | 新增 |
| `BOT_FEATURE_PLAN.md` | 修正不存在的 `AGENT_CAPABILITY_PLAN.md` 引用 |
| `server/src/store/schema.ts` | 新增：schema 版本 + 迁移注册表（P5-5） |
| `server/src/services/{goals,plans,todos,tasks}.ts` | 接进 schema 迁移（P5-5） |
| `server/src/index.ts` | 启动分段日志（P5-7） |
| `src/features/chat/{rpc-bridge,chrome,appearance-section}.tsx` | 语言运行时切换（P5-6） |
| `src/features/agent/tabs/GitTab.tsx` | 新增：版本标签页（快照 / 恢复 / 差异 / 提交历史）（P0-3） |
| `src/features/agent/tabs/format.ts` | 新增：日期 / 数字本地化（P5-6） |
| `server/src/methods.ts` | `git.status/diff/log/checkpoint/restore` RPC（P0-3） |
| `server/src/services/sessions.ts` | 读 / 网络 / meta 工具加并发信号量（P1-8 真 bug 修复） |
| `server/src/services/codeIndex.ts` | 检索阈值改为「max(0.1, 中位数×2)」自适应（P2-5） |
| `server/scripts/verify-p2-scale.mjs` | 新增：1 万文件规模验证（P2-5） |
| `package.json` | `test` / `test:coverage` / `docs:check` / `bench:startup` / linux+mac build target |

### P5-1 没有单元测试框架与覆盖率

- **缺口**：早期全仓无 vitest / jest / playwright 配置；当前已有 vitest 单测（`server/tests/*.test.ts`）+ 手写集成脚本（`verify-*.mjs`）+ E2E 三层，并配置覆盖率门禁（本节记录的是整改前缺口与当时基线，实时数量以 `check-docs` 校验段为准）。
- **现状（计数与代码同步由 `npm run docs:check` 校验）**：测试是 93 个手写 `verify-*.mjs` 脚本 + 12 个 E2E 用例；`server/scripts/verify-*.mjs`（93 个）、`e2e/run.mjs`（E01–E12）、`vitest，33 个测试文件`。
- **参照**：单测 + 集成 + E2E 三层 + 覆盖率门禁。
- **补齐**：
  1. 引入 vitest（与 Vite 栈一致），把纯函数（`contextBudget`、`pricing`、`toolPermissions` 规则求值、`memory` 打分）先补单测。
  2. 保留 verify 脚本作为集成层，纳入 `npm test`。
  3. 设覆盖率门禁（核心模块 80%）。
- **验收**：`npm test` 一条命令跑完全部测试并输出覆盖率；CI 上门禁失败即阻断合并。
- **前端包**：否。

### P5-2 没有 CI

- **缺口**：无 `.github/workflows`、无 `.gitlab-ci`、无 `.circleci`。`.gitee/` 只有 Issue/PR 模板。构建/测试/签名全靠本地脚本。
- **现状**：`.gitee/`（仅模板）；无 CI 配置。
- **参照**：PR 触发 → 静态检查 → 单测 → E2E → 打包验证。
- **补齐**：GitHub Actions（或 Gitee Go）流水线：pre-commit 四道静态检查 → vitest → `e2e/run.mjs` → `electron-builder --dir` 冒烟。产物不签名（CI 无证书），只做可运行性验证。
- **验收**：PR 自动跑完上述阶段，失败阻断合并。
- **前端包**：否。

### P5-3 pre-push 钩子缺失

- **缺口**：`.githooks/pre-commit` 注释称"测试按改动面在 pre-push 跑"，但 `.githooks/` 只有 pre-commit。**承诺的门禁不存在。**
- **现状**：`.githooks/pre-commit`；`.githooks/` 无 pre-push。
- **参照**：pre-commit 静态检查 + pre-push 测试。
- **补齐**：补 pre-push 钩子，按改动面跑对应 verify 脚本（与 pre-commit 的注释一致）；提供 `npm run hooks:install` 一键安装。
- **验收**：`git push` 时自动跑相关测试，失败阻断。
- **前端包**：否。

### P5-4 只有 Windows 单平台

- **缺口**：`electron-builder` 只配 `win32-x64`，`collect-server-deps.mjs:124-128` 显式剔除 darwin/linux 原生二进制。构建依赖 Rust（`package.json:59-60`）。
- **现状**：`package.json:219-236`（win 配置）、`scripts/collect-server-deps.mjs:124-128`。
- **参照**：macOS / Linux 双平台。
- **补齐**：分阶段——先让代码层可移植（去掉 Windows 专属 API 的硬依赖，如 `taskkill /T` 已有 POSIX 分支），再补 CI 的 macOS/Linux 构建矩阵，最后补签名与公证。
- **验收**：macOS 上能 `npm run build` 并启动，核心 E2E 通过。
- **前端包**：否。

### P5-5 无数据库与 schema 迁移

- **缺口**：全部数据是 `dataDir` 下的 JSON 文件，无 schema 版本表、无迁移框架。只有逐字段兼容（`memory.ts:851 migrateFact`、`skills.ts:881 migrateRecord`）。数据量上来后（会话、记忆、审计）性能与一致性都会出问题。
- **现状**：`server/src/store/paths.ts:18-32`；全仓无 CREATE/ALTER TABLE。
- **参照**：SQLite + 版本化迁移。
- **补齐**：分阶段——先给每个 JSON 加 `_schemaVersion` 字段与迁移注册表（低成本）；数据量大的域（会话事件、审计、用量）迁到 SQLite（`better-sqlite3` 或 `node:sqlite`），保留 JSON 作为导出格式。
- **验收**：v0.1 的 JSON 数据在 v0.2 启动时自动迁移，迁移可回滚。
- **前端包**：否。

### P5-6 i18n 只有中英，切换需整页刷新

- **缺口**：`ctx.locale.register/bind` 体系，语言仅 zh/en（5 个特性域各有 `locales.ts`）。切换语言写 localStorage 后 `window.location.reload()` 整页刷新（`appearance.tsx:56-65`）。
- **现状**：`src/features/*/locales.ts`、`src/features/chat/appearance.tsx:56-65`。
- **参照**：运行时切换、多语言、复数与日期本地化。
- **补齐**：引入 i18n 运行时（或扩展 dsh locale），支持无刷新切换；补齐复数、日期、数字格式；语言包外置便于社区贡献。
- **验收**：切换语言不刷新页面，日期/数字按语言本地化。
- **前端包**：是。

### P5-7 没有性能基线与启动归因

- **缺口**：无启动耗时统计、无内存基线、无大仓库下的性能数据。`ABSORB-FROM-FASTPLAN.md` 的 P3-6 已列「启动性能归因」。
- **现状**：无相关埋点。
- **参照**：启动分段耗时 + 内存基线 + 回归门禁。
- **补齐**：主进程加启动分段计时（Electron ready / 后端 ready / 首屏渲染）；CI 上记录基线，超阈值告警；大仓库（1 万文件）场景做专项测试。
- **验收**：冷启动到可交互 < 3s（目标值可调），CI 上每次 PR 输出耗时对比。
- **前端包**：否。

### P5-8 文档与代码漂移，引用了不存在的文档

- **缺口**：`README.md:120,126,131` 引用 `CONTRIBUTING.md`、`SECURITY.md`，`BOT_FEATURE_PLAN.md:1816` 引用 `AGENT_CAPABILITY_PLAN.md`——**三者均不存在**。`BOT_FEATURE_PLAN.md:1823` 称 UI 对齐 `0.2.3-alpha.4`，而 `package.json` 锁定 `0.1.1-rc.2`。
- **现状**：`README.md:120,126,131`、`BOT_FEATURE_PLAN.md:1816`、`:1823`。
- **参照**：文档与代码同仓库、同版本。
- **补齐**：补 `CONTRIBUTING.md` / `SECURITY.md`；把版本号、依赖版本改为从 `package.json` 生成；加一个文档链接检查脚本进 pre-commit。
- **验收**：`npm run docs:check` 无死链，版本号与 `package.json` 一致。
- **前端包**：否。

### P5-9 没有发布包自检

- **缺口**：`after-sign.cjs` 校验签名，但没有"安装包能否在干净机器上跑起来"的自检。`ABSORB-FROM-FASTPLAN.md` 的 P3-5 已列「发布包自检」。
- **现状**：`scripts/after-sign.cjs`。
- **参照**：发布前在干净环境安装 + 冒烟。
- **补齐**：`scripts/verify-dist.ps1`——解压安装包、校验文件清单与签名、在临时数据目录启动后端、跑核心 RPC 冒烟、检查资源完整性。
- **验收**：每次发版前跑一次，干净机器安装后可完成"新建会话 + 一次工具调用"。
- **前端包**：否。

---

## 10. 汇总表（65 项）

工作量：S ≤ 2 天 / M 3–5 天 / L 1–2 周 / XL > 2 周。「前端包」= 是否需要重新打包 asar。

### P0 安全与信任（8）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P0-1 | agent 工具 OS 级隔离 | L | 否 | 复用 `wexora-sandbox.exe` |
| P0-2 | 变更 diff 审阅 | M | 是 | — |
| P0-3 | git 安全网（工具 + 回合 checkpoint） | L | 是 | — |
| P0-4 | 参数级权限规则 | M | 是 | — |
| P0-5 | 工具子进程 env 白名单 | S | 否 | — |
| P0-6 | 审计哈希链 | M | 否 | — |
| P0-7 | 插件 OS 沙箱默认开启 | S | 否 | — |
| P0-8 | 网络出站策略 UI | M | 是 | `networkPolicy.*` 已有 |

### P1 主循环与上下文（11）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P1-1 | 自动 compact | L | 是 | `session.compact` 已有 |
| P1-2 | 会话树 / 父子会话 | XL | 是 | 存储 schema 变更 |
| P1-3 | reasoning 回灌 | M | 是 | — |
| P1-4 | thinking budget | M | 是 | — |
| P1-5 | prompt caching 扩展 | M | 是 | — |
| P1-6 | Gemini / Azure / Bedrock 协议 | L | 否 | — |
| P1-7 | 上下文自动选择 | L | 是 | `memory` 打分 |
| P1-8 | 并行工具上限可配置 | S | 否 | — |
| P1-9 | 子代理嵌套深度可配置 | S | 否 | — |
| P1-10 | 回合级 token / 成本护栏 | M | 是 | `pricing.ts` |
| P1-11 | 模型降级可观测 | S | 是 | — |

### P2 工具与执行环境（12）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P2-1 | `apply_patch` 语义 | M | 否 | — |
| P2-2 | 多文件事务写入 | M | 否 | — |
| P2-3 | PTY 交互式命令 | L | 否 | `node-pty` 已装 |
| P2-4 | 长任务统一 exec 模型 | M | 否 | `job_start` 已有 |
| P2-5 | 语义代码检索 | XL | 否 | 索引存储 |
| P2-6 | 文件监听工具 | S | 否 | `triggers.ts` 参考 |
| P2-7 | Notebook 单元格编辑 | L | 是 | — |
| P2-8 | Web Fetch 渲染 + 登录态 | M | 否 | `browserCdp` 已有 |
| P2-9 | MCP `elicitation/create` | M | 否 | `ask_user_question` 复用 |
| P2-10 | MCP `sampling` | M | 否 | `llm/executor` 复用 |
| P2-11 | MCP 独立 SSE 传输 | M | 否 | — |
| P2-12 | 自定义工具 schema 校验 | M | 是 | — |

### P3 产品化与交互（15）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P3-1 | 智能体页接线 | S | 是 | 纯接线 |
| P3-2 | 会话搜索 UI | S | 是 | RPC 已有 |
| P3-3 | 会话导出 / 分享 UI | S | 是 | RPC 已有 |
| P3-4 | 会话多标签挂载 | S | 是 | 组件已有 |
| P3-5 | 分屏 | M | 是 | 依赖 P3-4 |
| P3-6 | 命令面板扩展 | M | 是 | — |
| P3-7 | 全局快捷键 | M | 否 | — |
| P3-8 | 系统通知 | M | 是 | — |
| P3-9 | 自动更新 | L | 是 | 更新源 |
| P3-10 | 开机自启 | S | 是 | — |
| P3-11 | 多窗口 | L | 是 | — |
| P3-12 | 日志面板 + 错误上报 | M | 是 | — |
| P3-13 | 明暗切换控件 | S | 是 | 组件已有 |
| P3-14 | Ctrl+P 文件跳转 | S | 是 | `workspaceFiles.tree` |
| P3-15 | Agent Bridge 占位处理 | S | 是 | — |

### P4 平台 / 多智能体 / 自动化（10）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P4-1 | 工作流 subagent / subworkflow 节点 | L | 是 | `task` 工具 |
| P4-2 | cron 调度 | M | 是 | — |
| P4-3 | 定时任务重试 + 通知 | M | 是 | 依赖 P3-8 |
| P4-4 | goals/plans/todos/tasks 落盘 | L | 否 | 原子写已有 |
| P4-5 | worktree 合并 | L | 是 | — |
| P4-6 | 自定义 agent 定义文件 | M | 否 | — |
| P4-7 | 任务依赖 DAG 视图 | M | 是 | — |
| P4-8 | 远程 A2A 协议 | XL | 否 | `ssh_tunnel` 参考 |
| P4-9 | 模型对比入口 | M | 是 | RPC 已有 |
| P4-10 | bot 会话与普通会话统一 | L | 是 | 存储 schema 变更 |

### P5 工程化与交付（9）

| ID | 项 | 工作量 | 前端包 | 依赖 |
|---|---|---|---|---|
| P5-1 | 单测框架 + 覆盖率 | L | 否 | — |
| P5-2 | CI 流水线 | L | 否 | 依赖 P5-1 |
| P5-3 | pre-push 钩子 | S | 否 | — |
| P5-4 | 跨平台（macOS/Linux） | XL | 否 | 去 Windows 硬依赖 |
| P5-5 | SQLite + schema 迁移 | XL | 否 | — |
| P5-6 | i18n 运行时切换 | M | 是 | — |
| P5-7 | 性能基线 + 启动归因 | M | 否 | — |
| P5-8 | 文档与代码对齐 | S | 否 | — |
| P5-9 | 发布包自检 | M | 否 | — |

**合计 65 项**：P0 8 / P1 11 / P2 12 / P3 15 / P4 10 / P5 9。
其中 **S 级 16 项**（约 5 人日）可立刻做，且包含 P3-1、P3-2、P3-3、P3-4、P3-13 五个"纯接线"项——**这是投入产出比最高的一批**。

---

## 11. 建议实施顺序

### 里程碑 0：先让用户摸得到（1 周，约 5–7 人日）

> 全部是接线，不写新逻辑。做完立刻能感知到"功能变多了"。

1. P3-1 智能体页接线
2. P3-2 会话搜索 UI
3. P3-3 会话导出 / 分享 UI
4. P3-4 会话多标签挂载
5. P3-13 明暗切换控件
6. P3-15 Agent Bridge 占位处理
7. P3-14 Ctrl+P 文件跳转

### 里程碑 1：把"unsafe"变成"safe"（2 周）

1. P0-1 agent 工具 OS 级隔离
2. P0-2 变更 diff 审阅
3. P0-3 git 安全网
4. P0-5 工具子进程 env 白名单
5. P0-7 插件 OS 沙箱默认开启
6. P0-8 网络出站策略 UI

> P0-1 是这一阶段的核心。没有它，P0-2 的 diff 审阅只是"让用户看到"，而不是"让用户放心"。

### 里程碑 2：把"能跑"变成"跑得久"（3 周）

1. P1-1 自动 compact
2. P1-3 reasoning 回灌
3. P1-4 thinking budget
4. P1-5 prompt caching 扩展
5. P1-10 回合级 token / 成本护栏
6. P1-11 模型降级可观测

> 上下文四件套（压缩 / 回灌 / caching / 护栏）建议一起做，单独上一个环意义有限。

### 里程碑 3：把"能看"变成"能改完"（3 周）

1. P2-1 `apply_patch` 语义
2. P2-2 多文件事务写入
3. P2-3 PTY 交互式命令
4. P2-4 长任务统一 exec 模型
5. P2-9 MCP `elicitation`
6. P2-10 MCP `sampling`
7. P2-11 MCP 独立 SSE

### 里程碑 4：把"单会话"变成"平台"（4 周）

1. P4-1 工作流 subagent 节点
2. P4-2 cron 调度
3. P4-4 goals/plans/todos/tasks 落盘
4. P4-5 worktree 合并
5. P4-6 自定义 agent 定义文件

### 里程碑 5：把"手工"变成"自动"（持续）

1. P5-1 单测框架 + 覆盖率
2. P5-2 CI 流水线
3. P5-3 pre-push 钩子
4. P5-9 发布包自检
5. P3-9 自动更新
6. P5-7 性能基线
7. P5-5 SQLite 迁移（数据量驱动，不提前做）
8. P5-4 跨平台（战略决策后再做）

---

## 12. 不建议做

| 项 | 原因 |
|---|---|
| **重写 agent 主循环** | `sessions.ts:1884-2216` 的循环已经具备并发工具、流式执行、权限门、取消、队列。重写风险远大于收益，应在其上增量改进。 |
| **自研向量数据库** | P2-5 的语义检索先用 BM25 + 符号索引即可，等确有需求再上向量库。引入原生依赖会拖累打包。 |
| **自建插件运行时** | 已有 cordis + 子进程沙箱 + 签名 + 静态扫描，形态已定。不要另起一套。 |
| **多租户 / 计费 / 支付** | 本地单用户定位，这些是 ToB 形态，带来无收益复杂度。 |
| **移动端** | 与"本地优先桌面工作台"定位冲突。 |
| **TUI / CLI 版本** | 参照产品有，但 Wexora 的核心差异是桌面体验，做 CLI 会分散资源。 |
| **提前做跨平台** | 在 Windows 上还有大量功能缺口时做 macOS/Linux，会同时放大测试矩阵。等 P0–P3 收敛后再启动。 |

---

## 13. 证据索引

### Wexora 侧关键现状

| 结论 | 路径 |
|---|---|
| agent 工具主进程内执行 | `server/src/tools/registry.ts:509`、`:1500`、`:1534` |
| 插件已子进程化 + Job Object | `server/src/sandbox/PluginSandboxHost.ts:112`、`:140` |
| 插件 preload 拦截 | `server/src/sandbox/preload.ts:161-443` |
| 无 git 工具 | 全库 grep `name:'git_*'` 无结果 |
| worktree 无合并 | `server/src/services/worktree.ts:31-84` |
| 审批按工具名 + 命令分类 | `server/src/services/toolPermissions.ts:249`、`:416-446` |
| 工具 env 合并进 process.env | `server/src/tools/registry.ts:514` |
| 审计纯追加无哈希链 | `server/src/services/audit.ts:106-208` |
| 自动 compact 未接线 | `server/src/services/sessions.ts:972`；仅 `methods.ts:769` 调用 |
| 无会话树 | `server/src/services/sessions.ts:58-140`、`:679-712` |
| reasoning 不回灌 | `server/src/services/sessions.ts:2085` |
| Anthropic 无 thinking 参数 | `server/src/llm/executor.ts:458-473` |
| caching 仅 Anthropic | `server/src/index.ts:1993` |
| 仅 4 种协议 | `server/src/llm/executor.ts:113-129` |
| 并行工具硬编码 4 | `server/src/services/sessions.ts:2515` |
| 子代理深度上限 2 | `server/src/index.ts:630` |
| 无 PTY（agent 侧） | `server/src/tools/registry.ts:509` vs `services/terminal.ts:12` |
| run_command 300s 上限 | `server/src/tools/registry.ts:135-136` |
| 无 MCP elicitation / sampling | `server/src/services/mcp.ts:287`；`ABSORB-FROM-FASTPLAN.md:197` |
| MCP 无独立 SSE | `server/src/mcp/client.ts:48`、`:282`、`:299` |
| 工作流无 subagent 节点 | `server/src/workflow/artifacts.ts:179`、`engine.ts:318-342` |
| 调度非 cron | `server/src/services/scheduler.ts:29-30`、`:123-132` |
| goals/plans/todos/tasks 内存态 | `goals.ts:103-105`、`plans.ts:142-144`、`todos.ts:134-136`、`tasks.ts:68-69` |
| 智能体页无入口 | 全库 grep `openPage('agent')` 无结果；`src/features/pages/store.ts:11` |
| 会话搜索/导出/分享前端零调用 | `server/src/methods.ts:648-654`；`src/features/chat` 无引用 |
| 多标签未挂载 | `src/features/chat/session-tabs.tsx:43` |
| 命令面板 5 条 | `src/features/chat/command-palette.tsx:25-56` |
| 无全局快捷键 / 无自动更新 | 全库 grep `globalShortcut` / `electron-updater` 无结果 |
| 无 CI / 无 pre-push | `.githooks/` 仅 pre-commit；无 `.github/workflows` |
| 无单测框架 | 无 vitest/jest 配置；仅 `server/scripts/verify*.mjs` |
| 仅 win32-x64 | `package.json:219-236`；`scripts/collect-server-deps.mjs:124-128` |
| 无数据库 | `server/src/store/paths.ts:18-32`；全仓无 SQL |

### 关联文档

| 文档 | 关系 |
|---|---|
| `docs/ABSORB-FROM-FASTPLAN.md` | 对标 FastPlan 的 P0–P3 清单，本文与其互补，不重复 |
| `BOT_FEATURE_PLAN.md` | bot 体系规划，本文 P4-10 与之相关 |
| `docs/OPS.md` | 运维现状，自动更新待接入（`:96`） |
| `docs/BOTS.md` | bot 体系说明 |