# Wexora 智能体能力优化方案（对标并超越 dsh）

> 日期：2026-12-24
> 基线：`D:\Wexora` + `@deepseek-ai/dsh-*` `0.1.1-rc.2`
> 目标：把「已接入」变成「已闭环」，并在 Agent 预设、插件市场、插件生效链路上超过 dsh 官方客户端
> 证据：本地源码 + `node_modules/@deepseek-ai/*/README.zh.md`

> **2026-12-24 更新：dsh 插件与插件市场已从应用中移除。** 产品只保留 MCP 与技能市场；
> 本文中关于 `pluginMarket` / `pluginCatalog` / 插件沙箱 / 插件健康分的章节仅作历史记录，
> 对应代码与 RPC 已删除。

---

## 0. 结论

Wexora 已经把 dsh 的**能力面**搬得很宽：57 个 client bundle（40 个官方 dsh entry + 17 个 `@wexora/*` 自有插件）、15 个 Agent 管理页、插件市场（15,568 条目录快照）、MCP / Skills / 子智能体 / 工作流 / 审计 / 备份 / 用量 / 轨迹都在。

P0 与 P1 已经落地，重点补齐了三条断点：

1. **Agent 预设从「一段 markdown」变成「组装单元」**：目录式存储 + `agent.cordis.yml` / `preset.yml` + v2 schema（模型、工具、权限、沙箱、技能、MCP、插件、预算、eval）+ 版本历史 / 回滚 / 导入导出 / 离线试运行 + Agent Studio（`PresetsTab`）。
2. **插件从「装得上」走到「装得上且真生效」**：manifest v2 校验、内置 resolver / lockfile、双入口扫描、`contributes`（tools / webServer / settings / ui）端到端消费与卸载撤销、签名 catalog / 依赖图 / 兼容性矩阵 / 评分评论 / 离线镜像 / AI 搜索、客户端能力代理与授权。
3. **市场从「目录 + 安装器」变成「可信分发面」**：插件 catalog 支持 Ed25519 验签与信任根、离线镜像、`pluginMarket.*` RPC；技能市场接入 ModelScope / Hugging Face 远程源与内置回退；MCP 增加 authorization code + PKCE 与 device flow、token 刷新与撤销。

P2 平台化与 P3 运营闭环都已落地：预设 eval / 发布门禁 / 灰度 / 遥测与自动回滚（P2-1，P3-1 已接治理面板）、插件健康分 / 崩溃归因 / SBOM / advisory（P2-2 / P2-4，P3-2 已接市场详情页）、eval runner 真实工具循环（P3-3）、Linux bwrap / macOS sandbox-exec 隔离（P3-4）、发布门禁与 advisory 注入（P3-5），并完成 P3 接线与 OS 隔离加固（首次 eval 404、市场 facade、沙箱宿主路径 / macOS 系统根 / 临时目录）。仍未完成的是 Windows AppContainer 硬隔离，详见第 6 章「P3 完成状态」。

P4 多智能体编排与生产化也已落地：定时重试状态机（退避 / 最终失败回调 / 连续失败自动停用 / 成功清零）、子智能体控制面（`listDescendants` / `send` / `report` / `usage` / 防跨父 `interrupt`）、能力交集与模板 CRUD、编排器单角色重试与回调、`/api/health` 探活、预设组合运行时（模板 / 工作流 / MCP / 技能 / 并发）均已接线，`npm run agent-p4:verify` 37 项全通过。会话级断点续跑（P4-18）已由 P6 补齐；多租户隔离（P4-17）落地为进程级命名空间，共享进程行级隔离仍未实现。详见第 7 章「P4 完成状态」。

P5 生产化与体验补全也已落地：编排器共享记忆 / 结构化产物 / 角色工具面 / 预算（P5-1）、子智能体 token 与成本双配额继承（P5-2）、子智能体控制面 UI（P5-3）、健康检查深度探针（P5-4）、定时重试状态跨重启恢复（P5-5）、工作流 checkpoint 摘要与并发 resume 守卫（P5-6）均已接线，`npm run agent-p5:verify` 25 项全通过。

P6 缺口补齐完成：会话级 checkpoint / 列表 / 回滚 / 跨重启持久化（P4-18）、沙箱二进制随包分发 + SHA256 校验（P5-8）、advisory 企业镜像自动同步（P5-9）、进程级租户数据目录隔离（P5-7 / P4-17），`npm run agent-p6:verify` 25 项全通过。

一句话：**P0 接线、P1 闭环、P2 平台化、P3 运营闭环、P4 多智能体编排与生产化、P5 生产化与体验补全、P6 缺口补齐均已完成并通过自动化验收；剩余硬骨头只有 Windows AppContainer 硬隔离（受打包签名阻塞）与共享进程内的行级租户隔离 / 配额。**

---

## 1. 评估基线

| 维度 | 说明 |
|---|---|
| 能力存在性 | 代码里有没有 |
| 接线完整性 | 有没有接到 UI / RPC / 会话 / 设置 |
| 用户可感知 | 用户能不能看见、点得到、用得上 |
| 可组合性 | 能否被预设 / 插件 / 子智能体组合 |
| 安全与可审计 | 权限、签名、回滚、审计 |

评级：**A** 完整闭环 / **B** 有实现但接线不全 / **C** 只有壳或假实现。

---

## 2. 差距总表

| 编号 | 领域 | 现状（证据） | 等级 | 优先级 | 目标 |
|---|---|---|---|---|---|
| P0-1 | Agent 预设 | ✅ 已修复：注册 `agent-presets` 命名空间 + 旧键迁移 + 统一 resolver（`server/src/index.ts` / `methods.ts` / `onboarding/plugin.ts`） | C→A | P0 | 命名空间对齐 + 迁移 |
| P0-2 | Agent 预设 | ✅ 已修复：`openDocument` 写文档、真实打开、缺失降级（`agent-presets.ts`） | C→A | P0 | 真正打开目录 / 降级显示路径 |
| P0-3 | Agent 预设 | ✅ 已修复：`agentPreset.update` + 版本历史 + 系统预设只读 | C→A | P0 | 增加 update + 版本历史 |
| P0-4 | Agent 预设 | ✅ 已修复：非空会话返回 `agent-preset-locked`，空白可切、同预设幂等 | B→A | P0 | 非空会话返回 `agent-preset-locked` |
| P0-5 | 客户端装配 | ✅ 已修复：9 个官方 UI bundle 进 `roster.ts`；另 4 个为 dev/平台/内核模块，已有既定路径 | B→A | P0 | 9 个 UI bundle 逐项接线 |
| P0-6 | 插件安装 | ✅ 已修复：内置 registry resolver + `wexora-lock.json`，不再依赖外部 `npm` | B→A | P0 | 内置 resolver + lockfile |
| P0-7 | 插件安装 | ✅ 已修复：`yauzl` 解 zip，支持 tar.gz / zip / 目录 / release asset | B→A | P0 | 支持 zip / release asset |
| P0-8 | 插件扫描 | ✅ 已修复：`scanPluginEntries` 双入口扫描，安装校验与 audit 共用 | B→A | P0 | 双入口扫描 |
| P1-1 | Agent 预设 | ✅ 已修复：v2 schema + 目录式文档 + 迁移 + 版本历史（`agentPresetSchema.ts` / `agent-presets.ts`） | C→A | P1 | preset schema v2 |
| P1-2 | Agent 预设 | ✅ 已修复：`PresetsTab` + `presetSelect` / `presetDryRun`（`src/features/agent/tabs/PresetsTab.tsx`） | B→A | P1 | Agent Studio |
| P1-3 | Agent 预设 | ✅ 已修复：目录扫描 + 官方 `agent.cordis.yml` + roots / mount / composeFrom / broken（`agent-presets.ts`） | C→A | P1 | 目录式预设 + 迁移 |
| P1-4 | 插件 | ✅ 已修复：manifest v2 校验 + `contributes`（tools / webServer / settings / ui）消费与撤销（`pluginContributes.ts`） | B→A | P1 | manifest v2 |
| P1-5 | 插件 | ✅ 已修复：安装 → host load → 贡献 → 禁用 → 卸载全链路断言（`verify-agent-p1-plugins.mjs`，68 项） | C→A | P1 | 兼容测试 harness |
| P1-6 | 插件市场 | ✅ 已修复：Ed25519 验签 + 依赖图 + 兼容性矩阵 + 评分评论 + 离线镜像 + AI 搜索（`pluginCatalog.ts`） | B→A | P1 | 市场服务端 |
| P1-7 | 插件安全 | ✅ 已修复：风险分级 + 显式授权 + 能力代理 + 完整性校验（`market/sandbox.ts`）；非 OS 级硬隔离 | C→B+ | P1 | iframe/Worker + 能力代理 |
| P1-8 | Skills / MCP | ✅ 已修复：技能市场接 ModelScope / Hugging Face；MCP authorization code + PKCE / device flow（`marketCatalog.ts` / `mcp.ts`） | B→A | P1 | 远程市场 + 交互式 OAuth |
| P2-1 | ✅ 已修复：eval suite + 发布门禁 + 百分比灰度 + 遥测聚合 + 越线自动回滚（`presetGovernance.ts`，27 项）；P3-1 已接治理面板，P3-3 已注入真实工具循环 | C→A | P2 | 已完成 |
| P2-2 | ✅ 已修复：健康分 + 崩溃归因（含运行时子进程退出）+ 自动更新失败回滚（`pluginHealth.ts`，20 项） | B→A- | P2 | 健康分接入市场排序 |
| P2-3 | ✅ 部分修复：`net.hosts` 白名单 + preload 能力护栏（11 项）；P3-4 已落地 Linux bwrap / macOS sandbox-exec；Windows 仍为 Job Object | B→A- | P2 | Windows AppContainer |
| P2-4 | ✅ 已修复：SPDX-lite SBOM + advisory 扫描 + 供应链状态（20 项）；P3-5 增加 advisory 注入脚本与发布门禁 | C→A- | P2 | 企业镜像自动同步 |
| P3-1 | ✅ 已修复：预设治理面板（eval suite / 运行 / 历史 / 发布门禁 / 灰度 / 遥测）接入 `PresetsTab` | C→A | P3 | 运行时目检 |
| P3-2 | ✅ 已修复：插件市场详情页健康分 / 崩溃归因 / SBOM / advisory 面板，按安装记录 id 聚合 | C→A | P3 | 浏览器目检 |
| P3-3 | ✅ 已修复：eval runner 接真实工具循环（≤6 步 / allow / deny / requireApproval / token / 成本） | C→A | P3 | 已完成 |
| P3-4 | ✅ 部分修复：Linux bwrap / macOS sandbox-exec / Windows Job Object 计划与显式回退 | B→A- | P3 | Windows AppContainer |
| P3-5 | ✅ 已修复：发布门禁 `release:gate` + advisory 注入 `import-advisories` + CI 跑 P0–P3 | C→A | P3 | 接入真实发布流水线 |
| P4-1 | 多智能体编排 | ✅ 已修复：工作流 `subagent` / `subworkflow` 节点执行 + 子流程继承父 runId（`workflow/engine.ts`） | B→A | P4 | 工作流内派发子智能体 |
| P4-3 | 定时调度 | ✅ 已修复：重试退避状态机 + 最终失败回调 + 连续失败自动停用 + 成功清零（`scheduler.ts`） | B→A | P4 | 定时任务可靠重试 |
| P4-5 | 子智能体 | ✅ 已修复：控制面（descendants / send / report / usage / 防跨父 interrupt）+ RPC + 工具（`subagents.ts` / `methods/subagents.ts` / `index.ts`） | C→A | P4 | 子智能体可寻址 / 可通信 / 可计量 |
| P4-7 | 能力与模板 | ✅ 已修复：能力交集 + 模板 CRUD + 引用校验（`subagentCaps.ts` / `subagentTemplates.ts`） | B→A | P4 | 声明不能越权，模板可运营 |
| P4-11 | 可观测性 | ✅ 已修复：trace 成本 / 耗时 / 状态 + usage 聚合（`subagents.ts`） | B→A- | P4 | 子智能体可计量 |
| P4-14 | 编排器 | ✅ 已修复：onStep / onFailure / retryPerRole（`orchestrator.ts` / `index.ts`） | C→A- | P4 | 角色轮转可重试可回调 |
| P4-15 | 生产化 | ✅ 已修复：`/api/health` live / ready / uptime / version / dependencies（`server.ts`） | C→A- | P4 | 壳 / 编排器可探活 |
| P4-16 | 预设组合 | ✅ 已修复：resolvePresetRuntime + 引用校验 + 并发收紧（`presetRuntime.ts` / `methods.ts`） | C→A | P4 | 预设字段真被消费 |
| P4-17 | 多租户 | ✅ 部分修复：进程级租户命名空间 `<dataRoot>/tenants/<id>/` + `tenant.info` + 启动校验（P6）；共享进程行级隔离未完成 | C→B+ | P4 | 多租户隔离 |
| P4-18 | 断点续跑 | ✅ 已修复：工作流 checkpoint（P5-6）+ 会话级 checkpoint / 列表 / 回滚 / 跨重启持久化（P6） | C→A | P4 | 长任务断点续跑 |
| P5-1 | 编排器 | ✅ 已修复：共享记忆 / 结构化产物 / 角色工具面 / 预算拦截（`orchestrator.ts`） | C→A | P5 | 角色可协作、可计量 |
| P5-2 | 子智能体 | ✅ 已修复：token / 成本双配额 + 父会话预算继承（`subagents.ts`） | C→A | P5 | 子智能体预算可控 |
| P5-3 | 子智能体 UI | ✅ 已修复：用量汇总 / 后代树 / 外发消息 / 回报父会话（`SubagentsTab.tsx`） | C→A | P5 | 控制面可视化 |
| P5-4 | 可观测性 | ✅ 已修复：磁盘水位 / 插件健康 / 调度器 / 模型就绪深度探针（`server.ts` / `index.ts`） | B→A | P5 | 健康检查可定位 |
| P5-5 | 定时调度 | ✅ 已修复：失败态落盘 + 重启恢复 + `status()` 摘要（`scheduler.ts`） | B→A | P5 | 重试链可恢复 |
| P5-6 | 工作流 | ✅ 已修复：checkpoint 摘要 / 失败落盘 / 并发 resume 守卫（`workflows.ts`） | C→A- | P5 | 长任务可续跑 |
| P5-7 | 多租户 | ✅ 部分修复：进程级租户命名空间 + `tenant.info`（P6）；共享进程隔离未完成 | C→B+ | P5 | 多租户隔离 |
| P5-8 | 沙箱分发 | ✅ 已修复：`dist/sandbox/<platform>-<arch>/` 随包分发 + SHA256 manifest + 校验失败拒绝执行（P6） | C→A- | P5 | 打包态硬隔离 |
| P5-9 | 供应链 | ✅ 已修复：企业镜像 ETag 增量拉取 + 去重合并 + 原子写 + `advisory.sync/status`（P6） | C→A- | P5 | 企业镜像自动同步 |

---

## 3. P0：接线修复（1 周内）

> 这一阶段不改架构，只把「已经写了一半」的东西接上。目标是让官方预设选择器、插件安装、客户端装配在真实使用中不再静默失效。

### P0 完成状态（2026-12-24）

| 编号 | 状态 | 实现位置 | 验证 |
|---|---|---|---|
| P0-1 | ✅ 完成 | `server/src/index.ts`（注册 `agent-presets` + 旧键迁移 + 提示词层解析）、`server/src/services/agent-presets.ts`（`resolveDefaultAgentPreset` 唯一事实源）、`server/src/methods.ts`（list / create 共用）、`src/features/onboarding/plugin.ts`（双写） | 新键优先 / 旧键兜底 / 静态 `isDefault` 兜底 / 提示词层共用均通过 |
| P0-2 | ✅ 完成 | `server/src/services/agent-presets.ts`（`docRoot` / `syncDocuments` / `openDocument`） | 文档落地、缺失降级 `opened=false` 通过 |
| P0-3 | ✅ 完成 | `agent-presets.ts` `update()`、`methods.ts` `agentPreset.update`、`src/features/models/connection-api.ts` facade | 编辑回读、版本 +1、系统预设只读通过 |
| P0-4 | ✅ 完成 | `server/src/methods.ts` `agentPreset.select` | 空白可切 / 有消息锁定 / 同预设幂等通过 |
| P0-5 | ✅ 完成 | `src/features/chat/roster.ts` | 9 个 UI bundle 全部进 `UI_CLIENT_PLUGINS`；`hmr` / `slots` / `primitives` / `web` 按既定路径工作 |
| P0-6 | ✅ 完成 | `server/src/services/pluginMarket.ts` `installDependencies` | 网络用例安装 `is-number@7.0.0` 并写 `wexora-lock.json` 通过 |
| P0-7 | ✅ 完成 | `pluginMarket.ts` `extractZip` / `downloadArchive` | zip 解包、zip-slip 防护、条目/大小限制通过 |
| P0-8 | ✅ 完成 | `pluginMarket.ts` `scanPluginEntries` | host + client 双入口扫描，安装校验与 `audit()` 共用 |

回归脚本：`node server/scripts/verify-agent-p0.mjs`（21 项离线用例）；设置 `WEXORA_VERIFY_NETWORK=1` 再跑一次覆盖内置 npm resolver（+3 项）。

> 说明：P0-6/7/8 的实现已完成并通过现有回归；依赖指纹、断网缓存、恶意 zip、client 危险 API 的专项用例尚未覆盖，列在各自验收清单中。

### P0-1 修复 Agent 预设 settings 命名空间 ✅

**现状（修复前）**

- `server/src/index.ts:321` 在 `wexora-onboarding` 命名空间注册 `defaultAgentPreset`。
- 官方 `dsh-client-ui-agent-preset` README 明确：写入目标是 `agent-presets` 命名空间的 `default` 字段，且宿主创建会话时解析的也是这个字段。
- 结果：官方预设选择器写入的值 Wexora 不读；Wexora 写进 `wexora-onboarding` 的值官方 UI 不显示。两边各写各的。

**改法**

1. 注册 `agent-presets` 命名空间，字段 `default: string`，默认 `''`。
2. 保留 `wexora-onboarding.defaultAgentPreset` 作为旧键，启动时做一次迁移：旧键非空且新键为空时写入新键。
3. `agentPreset.list`、`session.create` 与提示词层（`enhancements.agentPreset`）共用 `resolveDefaultAgentPreset`：`agent-presets.default` → `wexora-onboarding.defaultAgentPreset` → 静态 `isDefault`，保证「列表里打勾的」「新会话真正用的」「提示词实际读的」是同一个值。
4. 问境引导设置页双写新键 + 旧键；官方 General 设置行写新键后，`agentPreset.list` 的 `isDefault` 立即跟随，两个 UI 不再互相覆盖。

**验收**

- 在官方 General 设置行改默认预设，`agentPreset.list` 的 `isDefault` 与新会话同时跟随。
- 旧键仍可读，升级不丢配置；新键清空后回退旧键，旧键也清空后回退静态 `isDefault`。
- 问境引导设置页与官方 General 行双写同一事实。

### P0-2 实现 `agentPreset.openDocument` ✅

**现状（修复前）**：`server/src/methods.ts:1425` 直接 `return { opened: true }`，点击没有任何反应。

**改法（已完成）**

- `docRoot = <dataDir>/agent-presets`；`syncDocuments()` 为每个预设写 `<id>.md`，系统预设写 `_system/<id>.md`。
- `openDocument` 按平台调用 `cmd /c start ""`（Windows）/ `open`（macOS）/ `xdg-open`（Linux），`detached + unref`，并等 `spawn` / `error` 事件再回报，避免假成功。
- 文档缺失返回 `{ opened: false, hasDocument: false, path }`，UI 显示可复制路径。
- `list()` 的 `hasDocument` 按数据目录可写性计算。

**验收**

- 桌面端点击「打开位置」能打开真实目录。
- 无桌面环境显示路径文本，不出现假成功。

### P0-3 增加 `agentPreset.update` ✅

**现状（修复前）**：只有 `list / read / copy / remove / publish / archive / rollback / export / import`（`server/src/methods.ts`），没有 `update`。用户只能在磁盘上改文件。

**改法（已完成）**

- `agentPreset.update(id, { name?, description?, content? }, by)`；空 name / 空 content 返回 `bad-request`。
- 系统预设只读（`agent-preset-read-only`）；用户预设每次编辑追加版本快照，保留 20 条。
- 编辑后状态回到 `draft`，需重新 publish；写审计日志。
- 返回 `{ agentPreset, status: 'draft', version }`，UI 可用 `read` 显示 diff。

**验收**

- 编辑后 `list` / `read` 立即反映。
- 版本历史 +1，`rollback` 能恢复上一版。
- 非法内容返回可读错误，不落盘。

### P0-4 预设锁定（`agent-preset-locked`）✅

**现状（修复前）**：`agentPreset.select` 只校验预设存在并写会话（`server/src/methods.ts:1367`），已有消息的会话也能被换预设。

**改法**

- 会话有消息 / 工具调用 / 子智能体记录时，`select` 返回 `RpcFailure('agent-preset-locked', ...)`。
- 空白会话允许切换，并触发 `recompose`（重新挂载工具与提示词层）。
- UI 在标题旁显示只读标签，不提供「切换」控件；新建会话 chip 才允许选。

**验收**

- 非空会话切换报 `agent-preset-locked`，且会话状态不变。
- 空白会话切换后，工具列表与系统提示词立即变化。
- 官方 `dsh-client-ui-agent-preset` 的 chip 行为与之一致。

### P0-5 接线 9 个未进名册的官方 UI bundle ✅

**现状（修复前）**：`package.json` 声明 42 个 dsh client 包，`src/features/chat/roster.ts` 缺 9 个官方 UI bundle：

| 包 | 影响 |
|---|---|
| `@deepseek-ai/dsh-client-ui-permission-presets` | 权限预设 UI 缺失 |
| `@deepseek-ai/dsh-client-ui-goal` | 目标域需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-trajectory` | 轨迹视图需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-workflow-run` | 工作流运行视图需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-settings-plugins` | 插件设置页需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-settings-plugin-inventory` | 插件清单页需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-brand-official` | 品牌资源需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-directory-picker-browse` | 目录选择器需插件 require 才出现 |
| `@deepseek-ai/dsh-client-ui-directory-picker-native` | 原生目录选择器需插件 require 才出现 |

另 4 个**不是缺失**，各有既定路径：

| 包 | 实际路径 |
|---|---|
| `@deepseek-ai/dsh-client-hmr` | `src/client/bootstrap.tsx` 的 `CLIENT_PLUGINS`，dev-only |
| `@deepseek-ai/dsh-client-ui-slots` | `static-modules.ts` 的 `STATIC_PLATFORM_MODULES` 静态种子 |
| `@deepseek-ai/dsh-client-ui-primitives` | 同上 |
| `@deepseek-ai/dsh-client-web` | 框架内核（`AppWebEntry` + plugin loader）；Wexora 走 loader-free 自有 boot，不作为 entry |

**改法（已完成）**

- 9 个 UI bundle 全部补进 `UI_CLIENT_PLUGINS`，`inject` 用服务名（不是包名），顺序按包依赖拓扑。
- `ui-permission-presets`、`ui-goal`、`ui-trajectory`、`ui-workflow-run` 优先，直接决定「看起来像不像完整版」。
- `brand-official` 直接注册，品牌由官方 occupant 提供；`brand.tsx` 仅保留为 seam。
- `hmr` 只在 dev 构建注入，生产剔除；`slots` / `primitives` 继续走静态平台种子。

**验收**

- 9 个包全部有 `id / inject / load`，名册总数 57（40 官方 + 17 自有）。
- 设置页出现插件、权限预设等分区。
- Agent 页能直接看到 goal / trajectory / workflow-run 视图，而不是等插件触发。
- 启动无 `duplicate factory registration`。

### P0-6 插件依赖安装去掉外部 `npm` ✅

**现状（修复前）**：`server/src/services/pluginMarket.ts:1417` 执行 `npm install --omit=dev --ignore-scripts --no-audit --no-fund --legacy-peer-deps`。

**问题**

- 打包后的桌面应用不一定带 `npm`。
- 没有 lockfile，同一插件两次安装可能得到不同依赖树。
- 安装时间不可控，失败信息对普通用户不可读。

**改法（已完成）**

- 内置 registry resolver：读 packument → `semver` 选版本 → 下载 tarball → 校验 `dist.integrity`（sha512/sha1）→ 解压到插件 `node_modules`。
- 递归安装依赖，不做 hoisting，天然支持同插件内版本冲突；`peerDependencies` 忽略，`optionalDependencies` 失败只告警。
- 缓存落在 `<dataDir>/plugin-cache/npm/<id>/<version>.tgz`，写 `wexora-lock.json`（resolved / integrity / 依赖图）。
- 非 registry 规格（`file:` / `link:` / `workspace:` / `git` / `http` / `npm:`）跳过并告警，不再静默失败。

**验收**

- [x] 在没有 `npm` 的环境能安装带依赖插件（网络用例已安装 `is-number@7.0.0`）。
- [ ] 同一 lockfile 两次安装得到相同指纹（待专项用例）。
- [ ] 断网时命中缓存仍可安装（待专项用例）。

### P0-7 支持 zip / GitHub release asset ✅

**现状（修复前）**：`pluginMarket.ts:1527` 对 `.zip` 直接抛 `bad-archive`。

**改法（已完成）**

- 引入 `yauzl`，复用 `safeEntryPath` 的 zip-slip 防护；跳过符号/硬链接与加密条目。
- 限制条目数、单条大小、总解压大小，超限直接拒绝。
- `downloadArchive()` 支持 `tar.gz` / `zip`，URL 按 `.zip` 推断格式；本地 `.zip` 安装走 `extractZip()`。
- 统一「包根目录探测」逻辑（现有 `findPackageRoot`）。

**验收**

- [x] zip 解包（含嵌套文件）通过。
- [ ] tar.gz / 本地目录 / release asset URL 安装（待专项用例）。
- [ ] 恶意 zip（`../`、绝对路径、盘符）被拒绝（待专项用例）。

### P0-8 插件双入口静态扫描 ✅

**现状（修复前）**：`scanPluginSource(pkgDir, entryRel)` 只扫 `record.host ?? record.client` 一个入口（`pluginMarket.ts:447`）。

**问题**：client 入口里的危险 API（`fetch`、`localStorage`、`postMessage`、`eval`）不会被扫到。

**改法（已完成）**

- `scanPluginEntries(pkgDir, host, client)` 分别扫 host 与 client 入口，合并 capabilities。
- 安装校验与 `audit()` 共用同一扫描器；任一红线命中即拒绝安装，并标出「哪个入口、哪一行」。
- 扫描结果写入安装记录，`audit` 可复查。

**验收**

- [ ] 构造一个 client 侧含 `eval` 的插件，安装被拒并给出位置（待专项用例）。
- [ ] host 侧干净、client 侧危险的插件不会「因为 host 干净」而放行（待专项用例）。

---

## 4. P1：核心闭环（2–4 周）

> 这一阶段做「结构性补齐」：预设 schema、Agent Studio、官方目录兼容、插件 manifest v2、兼容测试、市场服务端、客户端沙箱。

### P1 完成状态（2026-12-24）

| 编号 | 状态 | 关键实现 | 验证 |
|---|---|---|---|
| P1-1 | ✅ 完成 | `server/src/services/agentPresetSchema.ts`（v2 schema / normalize / effective 默认权限 / 元数据读写）、`agent-presets.ts`（v2 文档、版本历史、迁移） | `verify-agent-p1.mjs` 88 项全通过 |
| P1-2 | ✅ 完成 | `src/features/agent/tabs/PresetsTab.tsx`（列表 / 编辑 / 版本 / 导入导出 / 试运行 / 用于当前会话）、`presetSelect` / `presetDryRun` host 方法 | 前端 `tsc --noEmit` 通过；`verify-agent-p1.mjs` 覆盖 RPC |
| P1-3 | ✅ 完成 | 目录式存储 `<dataDir>/agent-presets/<id>/`、内置 / 用户 / 工作区 roots、`agent.cordis.yml` + `preset.yml`、`mount` / `composeFrom` / `recompose` / `broken` | `verify-agent-p1.mjs`（roots / mount / broken / 锁定） |
| P1-4 | ✅ 完成 | `pluginContributes.ts` 消费 tools / webServer / settings / ui；`pluginMarket.contributes` / `uiContributions` RPC；`ContributedUiSection`；client-only 插件也消费贡献；禁用 / 卸载撤销 | `verify-agent-p1-plugins.mjs` 68/68 |
| P1-5 | ✅ 完成 | 安装 → 依赖 → host load → 贡献 → 禁用 → 卸载 → 更新的自动 harness，含 settings 延迟绑定与 warning 清零 | 同上 68/68 |
| P1-6 | ✅ 完成 | `pluginCatalog.ts`：签名 / 信任根、依赖图与环检测、兼容性矩阵、评分 / 评论 / 举报 / 收藏、离线镜像、embedding 搜索；`pluginCatalog.*` RPC | `verify-agent-p1-catalog.mjs` 59/59 |
| P1-7 | ✅ 完成 | `src/features/plugins/market/sandbox.ts`：风险分级、授权记录（按 rev）、`eval` / `Function` / XHR / Worker / storage / indexedDB / beacon 代理、网络白名单、SHA-1 完整性；`PluginConsentSection` | `sandbox.test.ts` 11 项；vitest 103/103 |
| P1-8 | ✅ 完成 | 技能市场：ModelScope / Hugging Face / 内置回退（`marketCatalog.ts`）；MCP：authorization code + PKCE、device flow、token 落盘 / 刷新 / 撤销（`mcp.ts`） | `verify-agent-p1-mcp.mjs` 33 项全通过；市场面板已接线 |

### P1-1 preset schema v2

**现状**：`AgentPresetEntry` 只有 `id / trust / isDefault / name / description / content`（`server/src/services/agent-presets.ts:16`），`content` 是一段 markdown。

**目标 schema**（YAML，兼容旧 JSON）：

```yaml
schema: wexora.agent-preset/v2
id: code
name: Code
description: 代码工程预设
version: 3
trust: system            # system | user

model:
  default: deepseek-chat
  fallback: [deepseek-reasoner]
  temperature: 0.2
  thinkingBudget: 4096
  contextBudget: 128000

tools:
  allow: [fs.read, fs.write, shell, search]
  deny: [shell.rm]
  requireApproval: [shell, fs.write]

permissions:
  sandbox: workspace     # none | workspace | full
  writeScope: ["."]
  network: loopback

approval:
  policy: ask-on-write
  timeoutMs: 120000

skills:
  include: [code-review]
  exclude: []
  allowedTools: [fs.read]

mcp:
  servers: [github, playwright]

plugins:
  enable: ["@wexora/git"]
  disable: []

promptLayers:
  - role.md
  - output-rules.md

memory:
  scope: workspace
  recall: 8

subagents:
  templates: [explorer, worker]
  maxConcurrent: 2

workflow:
  id: code-review
  maxTurns: 40

limits:
  maxTurns: 60
  maxCostUsd: 2.0

eval:
  suite: code-basics

compatibility:
  minWexoraVersion: 0.9.0
```

**要点**

- `content` 变成 `promptLayers` 的默认第一层，旧预设自动迁移。
- `tools.allow/deny` 与 `permissions` 是**运行时硬边界**，不是提示词建议。
- `limits` 与 `eval` 让预设可度量、可回归。
- `trust: system` 的预设只读；`trust: user` 可编辑、可删除、可发布。

### P1-2 Agent Studio

**现状**：`src/features/agent/AgentSection.tsx:66` 有 15 个 tab（plans / tasks / goals / subagents / workflow / tools / permissions / approvals / memory / git / audit / backup / usage / compare / trace），没有「预设」。

**目标**

- 新增 `presets` tab，分三栏：预设列表 / 编辑器 / 试运行。
- 编辑器分 6 个分区：基础信息、模型与预算、工具与权限、技能与 MCP、插件、提示词层。
- 试运行：用当前草稿开一个临时会话，跑 3 条 eval 用例，显示工具调用轨迹与成本。
- 版本：diff、发布、回滚、导出、导入、复制。
- 预设市场：从 GitHub / npm / URL 导入，显示签名、兼容性、评分、eval 通过率。

### P1-3 官方 `agent.cordis.yml` 目录兼容

**现状**：Wexora 用扁平 `data/agent-presets.json`，官方用「目录 + `agent.cordis.yml` + 常驻组合」。

**目标**

- 预设存储改为目录：`<dataDir>/agent-presets/<id>/agent.cordis.yml` + 附件。
- 启动时扫描 roots：内置只读根、用户根、工作区根。
- 实现官方语义：`list / resolve / mount / composeFrom / composedPreset / recompose / roots / authorable / read / copy`。
- `broken` 检测：YAML 解析失败、插件缺失、服务未提供 → 标记 `broken` 并给出原因，不静默跳过。
- 兼容旧 JSON：启动时一次性迁移，迁移后保留 `legacy/` 备份。

### P1-4 插件 manifest v2

**现状**：`readPackageManifest` 解析 `wexoraPlatform`，但只校验是否为 `web`（`pluginMarket.ts:523`），没有版本门槛、没有贡献声明约束。

**目标 manifest**：

```json
{
  "name": "dsh-git",
  "version": "1.2.0",
  "wexora": {
    "schema": "wexora.plugin/v2",
    "minWexoraVersion": "0.9.0",
    "platform": ["web", "desktop", "server"],
    "entry": { "host": "./lib/host.js", "client": "./lib/client.js" },
    "dsh": {
      "client": { "inject": ["connection", "slots"] },
      "bundle": { "patch": "./patch.yml" }
    },
    "permissions": ["settings", "sessions"],
    "capabilities": {
      "fs": { "read": ["plugin", "workspace"], "write": ["data"] },
      "net": "loopback",
      "childProcess": false,
      "worker": false,
      "addons": false
    },
    "sandbox": { "profile": "workspace", "network": ["api.github.com"] },
    "contributes": {
      "ui": [{ "slot": "sidebar", "component": "./ui/Sidebar.js" }],
      "tools": [{ "name": "git_status", "schema": "./schemas/git_status.json" }],
      "settings": [{ "ns": "git", "schema": "./schemas/settings.json" }],
      "commands": [{ "id": "git.commit", "title": "Commit" }],
      "webServer": [{ "path": "/git", "handler": "./lib/web.js" }],
      "events": ["session/created"]
    },
    "dependencies": { "@wexora/core": "^1.0.0" },
    "compatibility": { "dsh": ">=0.1.1-rc.2" }
  }
}
```

**强制校验**

- `minWexoraVersion` 不满足 → 拒绝安装。
- `platform` 不含当前平台 → 拒绝。
- `contributes` 里的文件不存在 → 安装失败并列出缺失项。
- `dependencies` 解析失败 → 拒绝。

### P1-5 插件兼容测试 harness

**目标**：每个插件安装后自动跑一遍「安装 → 依赖 → host load → client load → 贡献 → 禁用 → 卸载 → 更新 → 回滚」。

**测试矩阵**

| 阶段 | 断言 |
|---|---|
| resolve | 依赖图完整，无冲突 |
| fetch | 校验和 / 签名通过 |
| scan | 无红线，或红线已确认 |
| install | 目录结构、lockfile 正确 |
| host load | 无未捕获异常，服务注册成功 |
| client load | `__ModuleLoader__` 注册成功，无重复 factory |
| contributes | UI / 工具 / settings / webServer 都可访问 |
| disable | 工具消失、UI 卸载、事件退订 |
| uninstall | 目录清理、设置残留清理 |
| update | 版本升级、配置迁移 |
| rollback | 回到上一版、指纹一致 |

**验收**：内置 20 个真实插件全部通过；失败项生成可复现报告。

### P1-6 插件市场服务端

**现状**：`catalog-snapshot.ts` 有 15,568 条目录（含 capabilities、redLines、stars、downloads、screenshots），但市场侧只有「拉取 + 安装」。

**目标**

- 签名 catalog：TUF 风格 root/targets/snapshot/timestamp，或至少 Ed25519 签名 + 信任根。
- 依赖图：插件 → 插件 / npm 包 / dsh 版本。
- 兼容性矩阵：Wexora 版本 × dsh 版本 × 平台。
- 评分 / 评论 / 举报 / 审核状态 / 下载量 / changelog。
- 离线镜像：企业内网可自建 catalog + 包缓存。
- 真正的 AI 搜索：对 name / description / README 做 embedding，支持「帮我找一个能做 X 的插件」。
- 收藏、分类、标签、排序（stars / downloads / 最近更新 / 相关度）。

### P1-7 客户端插件沙箱

**现状**：插件 client 代码通过 Blob classic script 执行，再注册到 `__ModuleLoader__`；可访问完整 `window`、`connection`、`localStorage`、`fetch`。

**已完成**

- 风险分级：扫描 `eval` / `Function` / `fetch` / XHR / WebSocket / storage / indexedDB / Worker / beacon / cookie，结合 `network` 白名单给出 `low | medium | high`。
- 显式授权：高风险或声明网络白名单的插件必须用户确认；授权按 `rev` 记录，版本变化后需重新授权（`PluginConsentSection`）。
- 能力代理：`evaluateSandboxedBundle` 用 `with + Proxy` 拦裸标识符，`guardedWindow` 拦 `window.eval` 等；`eval` / `Function` / XHR / Worker / `importScripts` / `caches` / indexedDB 拒绝，`fetch` / WebSocket 按白名单，storage 加 `wexora.plugin:<id>:` 前缀。
- 完整性：按 `pluginMarket.bundle().rev` 同算法做 SHA-1 校验，bundle 被篡改则拒绝装载。

**仍未完成（P2-3）**：当前是 JS 级能力代理，不是 OS 级硬隔离；iframe / Worker 隔离、CSP/SRI 强约束与按 method 的服务授权仍留给 P2-3。

### P1-8 Skills / MCP 市场升级

**Skills（已完成）**

- `marketCatalog.ts` 聚合 ModelScope / Hugging Face 的公开技能仓库，保留 `skillMarket.ts` 的 4 条内置技能作为离线回退；支持搜索、详情、安装到用户技能。
- `skills.ts` 的 `allowed-tools` 在安装时写入技能元数据。
- 仍未完成：GitHub 源、技能签名 / 评分 / 依赖图、按预设覆盖 `allowed-tools`、技能 eval（留待 P2）。

**MCP（已完成）**

- `mcp.ts` 在 `none / bearer / oauth2 client credentials` 之外新增 `authorizationCode`（loopback 回调 + PKCE）与 `device` 两种交互式授权。
- token 落盘 `mcp-oauth-tokens.json`，支持 `refresh_token` 自动续期、`authStatus` 查询与 `revokeAuth` 撤销；授权后自动 `refresh` 拉取 `tools/list`。
- 仍未完成：服务器健康检查与自动重启、按预设启用、工具级审批联动（留待 P2）。

### P1 验证记录（2026-12-24）

| 套件 | 结果 | 覆盖 |
|---|---|---|
| `npm run agent-p1:verify` | ✅ 全部通过 | 预设 v2 / 目录 / Studio RPC；插件贡献 68 项；MCP OAuth；catalog 59 项 |
| `npx vitest run` | ✅ 103/103（9 文件） | 含 `sandbox.test.ts` 11 项：风险分级、授权、能力代理、完整性 |
| `npm run check` | ✅ 通过 | 分层边界 / 483 个 RPC 协议兼容 / 依赖闭包 / server tsc |
| `npm run build:web` | ✅ 通过 | 前端类型与产物构建 |
| `npm run verify:all` | ✅ 通过 | 工具 / Git / 审计链 / 沙箱 / 协议 / 会话 / MCP / 规模 |

---

## 5. P2：平台化与超越（4–8 周）

### P2-1 预设 eval / 灰度 / 遥测

- 每个预设绑定一个 eval suite（工具调用正确率、成本、延迟、安全红线）。
- 发布前必须通过 eval；发布后灰度 5% 会话，指标异常自动回滚。
- 遥测：预设使用率、工具拒绝率、平均轮次、平均成本、失败原因分布。

### P2-2 插件健康分 / 自动更新 / 崩溃归因

- 健康分 = 安装成功率 × 首次加载成功率 × 崩溃率 × 用户评分 × 维护活跃度。
- 自动更新：默认关闭，用户可开启「稳定版自动更新」，失败自动回滚。
- 崩溃归因：记录插件 id、版本、阶段、堆栈、能力快照，聚合到市场详情页。

### P2-3 跨平台硬隔离

- host 插件：Windows Job Object + AppContainer，macOS sandbox-exec，Linux namespaces / seccomp。
- 网络：按域名白名单，默认拒绝。
- 文件系统：按 `capabilities.fs` 做真实 chroot / mount namespace，而不是 monkey-patch。

### P2-4 SBOM / 漏洞扫描 / 供应链告警

- 每次安装生成 SBOM（插件 + 依赖 + 版本 + integrity）。
- 接入 advisory 数据库，发现高危漏洞时标记插件并提示升级。
- 市场 catalog 增加「供应链状态」字段。

### P2 完成状态（2026-12-24）

| 项 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| P2-1 | eval suite（内置 default + 自定义）、阈值（通过率 / 成本 / 延迟 / 工具拒绝率）、安全用例一票否决、发布门禁、百分比灰度、遥测聚合、越线自动回滚 | `services/presetGovernance.ts`；RPC `agentPreset.evalSuites / evalSuiteSave / evalRun / evalRuns / publishGate / canarySet / canaryStatus / telemetry` | `verify-agent-p2-governance.mjs` 27/27 |
| P2-2 | 健康分 = 安装成功率 × 首次加载成功率 × (1-崩溃率) × 评分 × 活跃度；安装 / 加载 / 更新 / 运行时崩溃归因；自动更新失败自动回滚；健康分进入 catalog 详情 | `services/pluginHealth.ts`；`PluginSandboxHost.onCrash`；RPC `pluginHealth.summary / crashes / autoUpdateSet` | `verify-agent-p2-plugin-health.mjs` 20/20 |
| P2-3 | `capabilities.net.hosts` 白名单（精确 + 一级通配符，优先于 net 模式）；preload 对 fetch / http / https / net / tls / dns 统一拦截；修复 Node 26 `Socket.connect` 嵌套参数导致合法连接被误拒 | `sandbox/capabilities.ts`、`sandbox/preload.ts` | `verify-agent-p2-sandbox.mjs` 11/11 |
| P2-4 | 安装 / 更新 / 回滚生成 SPDX-lite SBOM；advisory 表（文件导入 / 企业镜像注入）按 semver 扫描；critical / high / low / clean 状态；catalog 详情展示 | `services/sbom.ts`；RPC `pluginMarket.sbom / advisories / supplyChain` | `verify-agent-p2-sbom.mjs` 20/20 |

**P3 之后的缺口（不要当成已完成）**：

1. ~~**P2-1 eval runner 未注入工具面**~~：已由 P3-3 解决，`createPresetEvalRunner()` 走真实工具循环（≤6 步、allow / deny / requireApproval 生效、工具结果回灌）。
2. ~~**P2-3 不是 OS 级硬隔离**~~：Linux bwrap 与 macOS sandbox-exec 已由 P3-4 落地；**Windows AppContainer 仍未实现**，当前只有 Job Object（`hardened: false`）。
3. ~~**P2-4 默认 advisory 为空**~~：仍不内置漏洞库（避免把查询失败伪装成无漏洞），但 P3-5 提供 `scripts/import-advisories.mjs` 注入与 `release:gate` 校验。
4. **P2-2 自动更新只在明确标注为自动更新的路径生效**：`pluginMarket.update` 会；直接调用内部 `update()` 不会自动回滚。
5. ~~**前端 UI 未接线**~~：已由 P3-1 / P3-2 接线（治理面板 + 市场详情页健康分 / 崩溃 / 供应链面板）。

---

## 6. P3：可运营闭环（4–8 周）

> P3 把 P2 的「有数据」变成「能运营」：预设治理有面板、插件市场有健康分与供应链、eval 跑真实工具循环、OS 隔离按平台落地、发布前有一道可执行的硬门禁。

### P3-1 预设治理面板（PresetsTab）

- 预设详情页新增「治理」区块：eval suite 编辑 / 保存、立即运行、最近运行历史、发布门禁状态、灰度百分比、遥测聚合。
- 8 个 RPC 全部接线：`agentPreset.evalSuites / evalSuiteSave / evalRun / evalRuns / publishGate / canarySet / canaryStatus / telemetry`。
- 中英文案齐全；治理面板加载失败不阻断预设编辑。
- 首次点击「运行 eval」时，若 `preset-<id>` 自定义 suite 尚未保存，不传 `suiteId`，由服务端按 `preset.config.eval.suite` / `default` 解析，避免 `preset-eval-suite-not-found`。
- 切换预设时重置 suite 草稿：无自定义 suite 时生成新的空用例草稿，避免把上一个预设的用例误存到新预设。

### P3-2 插件市场详情页：健康分 / 崩溃 / 供应链

- 详情页展示健康分（安装成功率 × 首次加载成功率 × (1-崩溃率) × 评分 × 活跃度）、崩溃记录（版本 / 阶段 / 堆栈 / 能力快照）、SBOM 包数与 advisory 状态。
- 健康分 / SBOM 按安装记录 `id` 聚合，而不是按市场条目 `name`，避免同名插件串数据。
- 数据来自 `pluginHealth.summary / crashes` 与 `pluginMarket.sbom / advisories / supplyChain`。
- `PluginsHost` facade 补齐 `healthSummary / healthCrashes / healthAutoUpdateSet / sbom / advisories / supplyChain` 委托；此前类型缺失会让 `MarketSection` 的调用被 `.catch(() => null)` 静默吞掉，面板永远不显示。
- 类型检查已通过；浏览器端目检仍待做。

### P3-3 eval runner 接入真实工具循环

- `createPresetEvalRunner()`：system prompt + 用户输入 → 最多 6 步工具循环；工具结果以 `role: 'tool'` 回灌；支持 `usage` 采集 token / 成本。
- 预设 `tools.allow / deny / requireApproval` 全部生效：`deny` 与 allow 外工具直接拒绝，`requireApproval` 在无人值守 eval 中视为拒绝并计入 `deniedTools`，工具拒绝率不再恒为 0。
- 工具执行走 `ToolRegistry`；工具参数损坏 / 执行异常只记录，不中断整次 eval。
- 没有可用模型时明确抛错，不会把「没跑」当成「通过」。

### P3-4 OS 级硬隔离（按平台）

- Linux：bubblewrap（`--unshare-pid / --unshare-ipc / --unshare-uts`、`/proc` `/dev` `/tmp`、只读挂载系统目录与插件目录、可写数据目录、`net: none` 时 `--unshare-net`）。
- macOS：sandbox-exec + Seatbelt profile（`(deny default)`、按 `capabilities.fs` 放行只读 / 可写子路径、`net: none` 时 `(deny network*)`）。
- Windows：保留 Job Object（进程树随父退出）；文件 / 网络仍由 preload 能力护栏执行；AppContainer 需要打包签名，**尚未实现**，计划里显式标注 `hardened: false`。
- 找不到平台二进制时返回 `kind: 'none'`，调用方必须显式回退并告警。
- 只读路径现在包含 `hostEntry` 所在目录、`server/dist`、`server/node_modules`，子进程不再因读不到宿主入口 / 服务端模块而加载失败。
- macOS Seatbelt 增加 `/usr` `/bin` `/sbin` `/System` `/Library` `/private/etc` `/private/var/folders` 只读根；`/dev/null` `/dev/urandom` `/dev/random` 可读写；`childProcess: false` 时 `(deny process-exec*)`，`true` 时放行。
- 沙箱子进程的 `HOME` / `USERPROFILE` / `TMPDIR` / `TEMP` / `TMP` 统一指向沙箱目录，避免 `os.homedir()` / `os.tmpdir()` 越界。

### P3-5 发布门禁与 advisory 注入

- `scripts/release-gate.mjs`：读取 `preset-governance.json` / `plugin-health.json` / `sbom/*.json` / `advisories.json`，在发布前阻断：
  - 最近一次 live eval 未通过；
  - 插件健康分 < 0.5 或 grade = poor；
  - SBOM 命中 critical / high advisory。
- `--strict` 下任何警告（缺证据 / 低危 advisory / 崩溃记录）也失败；非 strict 只告警，便于本地首次接入。
- `scripts/import-advisories.mjs`：把企业镜像 / CI 生成的 advisory 表注入 `<dataDir>/advisories.json`，写入前用 `parseAdvisories` 校验，`--strict` 下非法条目直接失败。
- `package.json` 新增 `agent-p3:verify` 与 `release:gate`；CI 在 `build:server` 后依次跑 P0–P3 验证。

### P3 接线与隔离加固（2026-12-24）

本轮 P3 加固修复了 3 个真实运行时问题：首次 eval 因未保存 suite 直接 404、市场健康分 / SBOM 面板因 `PluginsHost` 缺方法而运行时未接线、OS 沙箱因读不到 `host.js` / `server/dist` / `server/node_modules` 而无法加载。`agent-p3:verify` 从 95 项扩到 104 项。

### P3 完成状态（2026-12-24）

| 项 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| P3-1 | 治理面板 + 8 个 RPC 接线 + 中英文案；首次 eval suite 回退；切换预设重置草稿 | `src/features/agent/tabs/PresetsTab.tsx`、`src/features/agent/host.ts`、`server/src/services/presetGovernance.ts` | `verify-agent-p3-governance-ui.mjs` 44/44 |
| P3-2 | 市场详情页健康分 / 崩溃 / SBOM / advisory 面板；按安装 id 聚合；`PluginsHost` facade 真实接线 | `src/features/plugins/MarketSection.tsx`、`src/features/plugins/injected.ts`、`src/features/plugins/market/host.ts`、`server/src/services/pluginHealth.ts` | `verify-agent-p2-plugin-health.mjs` 20/20 + 类型检查 |
| P3-3 | eval 真实工具循环（≤6 步 / allow / deny / requireApproval / token / 成本） | `server/src/services/presetEvalRunner.ts`、`server/src/index.ts` | `verify-agent-p3-eval-tools.mjs` 17/17 |
| P3-4 | Linux bwrap / macOS Seatbelt / Windows Job Object 计划与回退；宿主 / server 模块只读挂载；macOS 系统根与 process-exec；沙箱环境隔离 | `server/src/sandbox/osIsolation.ts`、`PluginSandboxHost.ts` | `verify-agent-p3-os-isolation.mjs` 33/33 |
| P3-5 | 发布门禁 + advisory 注入 + CI 步骤 | `scripts/release-gate.mjs`、`scripts/import-advisories.mjs`、`package.json`、`.github/workflows/ci.yml` | `verify-agent-p3-release-gate.mjs` 10/10 |
| **P3 合计** | 4 个回归脚本 | `npm run agent-p3:verify` | **104/104**（44 + 17 + 33 + 10） |

**如实说明的缺口**：

1. **Windows AppContainer 未实现**：当前 Windows 只有 Job Object（进程树 containment），文件 / 网络隔离仍靠 preload 能力护栏；`hardened` 明确为 `false`。
2. **bwrap / sandbox-exec 依赖系统二进制**：缺失时计划返回 `kind: 'none'`，需要安装 bubblewrap / 使用 macOS 系统自带 `sandbox-exec`；打包态需随包提供或引导安装。
3. **advisory 仍需注入**：服务不内置漏洞库，避免把「联网查询失败」伪装成「无漏洞」；`release:gate` 在非 strict 下对缺失 advisory 只告警。
4. **发布门禁是本地脚本**：尚未接入远程发布流水线；CI 目前只跑验证脚本，`release:gate` 需在有真实运营证据的 runner 上执行。
5. **P3-2 前端面板类型检查已通过，浏览器端目检仍未做**：健康分 / SBOM 的 RPC 已有 P2 回归覆盖，但真实浏览器里的布局、空态与错误态还需目检。

---

## 7. P4：多智能体编排与生产化（4–8 周）

P4 把「单智能体会派子任务」推进到「多智能体可编排、可观测、可运维、可生产运行」。
本轮在既有 P4 骨架上补齐了 6 处真实断点：定时重试状态机、子智能体控制面、模板 CRUD 与
引用校验、编排器重试回调、健康检查、预设组合运行时；并补了工作流 `subagent` 节点的执行验证。

### P4 完成状态（2026-12-24）

| 项 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| P4-1 | 工作流 `subagent` / `subworkflow` 节点；子流程继承父 `runId` | `server/src/workflow/engine.ts` | `verify-agent-p4.mjs`（subagent 节点执行）+ `verify-p4-fixes.mjs` |
| P4-2 | cron 5 段表达式 + 间隔触发 | `server/src/services/cron.ts`、`scheduler.ts` | `verify-p4.mjs`（21/21 基线） |
| P4-3 | 定时重试状态机：`nextAttempt` 驱动退避、最终失败回调、连续失败到阈值自动停用、成功清零、`tick(now)` 可注入时钟；P5-5 补齐 `lastFailureAt` / `lastError` / `recoveredAt` 落盘与重启恢复 | `server/src/services/scheduler.ts` | `verify-agent-p4.mjs` 9 项 + `verify-agent-p5.mjs` 4 项 |
| P4-4 | goals / plans / tasks / todos 落盘 | `server/src/services/plans.ts`、`jobs.ts` | 既有回归 |
| P4-5 | 子智能体控制面：`listDescendants` / `send` / `report` / `usageBySubagent` / `interrupt` 防跨父；RPC 与工具接线；RPC 与 task 工具复用同一实例 | `server/src/services/subagents.ts`、`methods/subagents.ts`、`index.ts` | `verify-agent-p4.mjs` |
| P4-6 | `.wexora/agents/*.md` 角色文件 | `server/src/services/agentFiles.ts` | 既有回归 |
| P4-7 | 能力交集（工具 / 写范围取交、沙箱取严）+ 模板 CRUD + 预设引用校验 | `server/src/services/subagentCaps.ts`、`subagentTemplates.ts` | `verify-agent-p4.mjs` + `server/tests/subagent-caps.test.ts` |
| P4-8 | 远程 agent（SSH / 远程 provider） | 既有 | 既有回归 |
| P4-9 | 模型对比 | 既有 | 既有回归 |
| P4-10 | bot 记忆钩子 | 既有 | `verify-memory*.mjs` |
| P4-11 | 可观测性：`trace` 带成本 / 耗时 / 状态；`usageBySubagent` 聚合 | `server/src/services/subagents.ts` | `verify-agent-p4.mjs` |
| P4-12 | 子智能体模板（内置 4 个 + 自定义） | `server/src/services/subagentTemplates.ts` | 同上 |
| P4-13 | 子智能体提升 / 任务中心 | `subagents.ts`、`taskCenter.ts` | 既有回归 |
| P4-14 | 编排器：`onStep` / `onFailure` / `retryPerRole` 单角色重试 | `server/src/services/orchestrator.ts`、`index.ts`（`orchestrate` 工具） | `verify-agent-p4.mjs` + `server/tests/orchestrator.test.ts` |
| P4-15 | 健康检查 `/api/health`：`live` / `ready` / `uptimeMs` / `version` / `dependencies`；P5-4 增加磁盘水位 / 插件健康 / 调度器 / 模型就绪深度探针 | `server/src/server.ts`、`index.ts` | `verify-agent-p4.mjs` + `verify-agent-p5.mjs` 2 项 |
| P4-16 | 预设组合运行时：模板 / 工作流 / MCP / 技能 / 并发解析 + 引用校验；`task_parallel` 受 `maxConcurrent` 收紧 | `server/src/services/presetRuntime.ts`、`methods.ts`、`index.ts` | 同上 |
| P4-17 | 多租户隔离 | P6：`WEXORA_TENANT_ID` → `<dataRoot>/tenants/<id>/`；`tenant.info` RPC；启动校验非法 id | ✅ 部分完成（进程级）；共享进程行级未完成 |
| P4-18 | 断点续跑 / checkpoint | P5-6 工作流 `checkpoint(runId)`；P6 会话 `checkpoint` / `checkpoints` / `rollback` + 回合开始自动检查点 + 跨重启持久化 | ✅ 已完成（工作流 + 会话） |

**P4 回归**：`npm run agent-p4:verify` = `verify-agent-p4.mjs`（32 项）+ `verify-p4-fixes.mjs`（5 项）。

**如实说明的缺口**：

1. **多租户隔离（P4-17）只做到进程级**：`WEXORA_TENANT_ID` 会把会话 / 预设 / 插件 / 审计 / SBOM / advisory 全部落到 `<dataRoot>/tenants/<id>/`，但同一进程同时服务多个租户的行级隔离与配额仍未实现。
2. ~~**断点续跑 / checkpoint（P4-18）部分实现**~~ **已由 P6 补齐**：会话级 checkpoint / 列表 / 回滚 / 跨重启持久化，长任务中断后可回滚到任意回合。
3. ~~**编排器是简化角色轮转**~~ **已由 P5-1 补齐**：角色之间共享 transcript + 共享记忆，支持 `[artifact:name]` 结构化产物、角色工具面与预算拦截。
4. ~~**子智能体控制面 RPC 已有，前端 UI 未接**~~ **已由 P5-3 补齐**：Agent 页有用量汇总、后代树、外发消息、回报父会话与 trace 成本 / 预算。
5. ~~**定时重试状态机已修，但 `consecutiveFailures` 不落盘**~~ **已修正**：`consecutiveFailures` 随 `persist()` 落盘；P5-5 进一步补齐失败态与重启恢复。
6. ~~**健康检查 `dependencies` 只报告计数**~~ **已由 P5-4 补齐**：磁盘水位 / 插件健康 / 调度器 / 模型就绪四项深度探针，任一失败标记 `degraded`。

---

## 8. P5：生产化与体验补全

P5 的目标不是再堆功能面，而是把 P4 已经能跑的多智能体能力补成「可计量、可恢复、可解释、可运维」的生产形态。
本轮落地 6 项；当时标注的 3 项未完成（P5-7 / P5-8 / P5-9）后由 P6 补齐，P4-18 会话级 checkpoint 也一并完成。同时顺带修复了成本估算把对象当数字累加导致成本恒为 0 的真实缺陷。

### P5 完成状态（2026-12-24）

| 项 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| P5-1 | 编排器共享记忆 / 结构化产物 / 角色工具面 / 预算：`parseOrchestrationOutput` 解析 `[memory]` 与 `[artifact:name] {json}`（支持围栏）；角色可声明 `tools`，runner 收到「父能力 ∩ 角色声明」；`budget.maxTokens` / `maxCostUsd` 超限返回 `failed` + `usage.exceeded` | `server/src/services/orchestrator.ts`、`server/src/index.ts` | `verify-agent-p5.mjs` 6 项 |
| P5-2 | 子智能体预算护栏：`runAndWait` / `runOnce` 支持 `maxTokens` / `maxCostUsd` / `inheritBudget`；默认继承父会话预算；token 与成本双配额判定；`trace` / `usageBySubagent` 回传预算 | `server/src/services/subagents.ts` | `verify-agent-p5.mjs` 6 项 |
| P5-3 | 子智能体控制面 UI：用量汇总卡、按 depth 缩进的子智能体树、选中外发消息、向父会话回报、trace 成本 / 预算 / 耗时；中英文文案齐全 | `src/features/agent/tabs/SubagentsTab.tsx`、`host.ts`、`locales.ts` | `verify-agent-p5.mjs` 3 项（源码静态检查） |
| P5-4 | 健康检查深度探针：磁盘水位（`statfsSync`，可用 < 5% 标记异常）、插件健康（存在 `poor` 标记异常）、调度器摘要、模型就绪（apiKey 是否配置，不发网络请求）；任一探针 `ok === false` 时 `/api/health` 返回 `degraded: true` | `server/src/server.ts`、`server/src/index.ts` | `verify-agent-p5.mjs` 2 项 |
| P5-5 | 定时重试状态持久化：`lastFailureAt` / `lastError` / `recoveredAt` 落盘；`load()` 归一化 `nextAttempt` / `nextRunAt`；成功清理失败态；新增 `status()` 摘要；`consecutiveFailures` 跨重启保留 | `server/src/services/scheduler.ts` | `verify-agent-p5.mjs` 4 项 |
| P5-6 | 工作流 checkpoint：`checkpoint(runId)` 返回已完成 / 待执行 / 失败摘要；`run()` / `resume()` 的 `finally` 落盘 `checkpoint.savedAt`（失败 / 取消也落盘）；运行中禁止重复 `resume` | `server/src/services/workflows.ts`、`server/src/methods.ts`、`WorkflowTab.tsx` | `verify-agent-p5.mjs` 4 项 |
| P5-7 | 多租户隔离 | P6：进程级租户命名空间 + `tenant.info` + 启动校验 | ✅ 部分完成（进程级） |
| P5-8 | 打包态沙箱分发 | P6：`collect-sandbox-binaries.mjs` + manifest + 运行时校验 + before/after-pack 接线 | ✅ 已完成 |
| P5-9 | advisory 企业镜像自动同步 | P6：`advisorySync.ts` + `advisory.sync/status` + 定时器 | ✅ 已完成 |

**P5 回归**：`npm run agent-p5:verify` = `verify-agent-p5.mjs`（25 项）。已接入 `verify:all` 与 CI「Agent P0-P6 验证」步骤。

### P5 关键设计

1. **共享记忆是「追加去重」而不是「覆盖」**：每个角色输出里的 `[memory]` 会进入全局记忆数组，下一轮所有角色都能看到；transcript 里额外插入「共享记忆」段，避免模型看不到上下文。
2. **结构化产物按名字覆盖**：`[artifact:outline] {json}` 解析后写入 `artifacts.outline`，同时通过 `onArtifact` 回调给 UI / 上层流程消费；解析失败不中断编排，只丢弃该产物。
3. **角色工具面是交集，不是并集**：`orchestrate` 工具把父会话能力与角色声明的 `tools` 取交，角色不能借编排器越权；未声明 `tools` 的角色继承父能力。
4. **预算在「角色调用前」检查**：一轮内某个角色把预算用尽后，下一个角色开始前立即返回 `failed`，不会继续消耗；`usage` 会回传实际 token / 成本与上限。
5. **子智能体预算默认继承父会话**：`setSubagentCaps` 之后读取父会话 `sessions.budget(parentSessionId)` 并写回子会话；显式传 `maxTokens` / `maxCostUsd` 覆盖继承；`inheritBudget: false` 可关闭。
6. **健康探针是「本地、快速、无网络」**：磁盘水位用 `statfsSync`，插件健康读内存摘要，调度器读 `status()`，模型就绪只检查 apiKey 是否配置；探针异常被捕获，不拖垮 `/api/health`。
7. **checkpoint 是「摘要」不是「全量快照」**：只保存 `savedAt` 与节点状态，用于 UI 展示与「从 checkpoint 继续」；全量会话快照仍属未完成项。

### P5 顺带修复

- **成本恒为 0**：`server/src/services/sessions.ts` 之前把 `estimateCost()` 返回的 `CostEstimate` 对象直接 `turnCost += cost`，`typeof cost === 'number'` 恒为 false，导致 `record.totalCost` 永远不累加。现改为取 `costEstimate.total`，`chunk.usage.cost` 仍回传完整估算对象（兼容 `presetEvalRunner` 读取数字）。
- **`consecutiveFailures` 文档错误**：P4 文档曾写「不落盘」，实际 `scheduler.persist()` 会写入；P5-5 进一步补齐 `lastFailureAt` / `lastError` / `recoveredAt` 与重启归一化。

### 如实说明的缺口

1. ~~**多租户隔离（P5-7）未实现**~~ **已由 P6 补齐（进程级）**：`WEXORA_TENANT_ID` 选择 `<dataRoot>/tenants/<id>/`；共享进程行级隔离与配额仍未实现。
2. ~~**打包态沙箱分发（P5-8）未实现**~~ **已由 P6 补齐**：bwrap / sandbox-exec 随包分发并做 SHA256 校验。
3. ~~**advisory 企业镜像自动同步（P5-9）未实现**~~ **已由 P6 补齐**：ETag 增量拉取 + 去重合并 + 原子写。
4. ~~**会话级 checkpoint 未实现**~~ **已由 P6 补齐**：会话级 checkpoint / 列表 / 回滚 / 跨重启持久化。
5. **Windows AppContainer 硬隔离仍未实现**：需要 `CreateAppContainerToken` + 包清单 / 签名，受打包签名环境阻塞；当前 Windows 仍显式返回 Job Object（`hardened: false`）。
6. **成本估算依赖价格表**：未收录模型返回 0，不会猜价格；新增模型需要同步 `server/src/llm/pricing.ts`。

---

## 9. P6：缺口补齐（2026-12-24）

P6 只处理 P4 / P5 阶段已明确记录、但当时受实现成本或打包环境阻塞的 4 个缺口，不新增功能面，也不改变既有 RPC 语义。

### P6 完成状态

| 项 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| P4-18 | 会话级 checkpoint：`checkpoint` 保存最近 10 个快照（消息截断点 / LLM 上下文 / 摘要 / turn / seq）；`checkpoints` 只读摘要；`rollback` 截断消息并恢复上下文、写 `session/rollback` 审计；回合开始自动检查点 + 跨重启持久化；命令面板提供「保存检查点 / 回滚到最近检查点」 | `server/src/services/sessions.ts`、`server/src/methods.ts`、`src/features/chat/command-palette.tsx` | `verify-agent-p6.mjs` 6 项 |
| P5-8 | 打包态沙箱分发：`collect-sandbox-binaries.mjs` 收集 `bwrap` / `sandbox-exec` 到 `dist/sandbox/<platform>-<arch>/` 并生成 SHA256 manifest；`osIsolation.ts` 优先使用随包二进制，SHA256 不匹配返回 `kind: 'none'` + `integrity: 'mismatch'`（拒绝执行，不静默回落）；`before-pack` 可选收集、`after-pack` 校验并 chmod 755 | `scripts/collect-sandbox-binaries.mjs`、`server/src/sandbox/osIsolation.ts`、`scripts/before-pack.cjs`、`scripts/after-pack.cjs`、`package.json` | 5 项 |
| P5-9 | advisory 企业镜像自动同步：支持 HTTP(S) / 本地文件；ETag `If-None-Match` / 304、超时、结构校验；按真实 id 或 `package@affectedRange` 去重合并；原子写 `advisories.json` + `advisories.meta.json`；失败绝不覆盖上一份；`AdvisorySyncService` 默认 6h 定时（配置 `WEXORA_ADVISORY_MIRROR` 后才启动），同步成功回调热更新 `SbomService` 内存副本；新增 `advisory.sync` / `advisory.status` RPC | `server/src/services/advisorySync.ts`、`server/src/methods.ts`、`server/src/index.ts` | 7 项 |
| P5-7 / P4-17 | 进程级租户隔离：`WEXORA_TENANT_ID` 选择 `<dataRoot>/tenants/<id>/`，会话 / 预设 / 插件状态 / 审计 / SBOM / advisory / 检查点全部落在租户目录；启动时校验 id（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，拒绝 `.` / `..` / 路径分隔符）；新增 `tenant.info` RPC 与启动日志 | `server/src/store/paths.ts`、`server/src/services/tenant.ts`、`server/src/methods.ts` | 4 项 |
| RPC / UI / 打包接线 | `session.checkpoint` / `session.checkpoints` / `session.rollback` / `advisory.sync` / `advisory.status` / `tenant.info` 已注册；命令面板入口已接；`build.extraResources` 分发 `dist/sandbox` | 同上 | 3 项 |

**P6 回归**：`npm run agent-p6:verify` = `verify-agent-p6.mjs`（25 项）。已接入 `verify:all` 与 CI「Agent P0-P6 验证」步骤。

### 设计取舍

1. **checkpoint 是「摘要 + 上下文快照」而不是全量会话导出**：单会话只保留最近 10 个，避免无限增长；`checkpoints` 只返回摘要（id / createdAt / turn / messagesLength / seq / hasHistorySummary），不把 `llmMessages` 泄漏给客户端。
2. **回滚是「截断 + 恢复上下文」而不是「恢复事件流」**：消息 / LLM 上下文 / turn 回到检查点，事件流保留 `session/rollback`，可审计、可追溯。
3. **沙箱二进制校验失败 = 拒绝执行**：`integrity: 'mismatch'` 时返回 `kind: 'none'`，宁可显式回退，也不能用被篡改的 bwrap 冒充隔离。
4. **advisory 同步失败不写盘**：网络失败 / HTTP 非 2xx / 结构非法都保留上一份 `advisories.json`，避免一次镜像故障清空漏洞库。
5. **租户隔离是进程级而不是行级**：每个租户一个后端进程 + 独立数据目录，靠部署形态隔离；共享进程内的行级隔离与配额仍未实现，文档不再声称「多租户已完成」。

### 仍未完成（如实说明）

1. **Windows AppContainer 硬隔离**：需要 `CreateAppContainerToken` + AppContainer 清单 / 包签名，受打包签名环境阻塞；当前 Windows 仍只有 Job Object（`hardened: false`）。
2. **共享进程行级租户隔离 / 配额**：`tenantInfo().limits` 只是预留字段，没有实际配额；同一进程同时服务多租户时，数据仍在同一进程内。
3. **成本估算依赖价格表**：未收录模型返回 0，不会猜价格；新增模型需同步 `server/src/llm/pricing.ts`。
4. **真实发布流水线接入**：`release:gate` 仍是本地脚本，`advisory.sync` 需要企业镜像地址与 CI 凭证，尚未接入真实发布流水线。

---

## 10. 详细设计

### 10.1 预设存储布局

```
<dataDir>/agent-presets/
  default/
    agent.cordis.yml
    role.md
    output-rules.md
  code/
    agent.cordis.yml
    ...
  legacy/
    agent-presets.json.bak
```

### 10.2 安装 / 加载 / 回滚时序

```
resolve → fetch → verify → scan → lock → installDeps
       → hostLoad → clientLoad → contributes → healthCheck → enable
                                                    │
                                                    └─ fail → rollback → report
```

### 10.3 市场 catalog 字段

```json
{
  "schema": "wexora.market/catalog/v2",
  "signed": { "alg": "ed25519", "keyid": "..." },
  "plugins": [{
    "id": "dsh-git",
    "versions": ["1.2.0", "1.1.0"],
    "latest": "1.2.0",
    "dependencies": { "@wexora/core": "^1.0.0" },
    "compatibility": { "wexora": ">=0.9.0", "dsh": ">=0.1.1-rc.2", "platform": ["web", "desktop"] },
    "capabilities": ["fs-read", "fs-write", "network"],
    "redLines": [],
    "rating": 4.7,
    "reviews": 128,
    "downloads": 1202,
    "health": 0.96,
    "changelog": "...",
    "screenshots": ["..."],
    "signature": "..."
  }]
}
```

### 10.4 Agent Studio 信息架构

```
Agent
├── 概览
├── 预设（新）
│   ├── 列表 / 搜索 / 标签 / 收藏
│   ├── 编辑器（基础 / 模型 / 工具 / 权限 / 技能 / MCP / 插件 / 提示词）
│   ├── 试运行（eval + 轨迹 + 成本）
│   └── 版本（diff / 发布 / 回滚 / 导出 / 导入）
├── 计划 / 任务 / 目标 / 子智能体 / 工作流
├── 工具 / 权限 / 审批
├── 记忆 / Git / 审计 / 备份 / 用量 / 对比 / 轨迹
```

---

## 11. 验收清单

### 11.1 预设

- [x] 创建 → 编辑 → 试运行 → 发布 → 回滚 → 导出 → 导入 全链路可用（`PresetsTab` + `presetDryRun`）。
- [x] 新会话使用默认预设；已有内容会话切换报 `agent-preset-locked`。
- [x] 官方 `agent-presets` settings 命名空间生效（新键优先，旧键兜底，静态 `isDefault` 兜底）。
- [x] `openDocument` 打开真实目录；无桌面时显示路径。
- [x] 官方 `agent.cordis.yml` 目录可被导入并解析（roots / mount / composeFrom）。
- [x] `broken` 预设被标记，不静默跳过（缺文件 / 坏 YAML / 非法插件行）。

### 11.2 插件

- [x] 安装 → 依赖 → host load → client load → UI / 工具 / settings → 禁用 / 卸载 / 更新 / 回滚 → 审计 全链路可用（贡献验收 68 项）。
- [x] 无 `npm` 环境可安装带依赖插件（内置 registry resolver + lockfile）。
- [x] zip 解包通过；tar.gz / 目录 / release asset 待专项用例。
- [x] 双入口扫描已接线；client 危险 API 专项用例待补。
- [x] 签名 catalog 可验证，自签名无法冒充官方（Ed25519 + 信任根）。
- [x] 插件贡献的 UI / 工具 / settings 都有自动化断言（含禁用 / 卸载撤销）。

### 11.3 装配

- [x] 9 个官方 UI bundle 全部进名册；`hmr` / `slots` / `primitives` / `web` 按既有路径工作。
- [ ] 启动无 `duplicate factory registration`（需运行时目检）。
- [x] 设置页出现插件、权限预设等分区（接线完成，待运行时目检）。
- [x] Agent 页可直接看到 goal / trajectory / workflow-run（接线完成，待运行时目检）。

### 11.4 P2 / P3 / P4 平台化、运营闭环与 P6

- [x] 预设可绑定 eval suite，发布前必须通过最近一次 live eval（无记录 / 失败均拒绝发布）。
- [x] 安全用例失败一票否决；工具拒绝率、平均成本、平均延迟超阈值同样拦截。
- [x] 新会话按百分比灰度到候选预设；错误率 / 平均成本 / 平均轮次越线自动回滚并关闭灰度。
- [x] 遥测按预设聚合会话数、错误率、工具拒绝率、平均轮次、平均成本、失败原因分布。
- [x] 插件健康分覆盖安装 / 首次加载 / 运行时崩溃 / 评分 / 活跃度，崩溃记录含版本、阶段、堆栈、能力快照。
- [x] 自动更新默认关闭；开启后更新失败自动回滚。
- [x] 网络白名单支持精确域名与 `*.example.com` 一级通配符，未命中默认拒绝。
- [x] 安装 / 更新 / 回滚生成 SBOM；advisory 命中时 catalog 详情显示 critical / high / low。
- [x] OS 级硬隔离：Linux bubblewrap（PID / IPC / UTS / net namespace）与 macOS sandbox-exec（Seatbelt）已落地；二进制缺失时显式回退 `none`。
- [ ] Windows AppContainer 硬隔离（当前仅 Job Object，`hardened: false`）。
- [x] eval runner 注入完整工具面，工具拒绝率可被真实评估（≤6 步、allow / deny / requireApproval、token / 成本）。
- [x] P2 面板接入 `PresetsTab` 与插件市场详情页（P3-1 / P3-2）。
- [x] 发布门禁 `release:gate` 阻断失败 eval / 低健康分 / critical advisory；`--strict` 下警告也失败。
- [x] advisory 注入脚本 `scripts/import-advisories.mjs`；CI 跑 P0–P6 验证。
- [x] 首次 eval 不依赖未保存 suite；切换预设重置 suite 草稿。
- [x] 市场健康分 / SBOM facade 真实接线，不再被 `.catch(() => null)` 静默吞掉。
- [x] OS 沙箱可读 `host.js` / `server/dist` / `server/node_modules`；macOS 系统根、`process-exec` 与沙箱 `HOME` / `TEMP` 隔离。
- [x] 定时任务失败按退避重试，重试耗尽回调失败，连续失败到阈值自动停用，成功后计数清零（`verify-agent-p4.mjs`）。
- [x] 子智能体可列出后代、发送消息、回报父会话、聚合用量；跨父操作被拒绝。
- [x] 子智能体声明能力不能超出父能力（工具 / 写范围取交，沙箱取严）。
- [x] 自定义子智能体模板可增删改查；内置模板只读；重名与缺失引用被拒绝。
- [x] 编排器支持 `onStep` / `onFailure` 回调与 `retryPerRole` 单角色重试。
- [x] `/api/health` 返回 `live` / `ready` / `uptimeMs` / `version` / `dependencies`，探针异常不拖垮。
- [x] 预设 `subagents.templates` / `workflow.id` / `mcp.servers` / `skills.include` / `maxConcurrent` 被真实消费与校验。
- [x] 进程级租户隔离（P4-17 / P5-7）：`WEXORA_TENANT_ID` → `<dataRoot>/tenants/<id>/` + `tenant.info` + 启动校验；共享进程行级隔离与配额仍未完成。
- [x] 工作流 checkpoint 摘要 / 失败落盘 / 运行中禁止重复 resume（P5-6）。
- [x] 会话级 checkpoint / 列表 / 回滚 / 跨重启持久化（P4-18 / P6）。

### 11.5 P5 生产化、体验补全与 P6 缺口补齐

- [x] 编排器支持共享记忆、`[artifact:name]` 结构化产物、角色工具面与 token / 成本预算拦截。
- [x] 子智能体默认继承父会话 token / 成本配额；超限按失败返回，`trace` / `usage` 回传预算。
- [x] Agent 页展示子智能体用量汇总、后代树、外发消息、回报父会话与 trace 成本 / 预算。
- [x] `/api/health` 增加磁盘水位 / 插件健康 / 调度器 / 模型就绪深度探针，任一失败返回 `degraded: true`。
- [x] 定时重试的 `lastFailureAt` / `lastError` / `recoveredAt` / `consecutiveFailures` 落盘并跨重启恢复。
- [x] 工作流 checkpoint 摘要、失败落盘、运行中禁止重复 resume。
- [x] 进程级多租户隔离（P5-7 / P6）：`WEXORA_TENANT_ID` + 租户数据目录 + 启动校验；行级隔离与配额未完成。
- [x] 打包态沙箱分发（P5-8 / P6）：`dist/sandbox/<platform>-<arch>/` + SHA256 manifest + 运行时校验；不匹配拒绝执行。
- [x] advisory 企业镜像自动同步（P5-9 / P6）：ETag / 304 + 去重合并 + 原子写 + 失败不覆盖 + `advisory.sync` / `advisory.status`。

### 11.6 P6 缺口补齐

- [x] 会话级 checkpoint：保存 / 列出 / 回滚、回合开始自动检查点、跨重启持久化（`verify-agent-p6.mjs` 6/6）。
- [x] 沙箱二进制随包分发：`bwrap` / `sandbox-exec` + SHA256 manifest + 运行时校验；哈希不匹配拒绝执行（5/5）。
- [x] advisory 企业镜像自动同步：ETag / 304、去重合并、原子写、失败不覆盖、`advisory.sync` / `advisory.status`（7/7）。
- [x] 进程级租户数据目录隔离：命名空间 + id 校验 + `tenant.info`（4/4）。
- [x] 打包接线：`extraResources` 分发 `dist/sandbox`，`before-pack` 收集 / `after-pack` 校验（3/3，含 RPC / UI / 打包静态检查）。
- [ ] Windows AppContainer 硬隔离（受打包签名阻塞）。
- [ ] 共享进程行级租户隔离与配额（`tenantInfo().limits` 仍为预留）。

---

## 12. 指标与看板

| 指标 | 定义 | 目标 |
|---|---|---|
| 安装成功率 | 安装成功 / 安装尝试 | ≥ 98% |
| 首次加载成功率 | 首次 host+client 加载成功 / 安装成功 | ≥ 99% |
| 预设 eval 通过率 | eval 通过 / eval 执行 | ≥ 95% |
| 插件崩溃率 | 崩溃会话 / 总会话 | ≤ 0.1% |
| 市场刷新延迟 | catalog 更新到可见的 P95 | ≤ 5 min |
| 安装 P95 耗时 | 从点击到可用的 P95 | ≤ 30 s |
| 回滚率 | 自动回滚 / 更新尝试 | ≤ 2% |
| 预设切换拒绝率 | `agent-preset-locked` / 切换尝试 | 监控，不超阈值 |
| 子智能体派发成功率 | 成功 / 派发 | ≥ 99% |
| 子智能体平均成本 | 子会话成本 / 子会话数 | 监控 |
| 定时任务重试成功率 | 重试后成功 / 重试触发 | ≥ 90% |
| 编排器单轮耗时 | 角色轮转 P95 | 监控 |
| 健康检查可用率 | `/api/health` 200 / 探测 | ≥ 99.9% |
| 编排预算超限率 | 预算拦截 / 编排执行 | 监控，突增即告警 |
| 子智能体成本超限拦截率 | 成本拦截 / 子智能体执行 | 监控 |
| 健康探针 degraded 率 | `degraded: true` / 探测 | ≤ 1% |
| 工作流 checkpoint 恢复成功率 | 从 checkpoint 继续成功 / 尝试 | ≥ 95% |
| 定时重试恢复率 | 重启后继续重试 / 应重试 | 100% |

---

## 13. 风险与取舍

| 风险 | 影响 | 取舍 |
|---|---|---|
| 预设 schema v2 破坏旧 JSON | 升级后预设失效 | 保留 `legacy/` 备份 + 一次性迁移 + 回滚脚本 |
| 内置 resolver 增加包体 | 安装包变大 | 只在安装时按需加载，或拆成可选模块 |
| 客户端 iframe 沙箱限制能力 | 部分插件不兼容 | 分级：低风险直跑，高风险沙箱，用户可显式放行 |
| 签名 catalog 运维成本 | 市场维护变重 | 先做「签名可选 + 信任根可配」，再逐步强制 |
| OS 级沙箱跨平台差异大 | 开发成本高 | 先做 Windows Job Object + 网络白名单，再补 macOS / Linux |
| 1.5 万条目录审核 | 人力不足 | 自动扫描 + 用户举报 + 健康分排序，先机器后人工 |
| 多智能体并发成本失控 | 子智能体扇出导致 token / 费用暴涨 | 预设 `maxConcurrent` + 深度上限 + 预算拦截 |
| 子智能体越权 | 子智能体能力超出父 | 能力交集 + 写范围取交 + 沙箱取严 |
| 定时任务夜里刷屏 | 失败重试 + 通知 | 退避 + 连续失败自动停用 |
| 编排器角色死循环 | 角色不输出 `[done]` | `maxRounds` 硬上限（1..10） |
| 成本估算依赖价格表 | 未收录模型成本为 0，预算拦截失效 | 新增模型同步 `pricing.ts`；未收录时告警而非静默 |
| 子智能体预算继承过快耗尽父预算 | 父会话被多个子任务吃掉配额 | 父预算 + 单次 `maxTokens` / `maxCostUsd` 双上限 |
| 磁盘水位探针在 Windows / 网络盘失败 | `/api/health` 误报 `degraded` | 探针异常捕获并标注 `error`，不阻塞主健康 |
| checkpoint 落盘频率 | 频繁写盘影响性能 | 只在 `finally` 与显式 `checkpoint()` 时落盘 |

---

## 14. 证据索引

| 结论 | 证据 |
|---|---|
| 默认预设命名空间不一致（已修复） | `server/src/index.ts` 注册 `agent-presets`；`server/src/methods.ts` `resolveAgentPresetDefault`；`src/features/onboarding/plugin.ts` 双写 |
| `openDocument` 假实现（已修复） | `server/src/services/agent-presets.ts` `docRoot` / `syncDocuments` / `openDocument` |
| 无 `agentPreset.update`（已修复） | `agent-presets.ts` `update()`；`methods.ts` `agentPreset.update`；`connection-api.ts` facade |
| 预设只有 markdown（已修复） | `server/src/services/agentPresetSchema.ts`（v2 schema）；`agent-presets.ts`（目录式文档 / 版本历史） |
| `list()` 的 `hasDocument` 恒 true（已修复） | `agent-presets.ts` `list()` 按 `documentsWritable()` 计算 `hasDocument` |
| 预设选择不锁定（已修复） | `server/src/methods.ts` `agentPreset.select` |
| 9 个官方 UI bundle 未接线（已修复） | `src/features/chat/roster.ts`；另 4 个见 P0-5 表 |
| 插件依赖外部 npm（已修复） | `server/src/services/pluginMarket.ts` `installDependencies`（内置 registry resolver） |
| 拒绝 zip（已修复） | `pluginMarket.ts` `extractZip` / `downloadArchive` |
| 单入口扫描（已修复） | `pluginMarket.ts` `scanPluginEntries` |
| 签名可选、无信任根（已修复） | `server/src/services/pluginCatalog.ts`（Ed25519 验签 / 信任根 / 离线镜像） |
| 服务级权限 | `server/src/services/pluginMarket.ts:420` |
| 客户端依赖硬编码 9 个 | `src/features/plugins/market/clientDependencies.ts` |
| `aiSearch` 仅布尔偏好（已修复） | `pluginCatalog.ts` embedding 索引与语义排序 |
| 技能市场硬编码 4 条（已修复） | `server/src/services/marketCatalog.ts`（ModelScope / Hugging Face / 内置回退） |
| MCP 无 device flow（已修复） | `server/src/services/mcp.ts`（authorization code + PKCE / device / refresh） |
| Agent 页 15 个 tab | `src/features/agent/AgentSection.tsx:66` |
| 目录快照 15,568 条 | `src/features/plugins/market/catalog-snapshot.ts` |
| P3-1 治理面板 | `src/features/agent/tabs/PresetsTab.tsx`；`src/features/agent/host.ts`；`verify-agent-p3-governance-ui.mjs` |
| P3-2 市场健康分面板 | `src/features/plugins/MarketSection.tsx`；`src/features/plugins/market/host.ts`；`server/src/services/pluginHealth.ts` |
| P3-3 eval 工具循环 | `server/src/services/presetEvalRunner.ts`；`verify-agent-p3-eval-tools.mjs` |
| P3-4 OS 隔离计划 | `server/src/sandbox/osIsolation.ts`；`verify-agent-p3-os-isolation.mjs` |
| P3-5 发布门禁 | `scripts/release-gate.mjs`；`scripts/import-advisories.mjs`；`verify-agent-p3-release-gate.mjs` |
| P3 接线修复 | `PresetsTab.tsx` 首次 eval 回退 / 草稿重置；`injected.ts` facade；`osIsolation.ts` 只读路径 / macOS 系统根 / process-exec；`PluginSandboxHost.ts` 沙箱环境变量 |
| P3 回归基线 | `npm run agent-p3:verify` 104/104（44 + 17 + 33 + 10） |
| P4-1 工作流 subagent 节点 | `server/src/workflow/engine.ts`；`verify-agent-p4.mjs` |
| P4-3 定时重试状态机 | `server/src/services/scheduler.ts`；`verify-agent-p4.mjs` 9 项 |
| P4-5 子智能体控制面 | `server/src/services/subagents.ts`；`server/src/methods/subagents.ts`；`server/src/index.ts` |
| P4-7 能力交集 + 模板 CRUD | `server/src/services/subagentCaps.ts`；`subagentTemplates.ts`；`server/tests/subagent-caps.test.ts` |
| P4-11 可观测性 | `subagents.ts` `trace` / `usageBySubagent` |
| P4-14 编排器重试 | `server/src/services/orchestrator.ts`；`server/tests/orchestrator.test.ts` |
| P4-15 健康检查 | `server/src/server.ts` `/api/health` |
| P4-16 预设组合运行时 | `server/src/services/presetRuntime.ts`；`server/src/methods.ts` `agentPreset.runtime` |
| P4 回归基线 | `npm run agent-p4:verify`（32 + 5） |
| P5-1 编排器记忆 / 产物 / 预算 | `server/src/services/orchestrator.ts`；`server/src/index.ts`；`verify-agent-p5.mjs` |
| P5-2 子智能体预算继承 | `server/src/services/subagents.ts`；`verify-agent-p5.mjs` |
| P5-3 子智能体控制面 UI | `src/features/agent/tabs/SubagentsTab.tsx`；`host.ts`；`locales.ts` |
| P5-4 健康深度探针 | `server/src/server.ts`；`server/src/index.ts`；`verify-agent-p5.mjs` |
| P5-5 定时重试持久化 | `server/src/services/scheduler.ts`；`verify-agent-p5.mjs` |
| P5-6 工作流 checkpoint | `server/src/services/workflows.ts`；`server/src/methods.ts`；`WorkflowTab.tsx` |
| 成本恒为 0 修复 | `server/src/services/sessions.ts`（`estimateCost(...).total`） |
| P5 回归基线 | `npm run agent-p5:verify`（25 项） |
| P4-18 会话 checkpoint | `server/src/services/sessions.ts`；`server/src/methods.ts`；`src/features/chat/command-palette.tsx` |
| P5-7 进程级租户隔离 | `server/src/store/paths.ts`；`server/src/services/tenant.ts`；`server/src/methods.ts` `tenant.info` |
| P5-8 沙箱分发 | `scripts/collect-sandbox-binaries.mjs`；`server/src/sandbox/osIsolation.ts`；`scripts/before-pack.cjs`；`scripts/after-pack.cjs`；`package.json` |
| P5-9 advisory 自动同步 | `server/src/services/advisorySync.ts`；`server/src/methods.ts` `advisory.sync` / `advisory.status`；`server/src/index.ts` |
| P6 回归基线 | `npm run agent-p6:verify`（25 项） |

---

## 15. 建议执行顺序

1. ✅ **已完成（P0）**：P0-1 ~ P0-8，把「静默失效」清零。
2. ✅ **已完成（P1）**：P1-1 ~ P1-8，预设组装、插件贡献、市场可信度与客户端授权闭环。
3. ✅ **已完成（P2 主体）**：P2-1 预设 eval / 灰度 / 遥测、P2-2 健康分与自动回滚、P2-3 网络白名单与能力护栏、P2-4 SBOM 与供应链告警；`npm run agent-p2:verify` 78 项全通过。
4. ✅ **已完成（P3）**：P3-1 治理面板、P3-2 市场健康分 / 供应链面板、P3-3 eval 真实工具循环、P3-4 Linux bwrap / macOS sandbox-exec、P3-5 发布门禁与 advisory 注入；`npm run agent-p3:verify` 104 项全通过。
5. ✅ **已完成（P4）**：P4-1 工作流子智能体、P4-3 定时重试、P4-5 子智能体控制面、P4-7 能力 / 模板、P4-11 可观测性、P4-14 编排器、P4-15 健康检查、P4-16 预设组合运行时；`npm run agent-p4:verify` 37 项全通过。
6. ✅ **已完成（P5）**：P5-1 编排器记忆 / 产物 / 预算、P5-2 子智能体双配额、P5-3 控制面 UI、P5-4 健康深度探针、P5-5 定时重试持久化、P5-6 工作流 checkpoint；`npm run agent-p5:verify` 25 项全通过。
7. ✅ **已完成（P6）**：会话级 checkpoint（P4-18）、沙箱二进制随包分发与 SHA256 校验（P5-8）、advisory 企业镜像自动同步（P5-9）、进程级租户数据目录隔离（P5-7 / P4-17）；`npm run agent-p6:verify` 25 项全通过。
8. ⏳ **剩余硬骨头**：Windows AppContainer 硬隔离（需要 `CreateAppContainerToken` + 包签名，受打包签名环境阻塞）；共享进程内的行级租户隔离与配额；`release:gate` 接入真实发布流程。
9. ⏳ **再下一步**：把 P0–P6 的自动化验收接进 CI 门禁（已加步骤），按插件健康分做灰度与发布阻断。

P0 / P1 完成后，Wexora 在「预设可组合性」「插件可验证性」「市场可信度」三个维度上已经明显超过 dsh 官方客户端；P2 让它可度量、可回滚、难被滥用；P3 把运营闭环补齐；P4 让多智能体可编排、可观测、可生产运行；P5 让编排有记忆、有产物、子智能体有预算护栏，健康检查能定位，重试与工作流可恢复；P6 补齐了会话级 checkpoint、沙箱二进制随包分发、advisory 企业镜像自动同步与进程级租户隔离。剩余硬骨头只剩 Windows AppContainer 硬隔离与共享进程内的行级租户隔离 / 配额。
