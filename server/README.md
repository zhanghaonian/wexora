# Wexora Server

Wexora 的本地后端，用 TypeScript 实现 RPC 服务，替代 `D:\alpha` 的
Python（FastAPI + SSE）后端。前端（`@deepseek-ai/dsh-client-*`）不改一行即可连接：
请求走 `POST /api/<method>`，事件走 `GET /api/events.mux` / `events.host`（SSE）。

## 为什么存在

官方 `llm-pi-ai` 只对 `openai-completions` / `openai-responses` 开放模型清单读取，
`anthropic-messages` 直接抛 `has no model listing this build can read`。这正是设置页
添加 LongCat（`https://api.longcat.chat/anthropic` + `anthropic-messages`）时不可用的原因。

本服务在 `server/src/llm/protocols.ts` 补上了 anthropic-messages 的发现与对话端点：
发现走 `{baseURL}/v1/models`（`x-api-key` + `anthropic-version`），对话走
`{baseURL}/v1/messages`；同时覆盖 openai-completions / openai-responses / ollama。

## 运行

```bash
# 编译（产物在 server/dist）
npx tsc -p server/tsconfig.json

# 启动（默认 127.0.0.1:8000，与 alpha 同端口，二选一）
node server/dist/index.js

# 或用脚本（探活 + 常驻）
node scripts/run-wexora-server.mjs
node scripts/run-wexora-server.mjs --smoke
```

环境变量：

| 变量 | 说明 |
| --- | --- |
| `WEXORA_SERVER_PORT` | 端口，默认 8000 |
| `WEXORA_SERVER_HOST` | 监听地址，默认 127.0.0.1 |
| `WEXORA_SERVER_DATA` | 数据目录，默认 `server/data`（存在时）或 `~/.wexora-server/data` |

冒烟测试：`node server/scripts/verify.mjs [baseUrl]`（33 项 RPC 全过）。

## 协议

请求：

```json
POST /api/llm.discoverModels
{ "type": "client-request", "rpcId": "…", "method": "llm.discoverModels", "payload": { } }
```

响应：

```json
{ "type": "server-response", "rpcId": "…", "result": { "ok": true, "value": { } } }
```

失败时 `result` 为 `{ "ok": false, "error": { "code", "message", "details?" } }`。
返回值形状与 dsh-host-apiproxy 的 `UNARY_VALUE_SCHEMAS` 对齐（前端会二次校验）。

## 已实现的方法

| 域 | 方法 |
| --- | --- |
| host | describe / pickDirectory / listDirectory / createDirectory / openPath |
| audit（扩展） | list / export |
| backup（扩展） | create / list / restore / remove |
| pluginMarket（扩展） | list / install / uninstall / setEnabled / bundle / verify / patchWarnings |
| settings | describe / openDocument / update / replace / mutate |
| credentials | describe / set / unset / rotateKey |
| llm | providers / models / discoverModels |
| workspace | list / create / rename / delete / insertBefore / insertSessionBefore / archiveSession |
| session | list / search / create / history / models / selectModel / rename / fork / prompt / attachment / updateQueue / cancel |
| subagent | list / history / prompt / interrupt |
| skill | list（RPC 协议）/ rescan / create / update / remove |
| agentPreset | list / select / read / copy / remove / openDocument |
| goal | create / edit / pause / resume / complete / clear |
| mcp（扩展） | list / get / create / update / remove / test / refresh（`allowedTools` 工具级 allowlist） |
| job（扩展） | list / get / output / stop |
| workflow（扩展） | list / get / validate / save / remove / run / runs / runGet |
| plan（扩展） | start / get / current / history / addItem / updateItem / removeItem / replaceItems / approve / reject / cancel |
| approval（扩展） | request / pending / cancel |
| task（扩展） | list / history / create / update / setStatus / remove / replace |
| memory（扩展） | list / get / remember / update / forget / search / prompt / sessionState / resetStats |

新域方法由 `src/methods/<domain>.ts` 提供，`methods.ts` 按「文件存在就装载」
自动注册（`DOMAIN_METHOD_MODULES`），未落盘时对应 RPC 退回 `unavailable`，后端照常启动。

`skill.list` 走框架的 `UNARY_VALUE_SCHEMAS`，其余 `skill.*` / `mcp.*` / `job.*` /
`workflow.*` / `plan.*` / `approval.*` / `task.*` / `memory.*` 是 Wexora 自己的扩展方法
（前端没有对应 unary，管理面由 Wexora页面 / 命令或脚本调用）。

## 智能体（agent）

| 域 | 实现 | 验证 |
| --- | --- | --- |
| 子智能体 | `services/subagents.ts`：父子关系目录（`data/subagents.json`）；子会话复用同一 executor / 技能注入 / 工具面；结束向父会话写一条 `subagent/result` 事件（走父会话自己的 seq）并广播 `host/session-added(origin=subagent)` | `verify-subagents.mjs` 13 项 |
| 工具面 | `tools/registry.ts`：内置 18 个工具（文件读写编辑 / glob / 文本搜索 / shell / 网页抓取与搜索 / 结构化 JSON 输出 + 技能 / 任务 / 工作流）；路径越界、超时杀进程树、输出上限、SSRF 拦截；错误以 `isError` 返回不抛飞 | `verify-tools.mjs` 80 项 |
| 工具权限 | `services/toolPermissions.ts`：白/拒绝名单 + 授权账本，`checkExecutionGate` 拦下未授权工具（`index.ts` 的 `tools.run` 前置闸门） | 同上 |
| 技能 | `services/skills.ts`：命中排序（priority→hit_count→last_used_at）、按文件指纹逐文件失效的扫描缓存、`allowedToolsFor` 收缩本轮工具面（`index.ts` 用 `filterTools` 接线） | `verify-memory.mjs` |
| 记忆 | `services/memory.ts`：事实（global/workspace/session 作用域）+ 会话态；检索打分（相关性 / 新鲜度 / 技能标签），`buildPrompt` 产出 `# 相关记忆` 片段经 `sessions.ts` 的 `memoryPrompt` 钩子注入系统提示 | `verify-memory.mjs` 17 项 |
| 计划 / 审批 / 目标 / 任务板 | `services/plans.ts` / `goals.ts` / `tasks.ts`：计划状态机 + 事项增删改、审批帧（`approval/requested` / `resolved`，回执走 `/api/respond`）、目标投影（`session/projection` key `goal`）、任务依赖 | `verify-agent-extras.mjs` 83 项 |

## 工具循环（agent）

`session.prompt` 是完整的工具循环：

1. 系统提示 = Agent 预设 + 命中技能（`triggers` 为空常驻，否则本轮输入命中才注入）；
2. 每轮把工具清单（内置 + MCP）交给 LLM；
3. LLM 返回 `tool_calls` → 执行 → 结果作为 tool 消息回灌 → 继续，直到不再请求工具
   （上限 8 步）；
4. `tool/call` / `tool/result` 事件写进会话流，前端直接渲染。

内置工具（`src/tools/registry.ts`）：`skill` / `job_start` / `job_list` /
`job_output` / `job_kill` / `workflow_list` / `workflow_run` / `workflow_status`，
外加 MCP 服务器暴露的工具（刷新后自动注册）。

协议支持：openai-completions / openai-responses / anthropic-messages / ollama
的流式输出与 `tool_calls` 解析（含 Anthropic 的 `tool_use` 块）。

## 设置 schema 的线格式

`settings.describe` 的 `schema` 字段必须是 Schemastery 的 `toJSON()` 信封
（`{ uid, refs }`，`refs` 是「uid -> 节点」的平表），客户端的
`settingsSchema.rehydrate()` 靠它还原出可遍历的树，设置页再用 `nodeAtPath`
定位路径。给普通 JSON Schema（`{type:'object', properties:{…}}`）还原出的树
没有 `dict`，`nodeAtPath(['providers','longcat'])` 恒为 undefined ——
模型页会报 `unresolvable settings path`，整页退化成「添加提供方」空壳。

`src/settings/schema.ts` 按框架的线格式自己拼信封（不引入额外依赖）：
`compileSchema(objectNode({ providers: dictNode(profileSchema()) }))`。
`node server/scripts/verify-schema.mjs` 用真正的 `@deepseek-ai/schemastery`
还原并断言模型页要走的路径。

## 会话事件契约（框架形状）

`session.prompt` 产出的事件与框架 host（`dsh-agent-loop`）同词表，前端的
Conversation Definitions 直接折叠：

```
turn/start {turn}
step/start {turn, step}
user/message   <- 完整 message（id/role/content/source），事件带 surfaceOp:'append'
assistant/chunk {turn, step, chunk}   <- chunk 是 BlockAssembler 输入：
                                          block-start / text-delta / reasoning-delta /
                                          tool-call-delta / block-end / usage / finish
assistant/message {turn, step, message}，事件带 surfaceOp:'append' + sourceEventSeqs
tool/call    {turn, step, callId, name, arguments}
tool/result  {turn, step, message}，事件带 surfaceOp:'append' + sourceEventSeqs
step/end {turn, step}
turn/end {turn, reason:{kind:'completed'|'error'|'aborted'|'max-tokens'|'blocked'}}
```

两条 SSE 流分开：会话面帧走 `/api/events.mux`，host 面帧
（`host/session-added` / `host/session-status`）走 `/api/events.host`。
帧载荷必须带 `type` 判别位，否则客户端的 schemastery 表解析失败即丢弃。

## 形状校验

`server/scripts/verify-shapes.mjs` 把 `@deepseek-ai/dsh-client-connection` 的浏览器
bundle 装进 Node（`window.__ModuleLoader__` 桩），用真实的 `AbstractApiClient.callUnary`
调本后端 —— 返回值与错误都会过框架的 schemastery 表，形状不对就抛错。
把前端那半侧的严格校验搬到本地跑：

```bash
node server/scripts/verify-shapes.mjs [baseUrl]      # 43 项：真实客户端形状校验
node server/scripts/verify-schema.mjs [baseUrl]      # settings schema 线格式
node server/scripts/verify.mjs [baseUrl]             # 46 项 RPC 冒烟（含子智能体）
node server/scripts/verify-subagents.mjs             # 13 项：子智能体链
node server/scripts/verify-tools.mjs                 # 80 项：工具面 + 权限闸门
node server/scripts/verify-rules.mjs                 # 参数级 allow/ask/deny 规则
node server/scripts/verify-redact.mjs                # 工具结果 / 入参脱敏
node server/scripts/verify-session-repair.mjs        # 崩溃后 running 状态修复（需先 build:server）
node server/scripts/verify-session-sharding.mjs      # 会话分片 + 旧格式迁移（需先 build:server）
node server/scripts/verify-backup.mjs                # 备份 / 恢复（需先 build:server）
node server/scripts/verify-plugin-sandbox.mjs        # 插件 worker 沙箱（需先 build:server）
node server/scripts/verify-plan-mode.mjs             # 计划模式门禁
node server/scripts/verify-tool-stats.mjs            # 工具统计（需先 build:server）
node server/scripts/verify-memory-hybrid.mjs         # 记忆混合检索 / 画像 / 文档 ingest（需先 build:server）
node server/scripts/verify-tool-retry.mjs            # 工具重试 / 熔断（需先 build:server）
node server/scripts/verify-document-text.mjs         # PDF / DOCX / XLSX / PPTX 文本抽取（需先 build:server）
node server/scripts/verify-p3.mjs                    # P3 工具与权限（diff/风险/allowlist/宏/预检/模板）
node server/scripts/verify-p4.mjs                    # P4 子智能体 / 多智能体（编排 / 模板）
node server/scripts/verify-p5.mjs                    # P5 工作流与自动化（节点/恢复/调度/触发/模板/回滚）
node server/scripts/verify-p6.mjs                    # P6 MCP / 技能 / 插件生态（resources/prompts/roots/渐进披露）
node server/scripts/verify-p7.mjs                    # P7 办公与多模态（DOCX/CSV/SVG/ICS/EML/Notebook/OCR/IM）
node server/scripts/verify-p8.mjs                    # P8 会话 / UX / 平台（搜索/置顶/导出/分享/分叉）
node server/scripts/verify-p9.mjs                    # P9 可观测性 / 评估 / 运营（用量/指标/评估/反馈/崩溃/埋点）
node server/scripts/verify-memory.mjs [baseUrl]      # 17 项：技能 / 记忆
node server/scripts/verify-agent-extras.mjs          # 83 项：计划 / 审批 / 目标 / 任务板
node server/scripts/verify-approval.mjs             # 工具审批链（闸门 → 帧 → 回执 → 放行）
node server/scripts/verify-invalidation.mjs         # 设置 / 凭据变更的失效帧
node server/scripts/test-chat.mjs [baseUrl]          # 假端点上跑完整对话链
node server/scripts/test-ws.mjs [baseUrl]            # WebSocket 下行帧
```

`server/scripts/mock-llm.mjs` 是一个 OpenAI 兼容的假端点（SSE 流式 + 一次 tool_call），
用 `settings.mutate` 把它登记成 provider 即可端到端验证对话链：

```bash
node server/scripts/mock-llm.mjs 9999
```

## 四个迁移域

| 域 | 来源（alpha） | 实现 |
| --- | --- | --- |
| Skill | `skills/filesystem.py` + `store/catalog.py` | `services/skills.ts`：用户技能 JSON + 工作区 `.alpha/skills/*/SKILL.md` 扫描（mtime 缓存）+ 命中注入 |
| MCP | `mcp/client.py` + `mcp/manager.py` | `mcp/client.ts`（stdio 子进程 / Streamable HTTP）+ `services/mcp.ts`（CRUD / test / refresh / 调用） |
| 任务 | `jobs.py` + `api/routes_jobs.py` | `services/jobs.ts`：spawn + 环形缓冲 + 落盘 + tail/offset 读 + 进程树停止 |
| 工作流 | `workflow/artifacts.py` + `engine.py` + `expr.py` | `workflow/artifacts.ts`（解析校验分层）+ `workflow/expr.ts`（受限表达式与插值）+ `workflow/engine.ts`（分层执行、branch 控制流、重试、foreach/parallel） |

MCP 用 `server/scripts/mock-mcp-server.mjs` 可以做端到端验证（stdio 握手 →
tools/list → tools/call）。

## 数据

```
<data>/
├─ settings/<ns>.json      设置命名空间（base + user 分层，revision 递增）
├─ credentials.json        凭据（值只进不出，describe 只回状态）
├─ workspaces.json         工作区
├─ sessions.json           会话摘要索引（完整记录在 sessions/<id>.json）
├─ sessions/<id>.json      会话分片（事件 / 消息 / llmMessages）
├─ backups/<id>/           备份 / 恢复快照（含凭据与密钥文件，0600 尽力）
└─ agent-presets.json      用户层 Agent 预设（内置始终在）
```

设置命名空间：
- `llm-pi-ai`：`{ providers: { <id>: { displayName, apiKeyEnv, api, baseURL, models } } }`
- `agent-default-model`：`{ provider, model, reasoningEffort? }`

## 与 alpha 的对应

| alpha（Python） | 本服务 |
| --- | --- |
| `api/routes_providers.py` | `services/llm.ts` + `llm/catalog.ts` |
| `model_catalog.py`（fetch_remote_models） | `llm/protocols.ts`（多协议发现） |
| `llm/openai_compat.py` | `llm/executor.ts` |
| `config.py` 的 LLM/Workspace 设置 | `services/settings.ts` |
| `api/routes_sessions.py` | `services/sessions.ts` |
| `api/routes_workspace.py` | `services/workspace.ts` |
| `store/catalog.py` 的 McpServer | `services/mcp.ts` |
| `mcp/manager.py` | `services/mcp.ts` + `mcp/client.ts` |
| `store/catalog.py` 的 Skill + `skills/filesystem.py` | `services/skills.ts` |
| `jobs.py` | `services/jobs.ts` |
| `workflow/artifacts.py` + `engine.py` + `expr.py` | `workflow/*` |
| `api/routes_plugins.py` | 未迁移（插件运行时为 alpha 特有） |

即：模型提供方、对话主链、MCP / Skill / 任务 / 工作流都已迁完；alpha 的
**插件运行时**（`plugins/` + `cordis` 插件）与知识库 / 文档服务未迁移。

## 接入 Wexora 壳

壳当前的后端解析顺序是 `WEXORA_NO_BACKEND` → 复用外部宿主 → 复用 alpha → 拉起外部宿主 → 离线。
要让前端用上本服务，需要在 `shell/src/main.ts` 的 `ALPHA_PORTS` 探测里加一个
`/api/health` 校验（本服务已实现），或设置环境变量直接指定。这属于壳的改动，
本轮按要求未动。
