# Wexora 对话渲染优化与 Agent 工作台能力对标报告（Kimi Work / TRAE / Qoder）

> **日期**：2026-12-25
> **基线**：`D:\wexora`（Wexora 0.1.1，工作树含未提交改动）+ `node_modules/@deepseek-ai/dsh-client-*@0.1.1-rc.2` 预构建 bundle
> **方法**：4 个子 agent 并行只读探查——①对话渲染链路与性能；②会话/Composer/Agent 交互能力盘点；③联网调研 Kimi Work、TRAE（Trae Work / SOLO / 全新 TRAE）、Qoder（QoderWork / 全新 Qoder / IDE / CLI）及行业标杆最新能力；④富媒体、Diff、预览面板与依赖核查。关键结论均附 `文件:行号` 或官方 URL 证据。
> **阅读约定**：文中 `dsh-client-xxx/lib/client.js` 指 `node_modules/@deepseek-ai/` 下实际运行的 bundle；**优化落地不应直接修改 `node_modules`**，应通过 Wexora 自有 slot 插件、后端 RPC/事件流或 CSS 变量层实现。

---

## 0. 执行摘要

### 0.1 一句话结论

Wexora 的**后端能力底座和右侧预览面板已经相当厚实**（甚至有不少超过对标产品的地方，如 12 家模型供应商、完整 MCP OAuth、Agent 预设治理、Office 文件预览、真 PTY 终端、子智能体树管理），但**主对话界面高度依赖官方 dsh-client 预构建 bundle + slot 遮蔽拼装，前后端契约错位与自绘组件互相遮挡，造成了一大批「后端已实现、前端看不见/点了报错/渲染退化」的断链**。与 Kimi Work、全新 TRAE、全新 Qoder 相比，差距最大的不是「再发明新能力」，而是：

1. **先修好正在漏水的对话链路**（排队消息发送即消失、长会话旧消息被物理裁掉、复制/分叉/点赞按钮被自家卡片遮没、图片四处断链、diff 退化成黑白文本）；
2. **补齐对话内「指哪改哪」的交互闭环**（行级/hunk 级 Diff 审阅、Approval 修改参数/总是允许、上下文用量环与 `/compact` 入口、`@` 文件引用、Queue 与 Steer 分流、消息编辑重发与回滚一致性）；
3. **追上「富媒体与可视化对话」这一代际差**（Mermaid、内嵌交互图表/Widget、子智能体过程卡、右侧浏览器元素点选/截图批注回填对话、Office 局部选中修改与在线编辑）。

### 0.2 竞品产品名称核实（避免用错对标对象）

调研发现用户口语中的几个名字在 2026 年下半年都发生了产品线变化，报告后文已按真实产品线分别对标：

| 常见叫法 | 核实结论（截至 2026-12-25） | 本报告采用的对标口径 |
|---|---|---|
| **Kimi Work** | 官方准确名称。内嵌于 Kimi 电脑客户端（Mac/Windows）的「Work」模式，2026-06 上线，Beta 高频迭代，官方发布日志已至 **3.2.34（2026-12-18）** | **Kimi Work** 最新版 |
| **Trae Work** | **曾是官方名称**：2026-06-09 由 TRAE SOLO 更名 TRAE Work（Web/桌面/移动三端，含 Work Mode 与 Code Mode）；**2026-10-09 官方宣布 TraeWork 与 TraeCode 融合为「全新 TRAE」**（统一入口下 Agent 模式 + IDE 模式切换）。IDE 内仍保留 SOLO 模式概念；Builder 已于 2026-05 合并进 Agent | **全新 TRAE（Agent 窗口 / Agent 模式 + SOLO）** |
| **Qoder Work** | 官方写法为 **`QoderWork`**（国内版 QoderWork CN），是独立桌面办公助手，但**官方已公告 2027-09-05 停止运营**（当前仍可下载使用）；研发/编程场景官方迁移目标是**「全新 Qoder 桌面版」**（2026-08-27 发布，源自 Qoder IDE 的 Quest 模式，现独立成桌面产品）。注意：IDE 内的旧 **Quest 独立窗口已于 2026-10-15 退役**，但 **Qoder IDE 本身与 Editor 内 Agent/Experts 模式仍在维护** | 编程与 Agent 工作台主要对标 **全新 Qoder 桌面版**；办公能力顺带参考 QoderWork |

来源：
- Kimi Work：https://www.kimi.com/help/kimi-work/overview 、https://www.kimi.com/help/kimi-work/release-notes
- TRAE：https://www.trae.ai/blog/trae_work_0609 、https://docs.trae.cn/ide_traework-to-traecode-data-migration.md 、https://docs.trae.ai/ide/changelog?_lang=zh
- Qoder：https://docs.qoder.com/qoderwork/introduction 、https://www.aliyun.com/notice/118632 、https://docs.qoder.com/qoder/overview.md 、https://docs.qoder.com/release-notes/quest-retirement-notice

### 0.3 最该先做的 10 件事（跨领域优先级总表）

| 优先级 | 事项 | 解决什么问题 | 关键证据 / 改造位置 | 预估成本 |
|---|---|---|---|---|
| **P0** | 修 `session/queue` 帧 `message.id` 缺失 | 运行中发消息**入队成功但界面直接消失**（被客户端 schema 静默丢帧） | `server/src/services/sessions.ts:1278-1291`（改用 `item.id` 兜底）；补发 `session/subscribed` | 0.5 天 |
| **P0** | 修 `MAX_SESSION_EVENTS=4000` 裁切与 `session.history` 参数错配 | **聊久了旧消息被物理裁掉并落盘丢失**；「加载更早」永不显示、每次全量折叠几千 token chunk | `sessions.ts:607-618,3237`（chunk 标 `ignorable` 或落定即清）；`server/src/methods.ts:646-649` 兼容 `maxMessages`/`beforeSeq` | 2–3 天 |
| **P0** | 撤销 `DeliverableCard` 对 `turn-tail` 的 `priority:-1` 抢占 | 一次救回**助手复制、分支 fork、耗时 hover、赞/踩座位、`ProducedFilesRow` 链路**；交付物改挂 `conversation.chat.turnTail` chain | `src/features/chat/deliverable-card.tsx:105-116`；`src/features/preview/plugin.ts:68-77` | 1 天 |
| **P0** | 修图片链路四断点 + 撤掉 paste 劫持 | 官方拖拽/粘贴图被后端丢弃、历史图读取报 `data is required`、用户气泡露 `attachment://` 原文、助手图片块被过程组过滤 | `sessions.ts:2023-2049,2230`、`methods.ts:909-915`、`src/features/chat/attachment-paste.ts`、`process-group.tsx:681-686` | 3–4 天 |
| **P0** | 修自绘 RPC 桥未解包 `.value`（envelope bug） | 命令面板搜索恒空、导出 **0 字节空 `.md`**、分享报错、检查点误报失败、Ctrl+P 文件列表空、多标签标题只显 UUID | `src/features/chat/chrome.ts:35-38`、`rpc-bridge.ts:72-76`（`callRpc` 统一解包 `{ok, value}`） | 0.5–1 天 |
| **P0** | 修回合内自动 compact 摘要丢失（X-1）与 `interrupted` 标记缺失 | 压缩后**摘要没落库反被 `slice(1)` 剥掉**，下一轮上下文断层；点「停止」显示「已完成」 | `sessions.ts:2921-2937`（写回 `record.historySummary`）、`:2594-2607`（补 `interrupted: true`） | 1–2 天 |
| **P1** | 工具卡片与 Diff 归位 | `write/edit` 的 Diff 现在是单色 `<pre>` 且所有改动都叫「交付物」；`web_search`/`web_fetch`/`search_text` 被改名后丢失官方来源卡 | `src/features/preview/plugin.ts:82-95`、`DeliverableToolView.tsx`、`process-group.tsx:260-310`（不再篡改 `root.name` 撞 key） | 3–5 天 |
| **P1** | 修过程组缓存与 O(N×M) 性能 + 屏外跳过渲染 | `lastStepNumber` memo 依赖稳定 Map 导致**第 1 步正文永远残留**；每个 step 订阅整棵 `chat` 全表扫描；无虚拟化 | `src/features/chat/process-group.tsx:607-657`；CSS `content-visibility: auto` | 2–3 天 |
| **P1** | 接通上下文用量投影 + `/` 命令 + `@` 文件引用 | 官方上下文占用环/统计行因缺投影隐藏；`/compact` `/plan` 全部 `unknown-method`；`@` 菜单候选恒空 | 后端补 `tokenUsage/contextPressure/...` 投影与 `commands/list|execute`、`fileReferences/list` 路由 | 4–6 天 |
| **P1** | 会话/文件双回滚一致 + 编辑重发/重试按钮 | `editMessage`/`regenerate`/`rollback` 只截 `llmMessages` 不截事件流，重放后旧消息原样回来；`turn-error` 无重试按钮 | `sessions.ts:1583-1607,1829-1871`；给 `turn-error` 加包装卡；文件快照与 git ref 绑定 | 4–6 天 |

> **另一处极易忽略的低垂果实**：预览面板和文件卡片里的「在应用中打开」调 `workspaces.openPath` → RPC `host.openPath`，而后端 `server/src/methods.ts:265` 是**空实现** `'host.openPath': async () => ({ opened: true })`！Electron 壳里其实已有真正的 `shell.openPath` 与 `window.wexora.openPath`（`shell/src/main.ts:1435`），接上即可恢复。

---

## 1. Wexora 对话渲染现状架构

### 1.1 装配方式：不是自研消息列表，而是 dsh bundle + 插槽拼装

```
ChatDomain.tsx（React 壳：TopBar / SessionTabs / SidebarNav / 右侧预览面板）
  └─ session.mount(hostRef)                         src/features/chat/ChatDomain.tsx:77-87,224
      └─ bootChatDomain()                           src/features/chat/boot.ts:40-129
          ├─ bootWexoraClient()  __ModuleLoader__ 门面 + 基础 bundle
          │                                       src/client/bootstrap.tsx:127-141,184-220
          ├─ 按 UI_CLIENT_PLUGINS（54 个 entry）ctx.plugin(mod)
          │                                       src/features/chat/roster.ts:26-509
          └─ ctx.plugin(renderer.mount())
```

- **真实列表与节点座位**在官方包内：`ChatView`（`dsh-client-ui-conversation/lib/client.js:5621-5899`）订阅 `s.chat.order`，为每个 `nodeKey` 渲染 memo 化的 `ChatNodeSeat`（5480-5521），按 `node.kind` 分发 `renderSlot('conversation.chat.node', ...)`。
- **slot 竞争规则**：同一 cell 只渲染 `priority` **数字最小**的一个条目（`dsh-client-ui-slots/lib/index.js:176-194`）。Wexora 大量使用 `priority: -1` 遮蔽官方组件，**组件返回 `null` 不会触发官方回退**，因此一旦自绘组件过滤条件变化或返回空，整块功能就消失。
- **Wexora 自绘覆盖清单**：
  - `AssistantGroupView`（`src/features/chat/process-group.tsx:590-772`）遮蔽官方 `assistant-step`：把同 turn 内除最后一步最后一段 text 以外的内容全部收进「过程组」，最后一段 text 作为结论用 `<AssistantView>` 渲染。
  - `ToolCallProxy`（`process-group.tsx:778-819`）遮蔽 `tool-call` 座位：同 turn 有过程组时用 `<span class="wx-hidden-seat">` 加 CSS `:has()` 隐藏（`wexora-tune.css:530-536`）。
  - `DeliverableCard`（`src/features/chat/deliverable-card.tsx:105-116`）以 `priority: -1` 抢占 `turn-tail`（问题见 P0-3）。
  - `DeliverableToolView` 接管 `write`/`edit`/`write_file`/`edit_file` 的 `tool.call.toolview`（`src/features/preview/plugin.ts:82-95`）。

### 1.2 数据流与流式刷新机制（含对既有文档的勘误）

- **事件流**：后端事件溯源写 `SessionRecord.events`，每个事件**立即**推 `session/event` 到 mux WebSocket `/api/events.mux`（`server/src/services/sessions.ts:595-627`），**服务端无 token 合批**。`assistant/message` 落定后 `data.message.content` 包含完整内容，`sourceEventSeqs` 还携带上千个 chunk seq 一并落盘。
- **客户端合帧**：官方客户端有 rAF 合帧（`dsh-client-runtime/lib/client.js:5668-5704` `Notifier.markFrameDirty()`），`assistant/chunk` 的 publication 为 `"animation-frame"`（`ui-conversation/lib/client.js:7821-7826`）。**因此前端 UI 刷新本身已按动画帧合并，并非每个 token render 一次**（修正 `.opt-review/ux.md` U-6 的表述；真正的性能问题在过程组订阅粒度和全量历史 fold，见 P1-1/P0-2）。
- **历史加载**：`Session.doOpen()` 调 `api.sessions.history({ sessionId, maxMessages: 50 })`（`dsh-client-runtime/lib/client.js:7585`），再 `conversation.replaceWindow(...)` 折叠事件成节点快照。但后端只认 `limit`/`sinceSeq`（`methods.ts:646-649`），导致窗口化失效。

### 1.3 各类内容当前的实际渲染效果

| 内容类型 | 当前渲染组件 | 现状要点 |
|---|---|---|
| 用户消息 | 官方 `UserStyleBubble`（`ui-conversation:5332-5399`） | **纯文本**（非 Markdown），右侧气泡，`@file`/`/cmd` 正则转 chip；非文本多余块用 `JsonBlock`；有复制按钮。图片块因后端没写而缺失。 |
| 助手正文（结论） | Wexora `AssistantGroupView` 内的 `<AssistantView>` → 官方 `MarkdownText` | **只保留最后一个 step 的最后一段 text**，其余 text 与 image 块全被丢进过程组或丢弃（`process-group.tsx:681-700`）。 |
| 思考过程 reasoning | 过程组内 `GroupReasoning`（`process-group.tsx:337-378`） | 折叠态显示首行（运行中跟随最后一行并 rAF 滚到底），展开为纯文本 `pre-wrap`，无 Markdown。 |
| 工具调用 | 过程组 `GroupToolRow` → 官方 `ToolCallTree` | 按 `callName(block)`（**已被 Wexora 改写过的名字**）分发 `tool.call.toolview`，错配后落 `GenericToolCard`（`IN/OUT` 纯文本）。 |
| Diff / write / edit | `DeliverableToolView`（`DeliverableToolView.tsx:133-149`） | 交付物 `FileCard` + 默认折叠的**单色 `<pre>`**（带原始 `---`/`+++` 头），无红绿高亮、无 `+N/-M`、无并排切换。 |
| 命令执行 `run_command` | `GenericToolCard` | 后端未发 `card:'terminal'`，且工具名不在官方 `bash` 映射 → `IN/OUT` 合并纯文本；无退出码 Pill、stdout/stderr 分色、耗时、重跑按钮。官方 `TerminalBlock`（支持 ANSI 色、退出码徽标、首尾折叠、复制输出，`primitives/lib/index.js:3670-3755`）**被闲置**。 |
| 子智能体 `task` 等 | `GenericToolCard`（英文 `"Tool call"`） | 折叠在过程组里；`subagent/progress`/`subagent/result` 事件无聊天流卡片渲染器。父回合的审批走官方 `ApprovalPanel`（仅「拒绝 / 允许一次」）。 |
| 错误 / 重试 / max-tokens | 官方 `TurnErrorItem` 等 | `TurnErrorItem` 只有红点和错误码，**无重试按钮**（`ui-conversation:5222-5246`）；`ModelRetryItem` 存在但后端不发 `llm/retry`。 |
| 回合尾 `turn-tail` | Wexora `DeliverableCard` | 无交付物时返回 `null`（整块空白），有交付物时异步扫描后突然撑开（布局跳动）；官方复制/分叉/赞踩全丢。 |

### 1.4 Markdown 管线能力矩阵（官方自研 mdast → React 直渲，非 react-markdown）

官方管线位于 `dsh-client-ui-primitives/lib/index.js:5120-5632`，整体质量不差，**安全做得较好**，短板集中在代码块与扩展性：

| 维度 | 现状 | 细节 / 证据 |
|---|---|---|
| 解析器 | `mdast-util-from-markdown` + GFM + math 扩展 | 额外支持 CJK 粗体闭合（`cjkFriendlyStrong`）和 `\(...\)` 数学定界符兼容 |
| GFM 表格 / 任务列表 | ✅ 支持 | 宽表（≥4 列）自动横向延伸；checkbox 为 disabled |
| 数学公式 KaTeX | ✅ 支持 | 流式期间故意关闭数学解析（防半截公式报错闪烁），落定后一次性渲染；`renderTexToReact` 每次 `new DOMParser()` 无缓存（`5091-5115`） |
| 代码高亮 Shiki | ✅ 支持（精简集） | Shiki core + JS 正则引擎 + CSS 变量主题；仅预热 TS/shell/JSON（`3790-3804`），其余 23 种语言懒加载，**不支持 `diff` 语法高亮**；流式期间不高亮 |
| 流式增量解析 | ✅ 有优化 | `IncrementalMarkdownParser` 冻结除最后 2 个顶层块（`UNSTABLE_TAIL_BLOCKS = 2`）以外的块并缓存 React 元素（`4518-4618`）。但**单个超长未闭合代码块**会留在 tail 中每帧重 parse 重渲 |
| Mermaid / ECharts | ❌ 不支持 | `mermaid` 依赖未装；`renderCode` 只特判 `math`（`5275-5285`）；`echarts` 虽在 node_modules 但仅属于 `pptx-preview` 内部依赖 |
| 代码块样式与交互 | ⚠️ 偏弱 | 只有语言名 + 复制按钮；**无行号、无行高亮、无高度上限**；`white-space: pre-wrap; word-break: break-all`（`CodeBlock.module.css`）把长单词硬折断且无横向滚动 |
| 链接安全 / XSS | ✅ 良好 | raw HTML 按纯文本渲染不进 DOM；`sanitizeUrl` 仅放行 http/https/mailto；外链 `rel="noopener noreferrer"` 且 Electron `shell.openExternal`；KaTeX 未开 `trusted` |
| 本地/相对资源 | ❌ 不支持 | 相对路径链接 `new URL(url)` 失败变纯文本（`5136-5147`）；Markdown 图片只放行 http(s)，本地图片只显示 alt 文本（`5389-5402`） |

### 1.5 长列表与滚动行为现状

- **无虚拟滚动**：`ChatView` 全量 `order.map` 渲染 DOM，全库也无 `content-visibility`。（注：`@tanstack/react-virtual` 已作为 `ui-trajectory` 依赖装在 node_modules，但只用于轨迹回放页。）
- **吸底与上翻**：官方 `ChatView` 有 25px `atBottom` 阈值和 `movedByReader` 区分读者滚动，`ResizeObserver` 在吸底时跟随高度变化；上翻后出现 34px 圆形回底按钮，但**没有「N 条新消息」角标**，点击回底是瞬时跳变无 smooth；滚动位置只存内存 Map（刷新即丢）。

---

## 2. 对话渲染专项优化清单（按优先级）

### 2.1 P0 —— 消息丢失、核心渲染断链、操作入口被遮蔽

#### P0-1 运行中排队消息「发送即消失」（`session/queue` 缺 `message.id`）
- **现象**：Agent 运行时用户在输入框再发一条消息，后端入队成功，但输入框上方的 QueueDock 不显示，用户以为消息被吞。
- **根因链**：
  1. 官方客户端 `Session.prompt` 只发 `{ sessionId, mode, content, clientTimeZone }`，**不带 `requestId`**（`dsh-client-runtime/lib/client.js:7204-7209`）。
  2. 后端把 `requestId: payload.requestId`（即 `undefined`）写入队列项（`server/src/services/sessions.ts:2062-2072`、`sessionQueue.ts:101-106` 无兜底）。
  3. `publishQueue` 组帧写 `message: { id: item.requestId, ... }`（`sessions.ts:1278-1291`），`undefined` 被 `JSON.stringify` 抹掉。
  4. 客户端 `muxFrameSchema` 要求 `message.id: string().min(1)`（`dsh-client-connection/lib/client.js:5569-5577`），校验失败整帧丢弃（`10147-10154`）。
  - 附带：服务端从未发送 `session/subscribed` 帧，客户端 `subscribedLastSeq` 恒为 `null`。
- **方案**：`message.id` 用必定存在的 `item.id`（或 `item.requestId ?? item.id`）；去重键同步回落；WS 订阅完成后补发带目标过滤的 `session/subscribed`；开发模式下所有 `eventBus.publish('mux', ...)` 出站帧先过一遍客户端等价 schema 自检，**杜绝「服务端以为发了、客户端静默丢帧」**。

#### P0-2 长会话历史被 4000 事件上限裁掉落盘 + 分页契约不匹配
- **现象**：长会话聊几个复杂回合后，早期提问和回复在重开或重连后凭空消失。
- **根因链**：
  - 单会话事件硬上限 `MAX_SESSION_EVENTS = 4000`（`sessions.ts:3237`），超限直接 `slice` 最老事件（`607-618`）。注释声称 chunk 是 `ignorable`，但 `append`（`595-603`）**从不设置 `ignorable`**，而每个 token delta 都是一条 `assistant/chunk`（`2566-2567`）。一个几千 token 的多工具回合就是几千事件，几轮就把最早的 `user/message` 挤出并 `persist` 落盘（`524-528`）。
  - 客户端 `doOpen`/`loadOlder` 传 `maxMessages: 50` 与 `beforeSeq`，后端只读 `limit`/`sinceSeq`（`methods.ts:646-649`）→ `limit` 恒 `undefined`、`hasMore` 恒 `false`（`729-735`）→ 打开即拉全部 4000 事件并在 `replaceWindow` 中逐条 fold 所有 token chunk。即使分页返回，`loadOlder` 还要求 seq 严格连续（`dsh-client-runtime/lib/client.js:7402-7407`）。
- **方案**：chunk 只作实时流广播或短暂缓存，`assistant/message` 落定时清理对应区间 chunk（或标 `ignorable: true` 并把淘汰切缝对齐到 `turn/end` 边界）；`session.history` 兼容 `maxMessages`/`beforeSeq` 并保证页内连续；落定的 `assistant/message` 不再长期保存上千个 `sourceEventSeqs`。

#### P0-3 `DeliverableCard` 抢占 `turn-tail`，助手复制/分叉/赞踩/产出行集体消失
- **根因**：`deliverable-card.tsx:105-116` 以 `priority: -1` 注册 `conversation.chat.node` 的 `turn-tail`，顶掉官方 `TurnTailNodeView`（`ui-conversation:9715-9753,9815-9829`）。连带丢失：
  1. 助手回复**复制按钮**与耗时/TTFT/tok/s hover（`MessageIconActions`）；
  2. **分支 fork 按钮**（后端 `session.fork` + `atSeq` 在 `methods.ts:707-715`、`sessions.ts:1610-1635` 早已就绪，前端却 0 可达）；
  3. `renderSlotChain('conversation.chat.turnTail')` 不执行 → 自家 `ProducedFilesRow`（`src/features/preview/plugin.ts:68-77`）与官方 `ui-deliverables` 行都成死 UI；
  4. `renderSlot('conversation.chat.assistant-actions')` 不执行 → `ui-message-feedback` 赞/踩不显示（且其 RPC `messageFeedback/*` 后端也没注册，需一并补）。
- **方案**：删除 `priority: -1` 的 `turn-tail` 注册；把交付物卡片合并为一个组件挂到官方 `conversation.chat.turnTail` **chain 插槽**；清理重复的旧 `ProducedFilesRow` 注册；给交付物卡片加固定最小高度占位防跳动。

#### P0-4 图片/附件四处同时断链
1. **官方拖拽/粘贴图片被后端静默丢弃**：官方 `ui-conversation` 发送时生成内联 base64 块 `{ type:'image', mediaType, data }`，但后端 `prompt` **只认带 `attachmentId` 的图片**、完全忽略 `part.data`（`sessions.ts:2023-2034`）→ 只有图没字时直接报 `content is required`。
2. **自绘 paste 插件劫持且破坏 React 受控状态**：`src/features/chat/attachment-paste.ts:28-60` 在 `window` 全局监听 paste 并 `preventDefault()`，直接 `textarea.value = ...` 插入字面 `attachment://<id>`——这会更新 React 内部 value tracker，导致后续 `input` 事件被 React 判为「值未变化」而**不更新受控草稿 state**，还与官方缩略图草稿流同时触发。
3. **用户气泡露出原始 `attachment://` 且不含图片**：后端构造 `user/message` 用的是未剥离标记的原始 `content`（`sessions.ts:2230`，剥离后的 `textContent` 没用上），也没把图片写成 `image` 内容块。
4. **`session.attachment` 读写不分且返回形状不符 schema**：`methods.ts:909-915` 只实现上传写（无 `data` 即报错）。官方历史读图 `Session.readAttachment` 用 `{ sessionId, attachmentId }` 调同一 RPC，期望返回 `{ attachment: { attachmentId, mediaType, bytes, width, height }, data: base64 }` 并过 `sessionAttachmentValueSchema`（`dsh-client-connection/lib/client.js:5422-5439`）→ 必报错或 schema 校验失败。
5. **助手回复图片被过程组过滤**：~~`AssistantGroupView` 只把 `textBlocks.at(-1)` 赋给 `blocks`，丢掉全部 `image` 块~~（✅ 已于 2026-12-25 修复：`replyNode` 改为经 `selectReplyBlocks` 保留末步全部非空 `text` 块与全部 `image` 块，并按原始顺序交错排列，见第 5 节第 1 项；Markdown 中的本地/相对路径图片预览另见 P2 富媒体项）。
- **方案**：后端 `session.attachment` 按是否带 `attachmentId` 分流读/写，返回对齐 schema（落盘时记录宽高）；`user/message.content` 写入标准 `image` 引用块并用剥离后的 `textContent`；删除自绘 paste 劫持，改用官方输入框暴露的 `addImages` 通道（`ui-conversation:10111-10120`）；`replyNode` 保留全部 `text` 与 `image` 块；为本地/相对路径图片提供工作区文件读取转 blob URL 的预览通道。

#### P0-5 自绘组件 RPC 桥未解包 `.value`（一批「已完成」功能实际坏损）
- **根因**：`chrome.ts:35-38` 把 `connection.rpc.call` 结果直接存进 `rpc-bridge`，而官方 `createWebConnectionRpc().call()` 返回的是整个 `{ ok: true, value: ... }`（`dsh-client-connection/lib/client.js` `createWebConnectionRpc`），`callRpc()`（`src/features/chat/rpc-bridge.ts:72-76`）又原样透传，所有按业务字段直读的调用方拿到 `undefined`。
- **连带受害清单**（全部集中在对话周边 UI）：
  - 命令面板会话搜索永远无结果（`src/features/chat/command-palette.tsx:192-196`），且即便修好，结果展示的是 UUID 而非标题（`:432`）；
  - **导出 Markdown 下载一个空的 `.md` 文件**（`:93-101`）；
  - 复制分享链接抛「分享链接生成失败」（且污染原分享 token）；即便修好，后端返回的是相对路径 `/api/share/<token>`（`sessions.ts:1559`），需补全 `location.origin`（`:112-115`）；
  - 保存检查点误报「保存失败」（`:126-127`）、回滚检查点永远报「没有可用的检查点」（`:138-145`）；
  - `Ctrl+P` 文件跳转列表恒空，而指南页仍在宣传该快捷键（`RightPanel.tsx:275`）；
  - 多标签标题只显示原始 `sessionId`，运行/审批状态点不更新（`src/features/chat/session-tabs.tsx:67-80`）；
  - `AgentBridgeView` 的上下文占用与用量汇总不显示（`chrome-components.tsx:54-59`）；
  - 附带：`preset-button.tsx:85-89` 不检查返回直接乐观 `setCurrent(id)`，预设锁定失败时 UI 已切、后端没切且不回滚。
- **方案**：在 `callRpc` 统一检查 `res.ok === false` 抛错并返回 `res.value`（注意 `ToolsTab.tsx` 走 `callPreviewRpc` 已正确解包，不要重复解包）；补对应的修复后回归测试。

### 2.2 P1 —— 渲染正确性、长会话性能与卡片观感退化

#### P1-1 过程组 `lastStepNumber` 缓存失效 + 每帧 O(N×M) 扫描 + 内存泄漏
- **正确性 bug**：`process-group.tsx:607-611` 注释写明 `chat.nodes` 是「稳定引用的可变 Map」，但 `lastStepNumber` 的 `useMemo` 依赖却是 `[nodeStore, turn]`（`622-631`）。step 1 挂载时最大值是 1，后续 step 2/3 进来 Map 引用不变 → `lastStepNumber` 永远是 1 → **第 1 步正文永远残留显示在过程组下方**，与结论重复。`turnGrouped` 的 memo（`654-657`）同病。
- **性能放大**：每个 `assistant-step`（含非锚点、历史已折叠步）都订阅整棵 `s.chat`（`609`），每帧让所有组的 `collectTurnItems`/`isTurnAnchor`/`turnHasAssistant` 对全 `order` 线性扫描（`467-473,562-584`）；隐藏的 `ToolCallProxy` 也在 selector 中做全表扫描（`797-803`）。
- **其他**：`GroupReasoning`、`GroupToolRow` 未 `React.memo`；`ToolCallProxy` 在 render 期间调 `rememberToolRenderSlot`（`795`）并微任务广播全员重渲（`146-151`）；模块级 `collapseState`（`107`）与 `toolRenderSlots`（`122`）跨会话只增不减、闭包持有已卸载 owner。
- **方案**：`lastStepNumber` 改为返回原始 number 的轻量 selector；只让组锚点订阅本 turn 摘要并按 `(sessionId, turn, 版本号)` 缓存 `collectTurnItems`；`ToolCallProxy` 用预索引 `Set<turn>` 判 `grouped`；`rememberToolRenderSlot` 移入 `useEffect`；缓存按 `sessionId` 分桶并设上限淘汰。

#### P1-2 屏外渲染与大代码块/大日志无上限
- **现状**：全量 DOM 渲染 + 打开长会话同步执行所有 settled Markdown 解析与 Shiki 高亮；单条代码块无 `max-height` 且 `word-break: break-all`；bash `TerminalBlock` 展开即 `maxLines: Infinity`，`GenericToolCard` 输出无长度上限（50KB 日志一点开全进 DOM）；落定瞬间全量同步 Shiki + KaTeX 集中在同一帧主线程。
- **方案**（低成本优先）：
  1. 用 Wexora CSS 给历史回合外层加 `content-visibility: auto; contain-intrinsic-size: auto 240px`（零侵入跳过屏外布局/绘制，保留 Ctrl+F 查找；实测与滚动锚点恢复的配合）；后续再对非当前回合做基于 `@tanstack/react-virtual` 的窗口化。
  2. CSS 给代码块 `pre` 设默认 `max-height: 420px; overflow: auto`，去掉 `word-break: break-all`（改 `white-space: pre` 横向滚动 + 「折行/横滚」切换按钮），加「展开全部」浮层。
  3. 工具输出统一首尾截断（如各 80 行 + 「共 N 行，查看全部」）；给 KaTeX 加 `(value, displayMode)` LRU 缓存。

#### P1-3 工具名硬编码改写 + `write`/`edit` 抢占导致官方卡片分发失效
- **现状**：`process-group.tsx:260-310` 的 `DISPLAY_TOOL_NAMES` 直接改 `node.data.root.name` / `call.name` 去「蹭」官方视图，而 `ToolCall` 用改写后的名字做 keyed `entryKey`（`ui-tool/lib/client.js:888-892,918`）：
  - `web_search → 'search'`：官方来源卡注册在 `'web_search'`（`ui-tool:1616-1619`），`'search'` 未注册 → 退化成 `GenericToolCard` 原始 JSON。
  - `web_fetch → 'web'`：官方注册 key 是 `'web_fetch'`（`1621-1623`）→ 同样 miss。
  - `search_text → 'search'`：官方搜索卡注册在 `grep`/`glob`（`1454-1462`）→ miss。
  - `view_image → 'read'`、`list_dir → 'read'`：图片结果/目录列表喂给文本 `ReadRow`，只显示乱码/纯文本。
  - `apply_patch → 'edit'` 且参数被改写成只剩 `{ path, edits: 数量 }`（`290-303`）→ **丢掉全部 diff 内容**。
  - `task`/`task_parallel`/`orchestrate` 不在表内 → 英文 `"Tool call"` 通用卡。
  - `write`/`edit` 被 `plugin.ts:82-95` 以同优先级先注册 `DeliverableToolView` 挤掉官方 `FileMutationRow`（`roster.ts:166` 早于 `:178`），所有改源码都叫「交付物」，Diff 变单色 `<pre>`。
- **方案**：
  - **不再篡改 `root.name`**；在 `tool.call.toolview` 上按 Wexora 真实工具名（`run_command`、`read_file`、`write_file`、`edit_file`、`apply_patch`、`search_text`、`web_search`、`web_fetch`、`view_image`、`list_dir`、`task` 等）显式注册薄适配组件：能复用官方 `TerminalBlock`/`DiffBlock`/`WebBlock` 的复用，需要本地参数的写一层 props 转换器。
  - `write_file`/`edit_file`/`apply_patch` 直接渲染高亮 `DiffBlock`（或 `react-diff-view`），交付物 `FileCard` 只作为补充；区分「代码修改」与「办公/媒体交付物」（办公文档、图片、压缩包才进交付物强调卡）。
  - 后端 `run_command` 结果拆出独立 `stdout`/`stderr`/`exitCode`/`durationMs` 并下发 `resultView: { card: 'terminal' }`（或自绘 `run_command` 视图喂给官方 `TerminalBlock`），补齐退出码、耗时与「在终端重跑」。

#### P1-4 中断显示「已完成」、双状态条、中英混杂、错误无重试、统计不显示
- **现状**：
  - 后端 abort 分支发 `assistant/message` 未带 `interrupted: true`（`sessions.ts:2594-2607,2661-2676`），官方 `finalNode` 要求 `data.interrupted === true` 才置中断态（`ui-conversation:7722`）→ 过程组恒显示「已完成 · N 项」（`process-group.tsx:702-709`），官方「已停止」徽章也不亮。且组标题把工具数和推理段数混算成 `N 项`，工具次数变量 `count` 算了没用。
  - 底部固定有官方英文 `"Deep diving..."` shimmer（`ui-conversation:5606-5615`）与过程组中文「思考中…」重复；`ui-tool` 内部硬编码英文 `Bash`/`Tool call`/`IN`/`OUT`/`Inspect`。
  - 后端已有 `session.turnTiming`（`methods.ts:701`）与 `session.regenerate`/`session.rollbackToMessage`（`:692,702-705`），前端零消费/零调用；官方 `StatsLine` 与上下文环需要的 `sessionStats`/`tokenUsage`/`contextPressure`/`contextBreakdown` 四个投影后端从不发布。
  - 非异常中止（收到 `finish{aborted}`）时只写 `record.messages` 不进 `llmMessages`（`sessions.ts:2594-2606`），下一轮模型看不到用户刚看到的半截回复。
- **方案**：后端 abort 写 `interrupted: true` 并把 `partialText` 落进 `llmMessages`；过程组标题区分「已中断 / 已完成」、显示「X 个工具 · 模型 Ys / 工具 Zs」与逐工具耗时；CSS 隐藏冗余的官方 `.Md3f7G_turnStatus` shimmer；给 `turn-error` 包装一层加「重试本轮」（`session.regenerate`）与「回滚到此」按钮；后端在 `turn/end` 发布四个统计投影。

#### P1-5 交付物缓存全局误清与跨轮次漂移
- **现状**：`src/features/preview/plugin.ts:53-65` 在 `conversationEvents.update()`（fold 纯函数）里执行副作用 `invalidateProduced()` 且不带 `sessionId` → 任何会话任何 `turn/end`（含历史回放）都清空**所有会话**的产出缓存；`DeliverableCard` 不订阅缓存版本（`deliverable-card.tsx:48-65`），缓存清了界面不重扫；首次扫描不带 `limit` 拉全量历史含所有 token chunk；`produced.ts:168-232` 用会话级 `modeOf` 与 `latestTurns` 判定历史轮次 → **后面某轮产出一个 docx，会把之前所有轮次的代码/图片卡片隐藏掉**。
- **方案**：最佳做法是后端在写文件工具成功时直接把交付物清单写进该轮 `turn/end` 数据或 Turn 投影（前端零 RPC 零历史扫描同步可得）；过渡期把失效改为按 `sessionId` 精准作废 + `useSyncExternalStore` 订阅；每轮交付物只由本轮自身产出类型决定，不被后续轮次改写。

#### P1-6 外观设置失效与暗色模式被启动逻辑破坏
- **现状**：`src/features/chat/appearance.tsx:28-32` 的 `read()` 漏返回 `theme`，`applyAppearance` 因 `value.theme === undefined` 走到 `removeAttribute('data-ds-dark-theme')`（`44-46`），在启动时（`ChatDomain.tsx:148-150`）**抹掉官方主题服务刚设好的暗色标记**（官方暗色 token 全挂在 `body[data-ds-dark-theme]` 下）；`AppearanceSection` 的 `applyTheme` 对 `'light'` 也 `removeAttribute`（暗色系统下选「亮色」仍暗）；`AppearanceSection` 在 `src/` 中**没有任何 import/注册点，是死代码**；`--wx-density` 无任何 CSS 消费点，`--wx-text-base` 只 set 不读，`--wx-code-font` 不接官方代码块字体变量。
- **方案**：明暗交给官方 `ctx.theme`；把 `AppearanceSection` 正式接入设置分区并复用 `read()`；字号桥接到 `--dsw-font-markdown-base` 等官方 token（用 `calc` 缩放），代码字体写到 `--ds-font-family-code`，密度真正写进 `wexora-tune.css` 的间距规则。

#### P1-7 `host.openPath` 空实现导致「在应用中打开」全失效
- 如 0.3 节所述，把后端 `'host.openPath'`（`methods.ts:265`）接到真实的系统打开能力（后端 `child_process` 调系统 opener，或转发 Electron `shell.openPath` IPC），并为文件卡片补「在资源管理器中显示」（`shell.showItemInFolder`）和卡片本体复制路径按钮。

### 2.3 P2 —— 富媒体、代码块与交互体验增强

| 编号 | 优化点 | 现状证据 | 建议方案 |
|---|---|---|---|
| P2-1 | **Mermaid / SVG / ECharts 图表渲染** | `mermaid` 未装，`renderCode` 只认 `math`；` ```svg ` 只显示代码 | 在自绘 Markdown 包装层对 `mermaid`/`svg`/`echarts` fence 提供「代码 / 预览」切换：Mermaid 动态 import 且 `securityLevel: 'strict'`；SVG 用沙箱 `srcDoc` 渲染并支持导出 `.svg`；ECharts 显式声明进根 `package.json`（当前是 `pptx-preview` 间接依赖）并支持导出 PNG |
| P2-2 | **代码块行号、行高亮、横滚/折行切换与「应用/运行」** | `CodeBlock`（`primitives:4990-5035`）无行号/应用按钮；Shiki 不支持 `diff` | 自绘代码块容器：CSS counter 行号 + `{1,3-5}` 行高亮；Shiki 懒加载表补 `diff`；代码块工具栏加「在右栏预览打开」（`html`/`svg`）与「在终端运行」（对 shell 命令先填入右栏终端待用户确认，不裸执行）；「复制为纯文本 / Markdown」用已有的 `extractMarkdownPlainText`（`primitives:5900`） |
| P2-3 | **真 Diff 组件（交错 hunk、行号、并排/统一、行级评论）** | 官方 `DiffBlock` 是 `-` 行全画完再画 `+` 行、无行号无并排；自绘是单色 `<pre>`；`diff@9.0.0`（jsdiff）只在轨迹页用 | 引入 `react-diff-view` 或基于 `diff` 自研统一 Diff 组件（支持 `+N/-M` 徽标、未变更段折叠、unified/split 切换）；进一步加 **Codex/Claude Code 式行级 `+` 批注**，汇总「Address inline comments」发回会话 |
| P2-4 | **可排序/可导出表格与图片灯箱增强** | GFM 表格、CSV（`FilePreview.tsx:439-540`）、XLSX 预览均无排序/导出；图片灯箱只有关闭按钮 | 抽一个共享表格工具栏（点击表头排序、复制为 Markdown/CSV、导出 CSV，CSV 预览修正 `<th>` 表头与 2000 行分页）；图片灯箱加「下载 / 复制图片 / 在资源管理器中显示」 |
| P2-5 | **相对文件链接、脚注跳转与远程图片防内网探测** | 相对链接 `new URL` 失败变纯文本；脚注无锚点且多消息 `id` 重复（`primitives:5427-5462`）；任意 http(s) 远程图自动 `<img>` 加载可被提示词注入用来探测 `127.0.0.1`/内网 | 相对路径经 workspace cwd 解析后走 `openFile` 在右栏打开；脚注用包装容器唯一前缀 + 事件代理跳转（加 `scroll-margin-top`）；远程图片默认拦截私网/localhost 字面 IP，并提供「点击加载外部图片」确认 |
| P2-6 | **滚动体验细节** | 非吸底无新消息计数；回底无 smooth；刷新丢滚动位置；无自动加载更早 | 在回底按钮叠加「N 条新消息」badge；用户点击回底用 `scrollTo({ behavior: 'smooth' })`（程序吸底仍瞬时）；滚动锚点同步 `sessionStorage`；顶部 600px `IntersectionObserver` 自动触发 `loadOlder`（依赖 P0-2 修好） |
| P2-7 | **无障碍、嵌套点击与窄窗口适配、脆弱 CSS** | `DisclosureRow` `div[role=button]` 内嵌文件 `<button>` 且未 `stopPropagation`（点文件路径会连带折叠卡片）；消息流无 `role="log"`；过程组固定左缩进 42px；`wexora-tune.css:539-547` 用 `[class*='AssistantMarkdown']`（官方实际是 hash_key 类名）永不命中，45/563 行硬编码构建哈希 | 文件按钮移出折叠行热区或补 `stopPropagation()`；对话容器补 `role="log"` 与「上一条/下一条用户消息」快捷键（`Alt+↑/↓`）；`@container (max-width:520px)` 下缩进降到 12px；清理失效模糊选择器与哈希类名，样式挂自有稳定 className |

### 2.4 依赖卫生提醒

- `src/features/preview/FilePreview.tsx:638` 直接 `await import('jszip')`，但 **`jszip` 未声明在根 `package.json` 里**（靠扁平提升碰巧能编译），严格包管理或提升结构变化会导致构建失败 → 补进根依赖。
- 若要自绘代码块/图表/高亮组件，`shiki`、`katex`、`diff` 目前都只是 dsh 包的传递依赖，建议显式提升为直接依赖。

---

## 3. 对话交互与 Agent 工作台能力盘点（Wexora 现状）

> 判定「已具备」需同时满足：bundle 挂载 → RPC 注册 → 返回 shape 匹配客户端 Zod schema → 前端入口可达。Wexora 大量项目卡在中间某一环。

### 3.1 已具备且有真实闭环的能力（可继续保持的底子）

- **会话基础管理**：侧栏按工作区分组/拖拽/重命名/自动标题/归档；官方侧栏搜索已接后端 `session.search`（标题 + 消息正文片段，`sessions.ts:638-661`）；历史分片 JSON 原子落盘与重启恢复。
- **模型与权限基础**：12 家内置供应商 + 自定义 Provider 编辑器（`server/src/llm/catalog.ts:91-188`），模型选择器与 `reasoningEffort` 可用；自绘三档访问模式 chip（只读 / 工作区写 / 完全权限，`src/features/chat/access-mode.tsx:71-200`）可用。
- **审批、计划与 TODO 闭环**：工具执行前 `dryRun` 生成风险与 diff，聊天内审批卡 + `/api/respond` 回执闭环（`server/src/index.ts:3218-3255`、`plans.ts:640-775`）；后端 Plan mode 硬门禁（`toolPermissions.ts:517-530` 拒绝 write/exec）与对话内提案问答卡可用；`todo_write` 推送 `todos` 投影，实时 `TodoDock` 能显示。
- **子智能体与后台任务后端**：模型可自主调用 `task`（worktree 隔离、token 配额、`.wexora/agents` 定义）、`task_parallel`、`orchestrate`、`list_agents`、`send_message`、`interrupt_agent`（`server/src/index.ts:823-1343`）；子智能体 RPC `subagent.list/history/prompt/interrupt` 形状对齐；`job_start` 后台任务与右栏 `JobsPanel`（`src/features/preview/ToolsTab.tsx:48-139`）可用。
- **终端与 Git 安全网**：模型侧持久 PTY `run_interactive`；用户侧右栏 `node-pty` + xterm.js 真终端（`src/features/preview/TerminalTab.tsx`）；`apply_patch` 跨文件原子补丁与失败回滚；回合前自动 git 快照 + `GitTab` 查看 status/diff/log。
- **右侧面板与办公预览**：文件树、docx/xlsx/pptx/PDF/图片/音视频/文本/HTML 预览（`OfficePreview.tsx`、`FilePreview.tsx`）、交付物文件卡、右栏多标签/分屏/拖拽调宽/全屏、内嵌浏览器（带 XFO 检测与反代兜底，`BrowserTab.tsx`）。
- **扩展生态**：MCP（stdio / Streamable HTTP / SSE、OAuth 全流程、elicitation/sampling、env 白名单）+ Skills（CRUD/版本回滚/市场/`allowed-tools` 约束）+ Agent 预设 Studio（版本治理、eval、灰度、发布门禁）。**这是相对 Kimi Work 部分能力不弱、相对 Qoder 有差异化定制深度的部分**。
- **其他**：模板坞（PPT/Word/Excel 提示词模板）、系统提示音（回合结束）与基础快捷键（Ctrl+K 命令面板、Ctrl+Alt+B 右栏、Ctrl+Alt+F 专注模式等）。

### 3.2 半成品 / 断链能力速查（除渲染 P0 外的高价值项）

| 能力 | 半成品现状 | 关键断点证据 |
|---|---|---|
| **会话分叉 Fork** | 侧栏 fork 克隆 `llmMessages` 但**清空 `events`、seq 置 0** → 新分支界面空白、模型却记得全部历史；`forkAt` 保留事件却**不截断 `record.messages`** → 导出混入分叉后消息 | `sessions.ts:765-796,1610-1641` |
| **编辑重发 / 重新生成** | 后端只截 `llmMessages` 不截 `messages`/`events`，且只认最后一条 user 消息；`regenerate` 清空 `historySummary`；前端 0 调用 | `sessions.ts:1583-1607,1829-1853` |
| **会话回滚 / Checkpoint** | checkpoint 只存对话不存文件；`rollback` 保留旧事件流（重放后旧对话仍在 UI）；自动 git 快照每会话**同一个 ref 覆盖**只能回最近一次 | `sessions.ts:1373-1410`、`server/src/index.ts:3198-3211` |
| **归档 / 删除 / 置顶** | 无 unarchive RPC 与归档箱，归档后搜不到；无 `session.delete/remove` 路由和删除 UI（`sessions.remove()` 孤立在 service 层）；`pin/star/tag` RPC 存在但 `summary()` 不返回、UI 无入口 | `methods.ts:454-465`、`workspace.ts:178-186`、`sessions.ts:571-590,1875-1902` |
| **斜杠命令 `/`** | 官方 `ui-commands` 走 `commands/list` 与 `commands/execute`（Typert 斜杠端点），后端**未注册** → 目录加载 failed，连累菜单里 `/model` 都出不来；`/compact`、`/plan` 全不可用；后端 `session.prompt` 也无 slash 解析 | `dsh-client-ui-commands/lib/client.js`、`server/src/server.ts:480-483` |
| **`@` 文件/上下文提及** | `fileReferences/list` 与 `sessionReferenceResolver/candidates` 后端未注册（客户端吞错为 `[]`），`@` 菜单只有运行中子智能体纯文本名字；后端不会把 `@path` 展开为文件内容 | `dsh-client-ui-reference/lib/client.js` |
| **上下文用量与 `/compact`** | ✅ **入口与投影已通（2026-12-25）**：四路投影 `contextPressure` / `contextBreakdown` / `tokenUsage` / `sessionStats` 已发布，官方 `ContextMeter` 占用环正常点亮；`/compact` 已由 `chatProtocol.ts` 的 `commands/list` + `commands/execute` 支持；composer 工具行新增上下文明细弹层（四类分项构成 + 自动压缩线说明 + 一键压缩按钮调 `session.compact`）；compact 前自动打检查点、压缩后用量估算保留 system/tools 基数；运行中调用改抛白名单 `agent-busy`（中文提示不被 ZodError 吞掉）。注：X-1 摘要落库 / 12,000 字截断等深层压缩治理不在本次范围 | `sessions.ts`、`chatProtocol.ts`、`src/features/chat/context-compact.tsx` |
| **队列与 Steer** | ✅ **B1 已完成（2026-12-25）**：steer 不再 abort 当前回合。运行中 `Ctrl+Enter`（`mode:'steer'`）与队列项「插话发送」进入插话缓冲，在当前批次全部 `tool result` 回灌后、下一次模型请求前注入（不打断正在执行的命令，支持图片与附件，`@引用` 一并展开）；空草稿 `Ctrl+Enter` 批量插话同样走非阻塞缓冲；用户主动停止时未注入插话自动转回普通队列不丢失；复用官方 `placement:'steering'` 气泡无缝交接 | `sessions.ts`（`pendingSteers` / `drainPendingSteers` / `queueSteer`）、`server/tests/steer-queue.test.ts` |
| **审批粒度与 Diff 审阅** | 聊天卡仅「允许一次 / 拒绝」；「总是允许」藏在 `ApprovalsTab` 且**本次仍需再批一次**；不支持修改参数后批准；无单文件/单 hunk 接受或拒绝；无回合变更汇总审阅面板 | `ApprovalsTab.tsx:91-124`、`plans.ts:644-659` |
| **Plan / Goal / 权限预设官方条** | `ui-plan` 读 `{active, pending}` 但后端发 `{proposal, items}`，退出调 `/plan off` 又断链；`ui-goal` 调复数 `goals/edit` 而后端只有单数 `goal.edit` → `unknown-method`；`ui-permission-presets` 缺 `permissions` 投影 | `plans.ts:233-242`、`methods.ts` 与 `dsh-api-remotes` 对照 |
| **TODO 持久化展示** | `session.history` 响应不带 `projections` 种子块 → 刷新后 TODO 条变空；每个新回合 `clearOnTurnStart` 清空；注意 `TodoItem` 只有 `content/status`，`phase/dependsOn/human-checkpoint` 属于 `PlanItem` 不是 `todo_write`（修正 `OPTIMIZATION-POINTS` 张冠李戴） | `sessions.ts:720-736`、`todos.ts:54-57,348-355` |
| **子智能体呈现与停止联动** | ✅ **委派卡与统一停止已落地（2026-12-25）**：`task`/`task_parallel`/`orchestrate` 已注册专属 `SubagentToolCard`（保留官方行头，展开显示角色/状态/模型/token/耗时、实时 `assistant/chunk` 进度与结论、单停/整组停、点角色跳子会话）；父回合 AbortSignal 经 ALS 自动传入 `runAndWait`，信号量排队可取消，父 `cancel()` 经 `cancelDescendants` 连后台/孙级子会话一并取消；父子调用归属新增持久化 `parentToolCallId` / `role` / `model`。**仍未做**：子会话 `origin` 写回 `SessionRecord`、继承父上下文的 `subagent_fork` | `subagents.ts`、`toolPermissions.ts`（ALS callId）、`server/src/index.ts`（`onCancel`）、`src/features/chat/tool-cards.tsx`、`server/tests/subagent-unified-stop.test.ts` |
| **后台任务与命令实时性** | 官方页头任务按钮读 `session/jobs` 帧，后端从不发送 → 永不显示（只能去右栏找）；`run_command` 只在结束后一次性发结果，聊天里看不到 stdout 逐行滚动；右栏 `JobsPanel` 输出需手动拉取不流式 | `ToolsTab.tsx:55-76`、`server/src` 搜 `session/jobs` 0 命中 |
| **采样参数与 token 计量** | `temperature` 在 schema 里校验但**执行器从不读取发送**；OpenAI payload 不发 `max_tokens`；Anthropic/Ollama 流式不回传 usage；上下文窗口只查内置目录忽略自定义模型 `contextWindow` | `agentPresetSchema.ts:31,220-223`、`executor.ts:286-330,632-735`、`sessions.ts:1126,2236` |
| **命令面板 / 多标签 / 分屏** | 命令面板无方向键选择（Enter 永远执行第一个）、「关于」是死命令、不能深链 Agent 页 16 个具体 tab；多标签无 `Ctrl+T`（被开浏览器占用）和拖拽排序、越点越多；右栏分屏关闭后 `secondaryId` 悬空退化为指南页、跨会话复用标签路径错；**对话不能双会话并排** | `command-palette.tsx:298-312`、`session-tabs.tsx:92-108`、`right-panel-store.ts:253-261,342-352` |
| **插件市场 / Hooks / 自定义工具** | 插件市场已于 2026-12-24 **主动移除**（`AGENT-OPTIMIZATION-VS-DSH.md:8-10` 声明，注意该文档后文仍把已删插件能力标 ✅，自相矛盾）；~~Claude Code 式生命周期 Hooks（PreToolUse/PostToolUse 等）不存在~~（✅ PreToolUse/PostToolUse 已于 2026-12-25 落地，仅 `Stop` 钩子未做，见下文 Hooks 小节）；~~`customTool.*` 有 RPC 但无 UI、需重启才热生效，且绕过审批/只读/Plan 门禁（T-10）~~（2026-12-25 复核为**过时结论**：T-10 凭据 `$ref` 加密与审批/只读门禁早已在代码中落地并经官方脚本 15/15 验证；本轮补上了真实残余缺口：URL 参数插值、请求体二次编码修复与完整管理 UI——列表/删除/试跑，见下文自定义工具小节）；`toolMacro.*` 有 RPC 但前后端模型面均摸不到 | `toolPermissions.ts:470-476`、`customTools.ts:172-180`、`methods/tools.ts:399-468` |
| **沙箱与 Windows 安全** | Windows 沙箱只有 Job Object（进程树 containment），无文件系统/网络 OS 级隔离；helper 缺失 **fail-open** 回退普通 `spawn`；预设 `sandbox/writeScope/network` 是死配置；`PLAN_MODE` 存内存重启即失效 | `server/src/sandbox/helper.ts:43-55`、`toolPermissions.ts:517-530` |

### 3.3 完全缺失的能力（前端后端均无闭环）

- 语音输入（ASR，`MediaRecorder`/`getUserMedia`/whisper 0 命中；`tts.ts` 是 TTS 服务且对话里也没接朗读按钮）。
- 引用回复（选中一段文字 quote reply）、消息级 Pin、TTS 朗读、分享长图导出、HTML/PDF 导出 UI。
- 非图片文件附件进模型上下文（官方 `ui-attachment` 仅支持图片，PDF/文本附件不能作为多模态或文档块直接附加）。
- ~~Claude Code 式 Hooks~~（PreToolUse/PostToolUse 已于 2026-12-25 落地，`Stop` 钩子未做）、~~自定义 `.md` 斜杠命令目录~~（已于 2026-12-25 落地）、A2A 远程智能体正常通信（当前发裸 JSON 对信封接口，会把 `bad-request` 判成 `ok:true` 假成功，C-1）。

---

## 4. 对标竞品：Kimi Work / 全新 TRAE / 全新 Qoder 缺失能力对照

### 4.1 对话渲染与消息交互对照矩阵

图例：✅ 已具备可用闭环；⚠️ 有实现但有断点/部分支持（见第 2、3 节证据）；❌ 缺失。

| 能力项 | Wexora 现状 | Kimi Work (3.2.x) | 全新 TRAE（Agent 模式 / SOLO） | 全新 Qoder 桌面版 | 行业标杆亮点（Claude / Codex / WorkBuddy） |
|---|:---:|:---:|:---:|:---:|---|
| **结论优先 + 过程折叠 + 视图档位** | ✅ 已实现「简洁 / 含思考 / 完整过程」三档分段切换并持久化（2026-12-25，默认简洁），修复只留 `at(-1)` 丢结论前段的问题；快捷键切换未加 | ✅ 过程默认折叠只显最终回复，设置可配是否展示过程；媒体折叠进工具组 | ✅ SOLO 节点自动折叠并生成摘要，可展开 | ✅ To-dos + 任务监控面板分层展示 | Claude Code 三档视图 Normal / Thinking / Verbose，`Ctrl+O` 切换 |
| **工具结果特化卡片** | ⚠️ 官方组件在，但被改名/缺 `resultView.card` 打成 `IN/OUT` 文本 | ✅ 工具卡、媒体卡、交付物卡 | ✅ 终端/文档/浏览器/变更分栏工具面板，支持「实时跟随模式」 | ✅ 命令卡显示输出与耗时 | WorkBuddy：MCP 连接进度临时卡 `x/y`，完成后自动消失不污染历史 |
| **内联 Diff 与行级审阅** | ✅ 自绘真 Diff（交错/并排、双行号、`+A/-D`、折叠未变段）+ 回合末「本轮变更」卡 + 右栏「变更审阅」页（单轮/累计净变更切换）+ 跨文件行级批注汇总发回会话 + 文件级接受/撤销（2026-12-25 补齐汇总与持久化）；未做 hunk 级独立 Stage 与智能体代码审查档 | ✅ Diff 摘要卡片逐行查看并一键回滚 | ✅「查看变更」按文件列表 + Diff + 自动接受/代码审查三档 + 智能体审查（Beta） | ✅ Review 面板：Last turn / Unstaged / Staged / Branch 等六种来源，Split/Stacked 视图 | Codex：diff / 文件 / hunk 三级 Stage & Revert + **行级 `+` 评论**；Claude Code 行批注批量回传 |
| **消息复制 / 编辑重发 / 重试** | ❌ 助手复制被遮蔽；编辑重发后端截断错误；错误卡无重试 | ✅ 消息编辑重发、对话内搜索、长会话消息导航 | ✅ 任务执行中支持消息复制/删除/回退 | ✅ Edit and resend 移除后续回复并按检查点回滚文件 | WorkBuddy 编辑消息提供「不回退产物基于最新版改 / 回退再改」三选 |
| **会话分支 Fork / 侧边聊天** | ✅ 已实现（A3，2026-12-25）：消息行内「在支线聊天继续」经 `session.forkForSideChat` 创建继承前缀上下文的支线会话并在右栏 `chat` 标签打开，官方分叉按钮也可用 | ✅ 任意回合会话分支 + **侧边聊天**（继承原会话上下文，任务进行中也能开） | ✅ 任一节点 Fork Chat 继承前置上下文 + 对话缩略导航 | ✅ Branch task / Side task，拖会话进输入框引用 | Cursor `/side` `/btw` 支线聊天；`@Chats` 选择性引用历史对话 |
| **引用回复 / 局部选中修改** | ❌ 选中文字/组件不能引用回输入框 | ✅ 选中 PPT/Excel/Word/Markdown 内容交给 Kimi 精准修改 | ✅ 编辑器/文档/终端选中内容发送给 AI；网页选中元素发送 AI | ✅ App snapshots、网页选段引用 | WorkBuddy 选中回复文字/表格/组件「添加到对话」并附批注框 |
| **Queue 与 Steer 双通道** | ✅ 已分离（B1）：`Enter` 入队下一轮（QueueDock），`Ctrl+Enter` 插话在当前工具边界注入且不 abort 当前命令 | ✅ 队列支持拖拽重排、编辑、删除、详情预览 | ✅ 支持任务中输入调整方向 | ✅ **Queue（排队）与 Steer（安全边界注入，`Ctrl+Enter`）明确分离** | Claude Code：Enter 排队同回合工具间隙送达，`Ctrl+Enter` Send now，`Up` 取回 |
| **非阻塞澄清提问卡** | ✅ 已实现（B3，2026-12-25）：非 plan-review 提问前台 60s 宽限未答或点「后台作答」即转后台释放模型继续干活，稍后作答自动作为补充用户消息送回会话；支持「跳过全部」非错误跳过；草稿持久到 sessionStorage 切会话/刷新不丢；侧栏 Needs Me 收件箱聚合所有提问与审批 | ✅ 提问功能在运行前确认关键信息 | ✅ 交互式澄清提问 | ✅ 运行中提问时**任务继续跑**、切任务草稿保留、可「Skip all」；**Needs Me 收件箱**汇总 | Cursor Ask questions 等答复时 Agent 继续干活 |
| **权限审批卡丰富度** | ✅ 已实现（B2，2026-12-25）：风险原因说明 + 改参后允许（脱敏密钥合并保护 + 改后重过门禁）+ 三种作用范围「仅本次 / 本会话同类 / 持久总是允许同类」规则（deny 优先）；仍缺 TRAE 式 LLM Guardian 自动审批与企业策略锁 | ✅ 三档权限（默认 / 手动允许 / 全部）；项目 MCP 加载前确认 | ✅ 三档含 **LLM Guardian 自动审批**；危险卡写明破坏性原因；`commandRules` 细粒度规则 | ✅ 三档 Ask every time / Auto approve / Full access，企业可禁用高档；动态 MCP 表单 | Claude Cowork 可对指定高危工具单独设「Always ask」覆盖所有模式；Codex sandbox 与 approval 解耦 |
| **上下文用量与压缩** | ✅ 已实现（见第 5 节第 6 项，2026-12-25）：官方 `ContextMeter` 圆环 + 明细弹层（系统/工具/历史分项占比）+ 一键 `/compact`（`session.compact` 落摘要、回写占用与回滚检查点）；自动压缩摘要已落库 | ✅ 支持 `/compact`、`/fork`、`/goal` | ✅ 每轮底部显示上下文使用率，按钮或超窗口自动压缩 | ✅ 输入框下方百分比 + 点击看 System prompts/Tools/Skills/Messages 分类占比 + Compact | Claude Code context meter 分类占比 + usage ring 套餐额度分开显示 |
| **子智能体过程可视化** | ✅ 专属委派卡（2026-12-25）：`角色` 标题跳子会话、实时状态/模型/token/耗时、流式进度与结论展开（超 280 字折叠）、单个停止与整组停止；父回合停止联动取消全部后代 | ✅ 子 Agent 卡与详情面板展示运行过程，支持最高 300 子 Agent 集群（Swarm） | ✅ Subagent 卡展开/折叠、独立上下文回传摘要；Agent Team 分工（产品/设计/研发/测试） | ✅ 任务监控 Execution activity 汇总子代理/后台/侧边聊天；Agent Team Lead 面板统一审批 | Claude Code `name(desc)` 委派行，`/tasks` 显示模型与 effort，一键停全部后台子代理 |
| **Mermaid / 交互图表 / Widget** | ✅ **对话内富媒体卡已补齐（2026-12-25 强化）**：` ```mermaid `（strict + 无 foreignObject 标签 + DOM 级 SVG 消毒 + 放大模态缩放 + 导出 SVG/PNG + 随明暗换色）、` ```echarts `（零代码执行解析 JSON/对象字面量、安全省略函数回调、暗色主题自动适配、导出 PNG）、` ```html `/`html-preview `（对话流内沙箱预览卡：`sandbox="allow-scripts"` 不透明源 + 严格 CSP 默认禁一切外部网络请求 + 可显式切换外网许可 + 预览/代码/高度/刷新/右栏打开/保存文件）。注：绑定数据源持续刷新的有状态 Widget/看板未做 | ✅ **Widgets 会话内可交互页面**，可绑定任务持续刷新、存入看板或钉到桌面独立窗口 | ✅ 代码流程图、DocView Mermaid、LaTeX，以及 **MCP 插件在对话中渲染交互式 HTML 应用界面** | ✅ 0.4.7 起回复内嵌**交互图表/示意图/界面原型**；`/canvas` 生成可批注画布 | Codex `@Visualize` 交互模拟/图表/地图；Qoder MCP Apps 内联交互 UI |
| **图片/附件体验** | ❌ 图片四断点（P0-4）；非图片附件不进模型 | ✅ 文件/文件夹拖入任意位置添加附件、`@` 引用已上传文件 | ✅ 图片/截图输入、`@` 统一上下文菜单（文件/夹/文档/规则/历史对话/Problems） | ✅ 图片/PDF/Office 附件、拖拽粘贴安装 Skills 与插件 | — |
| **语音输入与多模态输入** | ❌ 无语音输入 | ✅ 全局 Launcher 支持语音输入、截图、自动带入 Finder/资源管理器选中文件 | ✅ 支持语音输入、图片截图 | ✅ App snapshots（前台应用截图+可读文本）、连接另一台电脑工作区引用 | — |

### 4.2 会话、工作流与 Agent 执行管理对照

| 能力域 | Wexora 现状 | Kimi Work | 全新 TRAE | 全新 Qoder 桌面版 | 差距定性 |
|---|---|---|---|---|---|
| **Plan / Spec / Goal 工作流** | ✅ **对话内 Plan 审批卡已升级（2026-12-25）**：可直接编辑 Markdown（保存到 `.wexora/plans/`）、逐行行级批注与「按意见修订」同回合迭代，批准支持「逐步审阅 / 自动执行 / Goal 循环（带最大轮数）」三种真实执行模式；仍存短板：`PLAN_MODE` 重启后内存失效（已有短板） | ✅ **目标模式（Goal）** `/goal` 自主 Loop 最长官方称 24h，人在 Loop 中可随时改状态 | ✅ **Plan**（写 `.trae/documents/` 可手编）、**Spec 三件套**（`spec.md`/`tasks.md`/`checklist.md` 可入版本库）、**Goal** 操作岛台 | ✅ **Plan-driven**（可批注修改，批准时可「Execute in Goal mode」，存 `.qoder/specs`）、**Goal-driven**（可验证验收证据 + 最大轮数上限）、**Forge `/forge`**（SDLC 多阶段子任务：实施/审查/测试自动串联） | Plan 卡的可编辑/批注/选执行模式已对齐 Qoder Plan-driven 主链路；**剩余差距**收窄为 Spec 三件套版本库与 Forge 式多阶段子任务自动流水线 |
| **Checkpoint 回退范围** | ✅ 已支持「仅回对话 / 仅回文件 / 一起回」三选回退（2026-12-25 强化）：对话事件流 + `messages` + `llmMessages` + 归档同步截断，Git 按回合多 ref 快照 `refs/wexora/checkpoints/s-<sid>/t<turn>` 恢复差集，弹窗预览轮次明细、文件与产物影响并带 seq 一致性校验；非 Git 目录仅支持回对话、shell 外部副作用不可撤 | ✅ 文件历史版本管理与恢复 | ✅ 本地快照回退到某轮前；回退/复制/删除任务中可用 | ✅ 区分「文件回滚」与「任务检查点回滚」，Undo a round of file changes 保留对话只回文件；明示 shell 外部副作用不可撤 | **明显差距**：对话 + 文件 + 产物三者组合回滚未闭环 |
| **Rules 与 Memory** | ⚠️→✅ **体系已接通并补齐编辑器与开关（2026-12-25，原行描述过时已修正）**：底层其实早已落地 `instructionFiles.ts`（`~/.wexora/AGENTS.md` + 项目根到 cwd 的 `WEXORA.md`/`AGENTS.md`/`AGENTS.local.md` 48KB 预算链 + 嵌套发现 + digest 热加载）与 `MemoryService`（33 个 RPC、global/workspace/session 三作用域、关键词+哈希向量混合检索、`memoryPrompt` 每轮注入、回合末启发式 `memoryExtract`）及「智能体」页 `MemoryTab`（增删改查/搜索/注入预览）。**本轮补齐真缺口**：① `.wexora/rules/*.md` 模块规则三种生效方式（`always` 始终全文注入 / `specificFiles` 按 glob 匹配当前提示文件路径全文注入 / `model` 模型按需只注入描述+路径索引，兼容 `alwaysApply: true/false` frontmatter），接入 `readProjectPrompt` 共用 10k token 预算并纳入 digest 变更通知；② 新增 `RulesTab` 规则编辑器（链文件/用户全局规则/模块规则列表、描述/生效方式/glob/正文编辑、试匹配文件路径实时显示「当前命中」、实际注入预览、保存即落盘下轮生效、路径越界与非法文件名严格拦截），注册 3 个新 RPC `rules.overview`/`rules.saveFile`/`rules.deleteRule`；③ Memory 顶部新增持久化开关卡片（`wexora-memory` 命名空间：`injectEnabled` 注入开关、`autoExtractEnabled` 自动提炼开关，重启保留；关闭注入不影响称呼设置），并修掉自动提炼全塞 `global` 污染所有项目的问题（个人偏好归全局、项目约定按 `record.workspaceId` 存工作区，保证 `inScope` 能召回）；④ 命令面板新增「规则管理」「记忆管理」直达命令（`openPage('agent', { tab })` + 序号化 tab 请求深链直达对应标签）。⑤ 可选 LLM 语义提炼（同日追加）：`wexora-memory` 增 `autoExtractMode`（默认 `heuristic` 零模型消耗，切到 `llm` 后回合末后台异步调用当前会话模型做语义提炼，带已有记忆列表去重、30s 超时与单会话防重入，失败只记日志不影响回合），UI 下拉与总开关联动禁用。仍缺：云端同步 Memory | ✅ 项目级偏好要求写入摘要面板；技能渐进式披露 | ✅ 全局/项目 Rules（`.trae/rules/` 4 种生效方式，兼容 `AGENTS.md`/`CLAUDE.md`）+ 全局/项目 **Memory** 自动捕捉 | ✅ 全局/项目 **Memory**（可开关、云端同步可选）+ Rules（4 类：`@rule`、Model Decision、Always、Specific Files，兼容 `AGENTS.md`） | 规则文件体系（含 3 种核心生效方式与编辑器）、可开关分层 Memory 与可选 LLM 语义提炼已追平；剩余差距主要为云端 Memory 同步 |
| **仓库知识（Repo Wiki）** | ❌ 有 `codeIndex.ts` 语义检索工具，但无结构化仓库知识库 | ❌ 无对应 Repo Wiki 主打概念 | ✅ 代码库索引与文档引用（`#Doc` 文档集） | ✅ **Repo Wiki**：生成架构/模块/业务流程文档 + **知识卡片**（规约 Spec、技术栈）+ Citation 开关 + commit diff 增量更新 + 团队 Git 共享 `.qoder/repowiki` + 本地运行不上传全库 | **Qoder 差异化强项**，Wexora 可基于 `codeIndex` 演进 |
| **云端 / 远程执行与跨端接续** | ⚠️ 仅本地执行 + 多窗口（多窗口 `mainWindow` 单例有 bug）；A2A 协议断链 | ✅ **手机远程控制桌面端**（远程审批、传附件、预览 Office/HTML） | ✅ **本地/云端沙箱任务接续 Handoff**、Git Worktree 并行、Remote SSH/WSL、移动端跨设备派发（设备离线自动切云端） | ✅ Local / Worktree / SSH / WSL / **局域网或同账号配对另一台电脑** / **Cloud tasks** 六种执行位置 | **明显差距**：无远程沙箱执行与手机/跨端审批（可先做 Web 只读+审批 H5） |
| **定时与自动化任务** | ✅ 有 Bots / 触发器（文件/cron/webhook 工作流，`triggers.ts`）与 Hooks 概念外的工作流自动化 | ✅ 「任务中心」统一管理对话任务、小组件任务与定时任务；本地任务需应用开启且明示不补跑 | ✅ 自动化定时任务与模板库、Agent Flow 云端持续运行与飞书派发 | ✅ **Automations**：本地或云端、独立任务/合并任务两种输出、无人值守执行授权（免常规弹窗）、防休眠开关、Run history 分组核验 | Wexora 后端触发器不弱，**缺对话侧统一任务中心入口与无人值守授权模式** |
| **Office 在线编辑与版本** | ⚠️ 右栏 Office/PDF **只读**预览（`.doc/.xls/.ppt` 旧格式不支持） | ✅ **DOCX 在线编辑与自动保存**（修订处理+历史版本恢复）、内置 **PPT 编辑器**（默认交付 PPTX）、Office 历史版本（3.2.14）、PDF 目录/页码跳转与**引用高亮定位** | ✅ 文档初稿预览可改可选中发 AI；产物空间统一管理 | ✅ PPTX 内置编辑器（元素标注改稿）、PDF Editor、手动预览编辑保存 +「手动编辑先保存再让 Agent 改」同步提示 | **明显差距**：Wexora 只能看不能改，无批注定位回传 |
| **右侧浏览器与设计反馈闭环** | ⚠️ **局部批注、文字直改、圈画涂鸦与 Console 日志闭环（2026-12-25）**：内嵌浏览器工具行含「选取元素」（跨源 iframe 内 hover 高亮框 + 连续多选编号标记 + 捕获选择器/文本/outerHTML/计算样式/尺寸，Esc 或「完成批注」弹窗）、「文字直改」（点纯文本叶子元素原地弹编辑框改 `textContent` 实时预览，拦截链接跳转/表单提交，绿色虚线标记已改项，支持撤销全部/恢复原文，弹窗核对原文案→新文案后生成落源码与 i18n 词条修改指令）、「截图批注」（页面拖拽框选 + 像素级裁剪截图 + **圈画涂鸦编辑器**：画笔/箭头/方框三工具、四色笔刷、撤销/清空，矢量笔迹按原图 0..1 归一化坐标重绘合成进高清 PNG 作为图片附件发送，提示词自动附笔数与重点位置说明）与「Console 日志」（注入页面内 hook 抓取 `console.error`/`console.warn`、未捕获异常、Promise rejection 与资源加载失败，工具行红色错误数徽标 + 底部内联日志抽屉支持全部/仅错误筛选、相邻同文本 `×N` 合并、2s 轮询、补充说明输入，可勾选「附已选元素」连同选择器一起格式化回填）。四者均可「填入输入框」或「填入并发送」到真实 Composer（文字走 `inputActions.setDraft` 追加、图片经 `createDraftImages` + `addImages` 作为图片附件进入草稿）。仍缺：Sites 独立 Design 画布属性面板、PiP 画中画、一键部署 | ✅ 内置 Agent 浏览器标签页绑定会话（可点/输/滚），macOS 可导入 Chrome Cookie；**截图批注（3.1.6）与网页批注引用回对话（3.2.14）** | ✅ 浏览器工具面板：**选择元素发给 AI 修改**、静态文字单击直接编辑、查看 Error/Warning 日志发 AI、一键部署、PiP 画中画 | ✅ Sites **Design 设计画布**（双击文本/属性直接改草稿，或圈选/标注/绘图让 AI 改） | 选元素/文字直改/截图圈画/Console 错误发 AI 主链路已追平 Qoder 浏览器面板并补齐圈画涂鸦；剩余差距为独立 Design 画布属性面板、PiP 与一键部署 |
| **一键部署与产物托管** | ❌ 无网站部署与线上站点管理 | ⚠️ 有网站部署插件与 Cloudflare 插件（具体规格官方未完整展开） | ✅ **一键部署插件**（静态站 + 无数据库 Node 全栈）：访问权限控制、PV/流量/QPS 观测、暂停/恢复、**部署历史**、服务日志、返回原对话继续改 | ✅ **Sites**：预览草稿与线上版本分离（需再点 Publish）、访问权限（自己/受邀/组织/公开）、PV/UV 分析、暂停恢复、部署历史；Canvas 组织内发布 | **明显差距**（可借助 Cloudflare/Vercel MCP 或平台 API 插件补齐） |
| **Skills / 扩展与录制** | ✅ Skills CRUD/市场/`allowed-tools`、MCP OAuth、Agent 预设 Studio；❌ 插件市场已主动移除；无 Hooks | ✅ **技能录制**（macOS 录屏+鼠标键盘操作自动生成技能）、插件含 Skills/MCP/Agents/Hooks/Commands/System Prompt、行业套件一键装、Plugin Builder | ✅ 插件市场（打包 MCP+Skill，可单独开关子组件）、Hooks Shell 生命周期钩子、`.trae/commands/` 自定义斜杠命令、Subagent Markdown+YAML | ✅ Plugin Creator 对话式打包、**Hooks**、MCP Apps 内联 UI、CodeMode V2 按需加载 MCP 工具节省上下文 | Wexora 的 MCP/Skills/预设治理是长板；短板是 **Hooks、自定义斜杠命令、插件包格式与插件市场决策** |

### 4.3 Wexora 已经做得比部分对标产品好的地方（不应妄自菲薄）

在制定追赶路线时，以下已有资产值得保留并放大，不要为了对标而推倒：

1. **多模型自由度**：12 家供应商 + 7 种推理协议 + 自定义 OpenAI/Anthropic 兼容 Provider，比 Kimi Work（绑定自家 Kimi 模型）和 QoderWork 更开放；TRAE/Qoder 企业级自定义规则较多，但 Wexora 的模型路由与成本治理面板是优势方向（需先修第 3.2 节提到的 usage/缓存计费 bug）。
2. **Agent 预设治理深度**：预设版本历史/回滚/eval 套件/灰度与遥测/发布门禁（`PresetsTab`），在同类产品里属于较超前的工程化能力。
3. **MCP 协议完整度**：同时支持 stdio / Streamable HTTP / SSE、三种 OAuth 流程、elicitation 与 sampling、env 白名单（T-3 已修复，比旧审查文档记录的安全）。
4. **右侧面板基础**：真 `node-pty` 终端 + Office（docx/xlsx/pptx）/PDF 多格式本地预览 + 浏览器反代绕过 XFO，已经把「工作台」骨架搭起来了，差的主要是**可编辑、可批注、与对话双向联动**。

---

## 5. 现代 Agent 工作台最佳实践 → Wexora 落地映射

下面把竞品已验证的 12 条体验最佳实践映射为 Wexora 的具体落地方案（标明哪些后端已就绪）：

| # | 最佳实践（竞品标杆） | Wexora 落地方案 | 现成基础 / 需补工作 |
|---|---|---|---|
| 1 | **结论优先 + Normal/Thinking/Verbose 三档视图**（Claude Code、Kimi Work） | 过程组保留现有折叠交互，但顶部加三档切换：`简洁（仅结论）` / `含思考` / `完整过程`（默认简洁，设置可持久化）；修复只留 `at(-1)` text 的问题 | ✅ **已实现（2026-12-25）**：纯逻辑与全局偏好 store 独立在 `process-view-utils.ts`（`localStorage` 键 `wexora:process-view-mode`，默认 `concise`，跨标签页 `storage` 事件同步，全组 `useSyncExternalStore` 订阅联动）。三档分段控件 `ViewModeSwitch` 嵌在过程组标题行右侧（官方 `DisclosureRow` 外并列 flex 布局，`stopPropagation` 不干扰行点击折叠，中英双语词条已入 `locales.ts`）：**简洁（Normal）** 回合结束后过程组默认折叠成「已完成 · N 个工具 · 耗时」一行，只铺结论（运行中展开看实时流式进度，结束自动收起）；**含思考（Thinking）** 过程组默认展开，展示思考单行摘要（可点开）与工具行，隐藏历史「进度说明」正文；**完整过程（Verbose）** 思考全文默认全部展开，非末步进度正文也保留并用 `AssistantBlocksView` 做 Markdown 排版（不再裸文本无格式），工具行全展示。每档独立记忆用户手动展开/折叠覆盖（`collapseKey` 带 `viewMode`），切换档位立即应用到全部过程组。**`at(-1)` 丢段修复**：`collectTurnItems` 不再只 splice 一个 `lastTextIndex` 而返回时序全集，`selectGroupItems` 按 `conclusionStepKey`（`findLastStepNodeKey` 求出的末步节点 key）把末步**所有** `text` 块排除出组，`selectReplyBlocks` 在结论区保留末步全部非空 `text` 与 `image` 且保持原始交错顺序（无过程组的纯文本回合同样受益），结论既不丢段也不在组内重复。测试 `src/features/chat/__tests__/process-view-utils.test.ts`（10 用例，全量 **270/270** 通过、`tsc` 零错误、`build:web` 通过、分层与协议检查通过）；Electron 挂载真实 `AssistantGroupView` 实测三档切换、跨组同步、刷新页面持久化（重开后仍为 `verbose`）及两段结论完整保留（`ALL_PASS`）。截图 `docs/screenshots/process-view-{concise,thinking,verbose}.png`。**未做**：Claude Code 式快捷键（如 `Ctrl+O`）循环切档。 |
| 2 | **Diff 变更摘要卡 + 行级批注 + 分级审阅**（Codex、Claude Code、Kimi Work） | 代码修改走 `DiffBlock`/自绘 Diff 组件（红绿交错、行号、`+N/-M`）；回合末尾 `turnTail` chain 挂「本轮变更 N 文件 (+A/-D) → 查看全部」打开右栏 Git 变更页；加行级 `+` 批注汇总发回会话 | ✅ **已实现（2026-12-25，在既有 P2-3 `RichDiffCard` 与 A2 `TurnChangesCard` 基础上补齐缺口而非重建）**：① **跨卡片共享行级批注**：新建 `diff-comment-store.ts`（localStorage `wexora.diffComments.v1` 持久化 + 版本订阅），`RichDiffCard` 由本地 `useState` 切换为共享存储——工具卡、回合末卡、右栏审阅页同文件批注实时同步，折叠或虚拟化卸载不再丢草稿；单卡「发回会话」成功后自动清空该卡批注防重发，同时修复了 `RichDiffCard` 原先只订阅稳定 `reviewKey` 导致跨卡「接受/撤销」标记不刷新的订阅 bug。② **跨文件批注汇总发送**：新增 `ReviewCommentsBar`（可展开逐条删除、附加「补充说明」输入框、一键 `session.prompt` `mode:'queue'` 下一轮排队发出，不打断正在跑的命令），纯函数 `buildAggregatedCommentsPrompt` 按文件分组拼装；发送成功或点「清空」走 `clearSessionComments(sessionId)` 按会话清理（修复了「去重列表只展示 1 份但按 ownerKey 删漏掉另一张卡重复副本、发送后又冒出」的真实边界 bug，单测与 E2E 双重验证）。③ **分级审阅与回合末摘要卡增强**：`TurnChangesCard` 头部新增「已审阅 done/N」进度、「全部标为已审/重置审阅」批量接口（`setReviewMarksBatch` 一次落盘一次通知）与「查看全部」按钮；每个文件行补 `+a -d` 徽标、`已审/已撤` 状态丸和该文件批注数角标；底部内嵌 `ReviewCommentsBar`（收起文件列表后仍保留待发批注入口）。④ **右栏「变更审阅」页**：新增 `RightTabKind: 'changes'`、`RightTab.turn`、`openChangesTab(sessionId, turn)`、`ChangesTab`（`src/features/chat/changes-tab.tsx`），入口含摘要卡「查看全部」（带入当前轮次定位）、开始指南「变更」、更多工具面板；页内支持「单轮」（下拉切换轮次，轮次列表来自 `session.history` 的 `turn/start`）与「累计净变更」（并发拉取最近至多 30 轮 `session.turnChanges` 后用 `mergeTurnChangeFiles` 合并净额——保留最早 `oldText`/最晚 `newText`、自动剔除改回原样的净零文件、规整新增文件 `oldText: null` 使「撤销新建」走删文件分支）。测试 `src/features/chat/__tests__/turn-review-aggregate.test.ts`（5 用例，全量 **275/275 通过**、`tsc` 零错误、分层与协议检查通过、协议数 474 未增、`build:web` 通过）；Electron 端到端实测：卡片点接受后进度变 `1/3`、批注同步进汇总栏、点「查看全部」右栏定位第 2 轮、跨 3 个文件各写 1 条批注汇总显示「3 条批注 · 3 个文件」、带补充说明发出后提示词同时包含 3 个文件路径与全部批注文本且草稿清空零残留、累计净变更切换正常（`ALL_PASS`）。截图 `docs/screenshots/turn-changes-card.png`、`changes-review-panel.png`、`changes-review-dark.png`。**未做**：Codex 式 hunk 级独立 Stage/Revert（当前审阅标记与撤销粒度为单文件/单段 diff）与 Git Staged/Branch 等多来源过滤。 |
| 3 | **Checkpoint 三选回退（只回对话 / 只回文件 / 一起回）**（Claude `/rewind`、WorkBuddy、Qoder） | 在每条用户消息 hover 操作里加「回退到此」：弹确认表列出该点之后的对话轮次、涉及文件与产物版本；后端把 checkpoint 与按回合递增的 git ref（而非覆盖同一 ref）绑定 | ✅ **已实现（2026-12-25 核查 A1 主链路已在运行并补齐剩余缺口与真实 bug）**：用户消息行内已有「回退到此」圆形图标（Portal 进官方 `MessageIconActions`）与 `RollbackModal`，后端 `index.ts` `turnCheckpoint` 在每回合开始前按 `refs/wexora/checkpoints/s-<sid>/t<turn>` 打独立多 ref 快照（保留未提交/未跟踪文件、不动 HEAD/index），`session.rollbackPreview` / `session.rollbackScoped` 支持 `conversation`/`files`/`both` 三选（含文件回退先恢复文件再截断对话，文件恢复失败不半截截断；带 `expectedSessionSeq` 预览后新消息一致性校验；只读权限档位与会话运行中拒绝执行）。**本轮补齐**：① `previewRollback` 新增 `removedTurns`（按 cutoff 之后事件聚合的轮号、时间、首条提问文本）与 `artifacts`（按交付物扩展名筛出的受影响产物清单），纯计算在 `server/src/services/rollback-preview.ts`；② 弹窗新增「将移除的对话轮次」明细列表（选文件模式时隐藏）、「产物影响」专区（三档徽标随所选模式切换：`磁盘保留不动` vs `回退后删除`/`回退后还原`/`回退前版本`）、快照兜底轮次不一致黄色预警（`snapshotTurn !== turn` 时明示会连带还原中间轮文件改动）以及预览/执行冲突后「重新预览」按钮；③ **修 `record.seq` 回退复用旧 seq 的真实 bug**：`truncateRecordAt` 原先令 `record.seq = cutoffSeq`，随后 `emit('session/rollback')` 与后续回合会复用已下发过的旧 seq，导致按 `sinceSeq` 增量拉取的产出扫描与大纲游标漏事件；现保留高水位 seq，回退标记与新回合事件 seq 严格递增，并在回退后重算 `contextUsage` 与重推 4 个用量投影（上下文环立即回落）；④ 弹窗确认成功后主动 `invalidateProduced` + `clearTurnChangesCache` + 广播 `wexora:session-rolled-back`（`OutlineTab` 监听后全量重载，避免增量合并保留已截掉的条目），非 files 模式执行两次 `resyncSession`。**未做**：非 Git 工作区的文件级快照回退（非 Git 禁用文件档并明确提示原因，仍可按工具记录查看 diff）与 shell 外部副作用回滚（弹窗底部已明示）。测试 `server/tests/rollback-scoped-seq.test.ts`（纯函数 + 真实 `SessionService` 集成：seq 高水位严格递增、`sinceSeq` 拿到新回合、Git 快照下三选互不影响）与 `src/features/chat/__tests__/rollback-preview-utils.test.ts`（全量 **282/282 通过**，前后端 `tsc` 零错误，分层与协议 474 个 RPC 未增，`build:web` 通过）；Electron 弹窗实测三种模式切换、产物徽标联动、快照缺失预警与执行 RPC/事件通知（`ALL_PASS`）。截图 `docs/screenshots/rollback-modal-*.png` |
| 4 | **Queue 与 Steer 分离，不打断正在跑的工具**（Qoder、Claude Code、Kimi Work） | 默认 Enter 入队（QueueDock 可拖拽重排/编辑/撤回/带附件）；`Ctrl+Enter` 标记为 Steer，在**当前批次工具执行完、结果回灌后的安全边界**注入当前 turn 上下文（不 abort 正在跑的 shell）；官方 `steering` 气泡带「插话待注入」注脚并在注入时无缝替换为正式用户气泡 | ✅ **已实现（2026-12-25，B1）**：后端 `pendingSteers` 缓冲 + 循环 `step/end` 后边界注入与收尾兜底；前端复用官方 `placement:'steering'` 帧 + `[data-pending-steering]` 注脚 + `conversation.composer.dock` 轻提示；集成测试与截图见 `server/tests/steer-queue.test.ts`、`docs/screenshots/b1-steer-*.png` |
| 5 | **Plan 审批卡可编辑/批注/选执行模式**（Qoder Plan-driven、Claude Code、TRAE Plan） | 把现有 `plan_mode` 提案卡升级为右栏可展开 Markdown 编辑器（可保存 `.wexora/plans/*.md`）+ 内联批注；批准按钮给「逐步审阅执行」「自动执行」「按 Goal 循环执行」 | ✅ **已实现（2026-12-25，内嵌于对话卡内三标签视图）**：`plan_mode` 改发带 `intent: plan-review` + Markdown `detail` 的提问（官方 `PlanReviewPanel` 兼容兜底），专属 `WexoraPlanReviewCard`（`conversation.composer` priority -2）提供 预览 / 编辑 Markdown（Tab 缩进、草稿 sessionStorage 持久化）/ 逐行 `+` 批注 三视图；保存/批准经 `plan.reviewSave` 解析条目写回提案并落盘工作区 `.wexora/plans/<id>.md`；「按意见修订」走合法 `selected:[] + custom` 回执让模型同回合修订重提（提案保持 pending、写门禁不松）；执行模式真生效：stepwise 有写/执行硬门禁（`plan_update` 完成 1 步后拦后续写/执行、跳回合末自动补完与 nudge）+ auto 连续执行 + goal 自动 `goals.create` 驱动 `goalLoop` 多轮续跑（可设轮次上限）。注：`PLAN_MODE` 跨重启持久化未动。测试 `server/tests/plan-review-modes.test.ts`、`src/features/chat/__tests__/plan-review-utils.test.ts`；截图 `docs/screenshots/plan-review-*.png` |
| 6 | **上下文百分比 + 构成分类 + 一键 Compact**（Qoder、Claude Code、TRAE） | 官方 `ContextMeter` 圆环（四投影已接通）+ 旁边明细按钮：弹出系统提示/工具定义/历史摘要/用户输入四类分项、自动压缩线说明与「一键压缩（/compact）」主按钮，压缩后即时回写百分比与分项并提示回滚检查点 | ✅ **已实现（2026-12-25）**：`context-compact.tsx`（`conversation.input.right`）+ `session.compact` 错误码与压缩后 breakdown 修正；截图 `docs/screenshots/context-compact-*.png` |
| 7 | **非阻塞提问 + Needs Me 收件箱**（Qoder、WorkBuddy） | 区分「阻塞性提问（Plan/澄清）」与「后台任务通知」；所有待审批/待提问在侧栏顶部聚合成「待处理 N」红点列表，点击直达对应会话与卡片；提问卡切会话保留答案草稿 | ✅ **已实现（2026-12-25，B3）**：`questions.ts` `askForTool`/`detachTool`/`skip` + `SessionService.deliverExternalAnswer` 投递回路 + `needsMe` RPC + 增强提问卡（草稿 sessionStorage / Skip all / 后台作答）+ 侧栏 `NeedsMeInbox`（跳转高亮卡片、行内跳过/拒绝） |
| 8 | **子智能体委派卡 + 统一停止**（Claude Code `/tasks`、Qoder Agent Team） | 给 `task`/`task_parallel`/`orchestrate` 注册专属 `tool.call.toolview`：显示 `reviewer(安全审查)` 标题、实时状态/模型/token、展开看子智能体进度流与结论，点标题跳子会话；主回合 AbortSignal 传入所有子任务 `runAndWait`；`session/subscribed` 与 `session/jobs` 补发 | ✅ **委派卡与统一停止已实现（2026-12-25）**：官方 `DisclosureRow` 行头 + hairline 分隔子任务列表，运行中每 2s 拉自定义 `subagent.details`；`parentToolCallId` 经 ALS 精确归属多卡不串；统一停止走「工具 signal → `runAndWait`/可取消信号量 → `sessions.cancel` + 父 `onCancel` 调 `cancelDescendants` 兜底」。测试 `server/tests/subagent-unified-stop.test.ts`（另含信号量排队取消、RPC 契约）；截图 `docs/screenshots/subagent-team-*.png`。`subagent_fork` 与 `session/jobs` 补帧仍不在本次范围 |
| 9 | **风险审批分级：原因解释 + 总是允许 + 修改参数**（TRAE Guardian、Claude Cowork） | 审批卡展示中文风险原因与影响面（后端 `dryRun` 已有），按钮加「本会话允许同类（生成命令前缀规则）」与「编辑参数后允许」（后端 `respond` 接受 `modifiedArgs` 覆盖工具入参后重跑 gate 校验）；「总是允许」直接回写规则并放行本次 | ✅ **已实现（B2，2026-12-25，本次复核确认代码与测试均在位）**：`approval-card.tsx`（`tool.call.toolview` / 审批座位自绘卡）提供风险徽标与原因说明、内联 JSON 参数编辑器（`approval-card-utils.ts` `parseArgsDraft` 校验非对象/语法错误）以及三档单选范围 `once`（仅本次）/ `session-similar`（本会话同类，回写会话级权限规则即时生效）/ `always-similar`（持久规则钩子落盘，全局同类工具匹配），按钮文案随编辑态变为「按改后参数允许」。后端 `plans.ts` `respond` 接收 `modifiedArgs` 与 `decisionScope`，`approvalDecision.ts` 负责：① 脱敏保护合并（未改动的掩码密钥字段保留真实值、删掉的字段不保留，防把掩码字符串写回真密钥）；② `sanitizeModifiedArgs` 拒绝非对象/超大数据并剔除 `__proto__`/`constructor`/`prototype` 原型链键；③ 改后参数在 `server/src/index.ts` 工具执行前**重新过 `checkExecutionGate` 门禁**（防改参越权绕过审批）；④ 规则优先级 `deny > 会话 allow > 全局 ask`（`approval-decision.test.ts` 覆盖）。非法 `modifiedArgs` 返回 `bad-response` 且审批保持待处理可重提。测试 `server/tests/approval-decision.test.ts`（7 用例）、`src/features/chat/__tests__/approval-card-utils.test.ts`。**未做**：TRAE 的 LLM Guardian 自动审批档与企业策略锁定（禁止用户切「总是允许」）。 |
| 10 | **右侧 Artifact 局部批注（指哪改哪）**（Codex Annotation、Kimi Work、Qoder Sites） | 在 `BrowserTab` 地址栏加「选取元素」「截图批注」按钮：注入轻量 picker 脚本（经 `browser.evaluate` 或反代注入），捕获选择器、outerHTML、计算样式或框选截图，生成图片+结构化描述塞进 Composer 草稿；给 HTML 预览加 `<base>` 支持相对资源 | ✅ **批注主链路已实现（2026-12-25）**：核实后发现原报告引用的后端 `screenshot.ts` 实为 PowerShell 截主屏、`browser.evaluate` 属独立 CDP 工具 `browser_cdp`，均够不到右栏内嵌 iframe；因此改在壳层新增共享 `shell/src/browserControl.ts`（已编译进 `shell/dist`，preload 暴露 `window.wexora.browserFrameEval` / `captureRegion`，仅允许主窗口自身渲染进程调用且只向直接子 frame 注入）：跨源 iframe 用 `WebFrameMain.executeJavaScript` 跑自包含 picker 再 `postMessage` 回传（前端校验 `event.source === iframe.contentWindow` 与 token）；截图用 `webContents.capturePage(rect)` 精确裁像素。新增 `element-picker.ts`（矩形归一/首尾截断/格式化纯函数）、`composer-draft-bridge.ts` 注册表 + `composer-draft-host.tsx`（挂 `conversation.input.right` 隐形桥，官方 `inputActions.setDraft/addImages/submit` + `conversation.createDraftImages` 把截图作为 PNG File 附件放进草稿）。测试 +8（全量 254/254 通过）；Electron 实测选中 `#buy-btn` 与 `.secondary-btn` 回写草稿、框选 450×74 CSS px 截得 675×111（1.5 DPR）PNG 且像素采样为横幅蓝色、`File` 附件入草稿且前次文字保留。截图 `docs/screenshots/browser-*.png`。注：`RightPanel` HTML 预览的 `<base>` 本地相对资源注入未做；**Console 日志回流已于 2026-12-25 补齐**：新增 `browser-console.ts`（纯函数生成幂等 hook/read/clear 脚本，挂钩 `console.error`/`console.warn` + 捕获 `error` 区分资源加载失败与普通异常 + `unhandledrejection`，环形上限 200 条、相邻同文本合并 `×N`，输出带围栏逃逸防护的 Markdown）与 4 项单测；`BrowserTab` 工具行加「Console 日志」chip（带实时错误数徽标，页面加载/轮询每 2s 自动注入并读取，复用 `browserFrameEval` 无需 CDP debugger 黄条），底部内联 228px 日志抽屉支持全部/仅错误筛选、清空、补充说明、勾选「附已选元素（N）」，`填入输入框` / `填入并发送` 走 `fillComposerDraft` 回填真实草稿并清空已发日志。全量 Vitest 292/292 通过（43 文件），tsc / 分层 / 协议检查通过，`npm run build:web` 成功；Electron 真实内嵌页面端到端验证：跨源 frame 注入捕获 4 类日志（含 `×2` 合并与红色徽标 3）、「仅错误」筛掉 WARN、真实鼠标点击 iframe 内 `#pay-btn` 选取后勾选「附已选元素（1）」连同补充说明以 `mode=draft` 回填且抽屉清空、暗色模式下新报错以 `mode=send` 发送。截图 `docs/screenshots/browser-console-panel.png`、`browser-console-filled.png`、`browser-console-dark.png`。**静态文字直改已于 2026-12-25 补齐**：新增 `text-edit.ts`（只改无 Element 子节点的纯文本叶子元素 `textContent` 保证不破坏子 DOM，原地悬浮编辑框 Enter 保存 / Esc 取消，绿色虚线框标记已改项，同一元素多次编辑始终以首次原文为基准、改回原文自动净零剔除，互斥模式切换，4 项单测）；`BrowserTab` 工具行新增「文字直改」chip、底部浮动工具条（已改计数 / 撤销全部 / 完成直改 / 取消）与完成后摘要条（恢复原文 / 查看并回填），汇总弹窗逐条展示原文案删除线→新文案并支持补充说明，`formatTextEditsMarkdown` 生成明确要求落源码与 i18n 词条（而非只改运行时 DOM）的指令回填 Composer，发送后保留预览文案供对照并清除内部记录。Electron 真实鼠标事件端到端修复并验证了两个真实 bug（`startOrFinishPicking` 闭包依赖缺失导致切换选元素未退出直改，改 `textEditActiveRef` 根治；`stop()` 误删 `__wxTextEditApi` 导致 stop 后 `恢复原文` 与 `release` 空转残留旧记录，改为 `stop` 只卸监听不删 API）；实测 `<a id="pay-btn">` 点击改字 `preventDefault` 不跳转、编辑态撤销全部与停止后摘要条恢复原文均还原 DOM、互斥切换、回填后旧记录零残留（暗色弹窗严格只剩新改的 1 条）。全量 Vitest 299/299 通过（45 文件）、tsc / 分层 / 协议检查（475 RPC 未增）与 `build:web` 通过。截图 `docs/screenshots/text-edit-active.png`、`text-edit-modal.png`、`text-edit-filled.png`、`text-edit-dark.png`。**截图圈画涂鸦批注已于 2026-12-25 补齐**：新增 `region-draw.ts`（画笔/箭头/方框矢量笔迹，0..1 归一化坐标，颜色白名单、误触短笔剔除、点数/笔数上限清洗，像素坐标系箭头两翼几何计算与纯 `renderStrokesToContext` 绘制，4 项单测）与 `region-annotator.tsx`（内嵌 `<canvas>` 涂鸦编辑器：画笔/箭头/方框切换、红蓝橙绿四色、撤销/清空，Pointer Capture 连续描画，`exportAnnotatedDataUrl` 按原图 naturalWidth×naturalHeight 合成高清 PNG）。`BrowserTab` 区域截图弹窗宽度扩至 760px 并内嵌涂鸦编辑器，提交时合成带涂鸦的 PNG 走 `fillComposerDraft` 作为真实图片附件发送，`formatRegionFeedbackMarkdown` 增可选第 5 参数 `strokeCount` 自动附「共 N 笔，优先关注标记指向位置」。**顺带修掉原截图批注把批注 UI 截进图片的真实 bug**：原代码松手 `setRegionSelecting(false)` 未提交渲染即调 `capturePage`，导致蓝色虚线框与顶部「按住左键拖动」提示条被截进截图；现改为卸载后等待双 `requestAnimationFrame` 再截屏。同时修掉弹窗外层硬编码 `#f3f4f6` 在暗色下露出浅底栏的问题。Electron 真实鼠标事件实测框选 520×330（导出 780×495）→ 画红箭头+两笔蓝画笔→画方框后点「撤销」→ 导出文本含「共 3 笔」且图片带涂鸦（主进程 `nativeImage.getBitmap()` 采样箭头线上 68 个采样点全部命中红色像素），草稿含 1 张 PNG 图片附件与备注。全量 Vitest 315/315 通过（48 文件）、tsc / 分层 / 协议检查（475 RPC 未增）与 `build:web` 通过。截图 `docs/screenshots/region-draw-editor.png`、`region-draw-dark.png`、`region-draw-exported-png.png`、`region-draw-filled.png` |
| 11 | **对话内嵌交互组件而非代码块**（Kimi Widgets、Qoder Canvas、Codex `@Visualize`） | 先支持 ` ```mermaid `、` ```echarts ` 与「HTML 沙箱预览卡」（`sandbox="allow-scripts"`，禁同源存储与顶层跳转）；后续再演进为有状态绑定的 Widget/看板（Wexora 可复用右侧 `RightPanel` 作为承载容器） | ✅ **已实现（2026-12-25）**：`WexoraMarkdown` 路由 `html`/`htm`/`html-preview` 到新建 `HtmlPreviewCard`，并升级 `RichMediaCard`（`rich-media-utils.ts` 纯函数层可单测）。安全：iframe 无 `allow-same-origin`/弹窗/跳转/表单权限 + `referrerPolicy="no-referrer"` + 注入严格 CSP（默认 `connect-src 'none'`、`img-src data: blob:`，剥除作者自带 CSP meta 与 `<base>`，支持显式开关放宽到 `https:`）；Mermaid 改 DOM 级 `sanitizeSvgMarkup` 清洗（去 on* 任意引号形式、foreignObject、非 `#` href）+ `htmlLabels:false`；ECharts 用零 `eval` 字面量扫描器支持无引号键/单引号/注释/尾逗号并跳过函数回调。Electron 实测沙箱内 `localStorage` 抛错、外部 `fetch` 与外链 `<img>` 均被 CSP 拦截而交互按钮正常。测试 `src/features/chat/__tests__/rich-media-utils.test.ts`（全量 246/246 通过）；截图 `docs/screenshots/rich-media-*.png` |
| 12 | **长会话导航、缩略跳转与产物中心**（Kimi 摘要面板、TRAE 缩略导航、Qoder `@Chats`） | 右栏或左侧加「本对话大纲」（按用户提问列出时间线，点击滚动定位，附当前 Todo 进度与本轮交付物汇总）；`@` 候选里支持引用历史会话摘要 | ✅ **「本对话大纲」右栏页已实现（2026-12-25）**：新增右栏 `outline` 标签与 `openOutlineTab(sessionId)`，入口有三处——右栏头部列表图标、开始指南「对话大纲」入口（中英双语 `locales.ts`）、更多工具面板入口。三段结构：① 当前 Todo 进度卡（`completed/total` 计数徽标、进度条、三态图标列表可折叠，附 Goal 目标摘要行，经 `session.projections` 的 `todos`/`goal` 每 4s 增量轮询实时刷新）；② 提问时间线（`session.history` 全量 + `sinceSeq` 增量合并 `user/message`，跟踪 `turn/start` 轮号、Goal 自动续跑标「自动」、该轮产物数徽标，支持关键词与 `#序号` 筛选、「最新」一键滚底；点击经官方 `data-conversation-scroll` 与 `data-chat-flow-kind="user"/"steering"` 定位，`scrollIntoView` 平滑滚动并加 `.wx-outline-flash` 柔和闪烁；**前 30 字归一化前缀 + 第 k 次同文本出现序号匹配**，连发「继续」不会串位，且严格不做盲序号兜底，目标尚未分页加载时自动点官方「加载更早」按钮最多重试 10 次；右栏全屏时自动退出全屏以便看见定位）；③ 交付物汇总（复用 `produced.ts` 缓存口径，与对话尾交付物卡一致，点击 `openPreviewTab` 预览、可跳「全部」交付物页）。纯逻辑抽在 `outline-utils.ts`。Electron 实测：点击未分页加载的第 1 条提问自动触发翻页 1 次、精确滚动至目标气泡且顶部偏移 0px、闪烁类生效；重复两条「继续」分别命中 `user-30` 与 `user-50`；筛选与亮/暗色主题验证通过。测试 `src/features/preview/outline-utils.test.ts`（6 用例，全量 260/260 通过，`tsc` 零错误，`build:web` 通过）；截图 `docs/screenshots/outline-*.png`。**`@` 引用历史会话摘要亦已补齐（2026-12-25 复核 + 摘要升级）**：核查发现菜单候选链路早已接通且契约精确——前端 `roster.ts` 已装配官方 `@deepseek-ai/dsh-client-ui-reference`（注入 `inputTriggers` + `remote.fileReferences` + `remote.sessionReferenceResolver`，与 `fileReferences/list` 合并为官方 `@` 菜单的「会话」分组，选中插入 `@[label](dsh-session:<base64url>)`），后端 `chatProtocol.ts` `sessionReferenceResolver/candidates` 按 `args.agentId`（排除当前会话自身）与 `args.query`（匹配标题或 sessionId）返回最多 20 条，返回字段严格为官方 Typert `result$schema` 的 5 个字段 `{ mention, sessionId, label, cwd?, createdAt }`（未多加字段，兼容 `mode:'strict'` 校验）。**本轮升级的是注入给模型的内容**：原先 `buildReferenceContext` 只抓被引用会话最后 8 条原始消息（单会话上限 4000 字、混入中间进度碎碎念），现改为 `server/src/services/session-reference.ts` 的 `buildSessionReferenceExcerpt` 结构化摘要（标题 + 工作目录 + 历史压缩摘要 `historySummary` + 用户诉求脉络「早期目标 / 近期诉求」并对相邻重复提问去重 + 最近 2 条助手结论，单会话默认上限 3200 字符，全部引用总预算 32KB，跳过自引用、重复引用与非法编码），块头为 `--- 引用历史会话摘要 ---` 附到本轮用户消息后送入模型。测试 `server/tests/session-reference-summary.test.ts`：覆盖摘要分段/去重/截断纯函数、`sessionReferenceResolver/candidates` 与 `fileReferences/list` 对官方字段契约的严格校验（5 键白名单逐字段核对与 base64url mention 解码），以及真实 `SessionService.prompt` 端到端断言 fake LLM 收到的用户消息里确实带上了被引用会话的摘要与结论（全量 **286/286** 通过、前后端 `tsc` 零错误、协议 474 个 RPC 未增；菜单 UI 为官方包原样组件，未自绘假界面截图） |

### 清单外补充落地：Rules 与跨会话 Memory（2026-12-25）

审计发现底层早已存在 `instructionFiles.ts` 链式注入、`MemoryService`（33 个 RPC）与 `MemoryTab`，原 4.2 行「无规则编辑器 / 未成体系」为过时结论；本轮在既有底座上补齐缺口而非重建：

- **规则**：`server/src/services/rules.ts`（frontmatter 解析/序列化、`always`/`specificFiles`/`model` 分流、`globToRegExp` 支持 `**`/`*`/`?`/`{a,b}`、越界与非法文件名防护、快照预览）+ `server/src/methods/rules.ts`（`rules.overview`/`rules.saveFile`/`rules.deleteRule`，注册进 `DOMAIN_METHOD_MODULES`，478 个 RPC 计数通过门禁）+ `sessions.ts` `readProjectPrompt` 合入模块规则并纳入 digest 与 `session/instructions-changed` 热加载。
- **记忆开关与作用域**：`index.ts` 注册 `wexora-memory` 设置命名空间（`injectEnabled`、`autoExtractEnabled` 默认开启、`live` 生效、JSON 落盘持久化），接进 `memoryPrompt` 与 `memoryExtract`；`memory.ts` 新增 `classifyMemoryScope`（个人偏好全局、项目约定工作区）并在 `extractFromTranscript` 可选传 `workspaceId`（不传保持旧行为）。开关 UI 为 `MemorySettingsCard`（挂在 `MemoryTab` 顶部）。
- **前端与入口**：新增 `RulesTab.tsx`（`rules-ui-utils.ts` 纯逻辑层）与 `MemorySettingsCard.tsx`，`AgentSection` 新增「规则」标签及 `requestedTab`/`requestedTabSeq` 深链；`pages/store.ts` 的 `openPage(id, { tab })` 与 `PageHost` 配合，命令面板新增两条直达命令（`chat/locales.ts` 与 `agent/locales.ts` 中英词条严格一致）。
- **验证**：`npm run check` 全量通过（分层、协议兼容 478 RPC、依赖闭包、依赖钉版、三端 tsc、`build:server` 与 RPC 契约检查），`npm run build:web` 通过；全量 Vitest **325/325 通过**（51 文件，新增 `server/tests/rules.test.ts` 4 项、`server/tests/memory-extract-scope.test.ts` 2 项、`src/features/chat/__tests__/rules-ui-utils.test.ts` 4 项）；Electron 加载真实编译产物 `server/dist` RPC router 与 `SettingsService` 端到端实测：链+模块规则 5 行渲染、输入 `src/components/Button.tsx` 后按文件规则实时出现「当前命中」、预览中 model 规则只出现描述索引不含全文、新建 `model` 规则保存后真实写入磁盘 Markdown 文件、自动提炼开关关闭后 `SettingsService` 持久化为 false 且磁盘生成 `wexora-memory.json`、暗色开关配色通过。截图 `docs/screenshots/rules-tab-editor.png`、`rules-prompt-preview.png`、`memory-settings-dark.png`。

### 清单外补充落地：自定义斜杠命令（`.wexora/commands/*.md`，2026-12-25）

复用官方 `@deepseek-ai/dsh-client-ui-commands`（已挂在 `inputTriggers`）与后端 `chatProtocol.ts` 已有的 `commands/list` / `commands/execute` 平面，未自绘假菜单：

- **存储与作用域**：项目级 `<项目根>/.wexora/commands/<name>.md` 与用户全局 `~/.wexora/commands/<name>.md`（可用 `WEXORA_USER_COMMANDS_DIR` 重定向测试路径）。同名时项目级覆盖用户级；命令名严格为小写 `a-z0-9_-`（对齐官方 `parseCommand` 语法），内置命令名（compact/fork/plan/permission/help/model）受保护不可覆盖。
- **目录接入**：`commands/list` 在内置 5 个命令之后追加自定义命令描述符（frontmatter `description` 回退正文首行；有 `argument-hint` 或正文含占位符时带 `input.hint` 引导输入参数，否则省略 `input` 使点选菜单一键直接执行）。保存/删除通过 `eventBus.publishHost('host/remote-event', { event: 'commands/change' })` 广播，客户端 `CommandDirectory` 收到后自动 `invalidateAll` 重拉菜单，无需重启。
- **执行与占位符**：在 `executeCommand` 的 `default` 分支命中自定义命令时，渲染模板（支持 `$ARGUMENTS`、`{{args}}`、`$1`–`$9`，模板无占位符但传了参数时自动追加 `\n\n<参数>`）并调用 `sessions.prompt(sessionId, { content: [{ type: 'text', text: rendered }] })` 作为**真实用户回合**提交给模型（`sessions.prompt` 立即返回 accepted 后台执行，对话流实时出现展开后的用户气泡与模型回复）；返回干净 `{ commandId, result: { kind: 'success' } }` 让官方 composer 清空命令草稿；失败返回 `kind:'error'` 保留草稿。`/help` 动态附带自定义命令清单。
- **管理 UI**：新增 `CustomCommandsModal.tsx`（挂在 `ChatDomain` 与 `CommandPalette` 同级）、开关 store 与 `custom-command-utils.ts` 预览纯函数（有单测验证与后端 `renderCommandTemplate` 输出完全一致）；命令面板（Ctrl+K）新增「自定义斜杠命令（/ 模板命令）」直达项；弹窗支持项目/全局作用域选择、列表徽标与「被项目同名命令覆盖」标记、占位符插入按钮、试跑参数实时预览模型将收到的完整文本、新建/编辑/二次确认删除。新增管理 RPC `customCommands.list/save/delete`（481 个 RPC 计数通过门禁）。
- **验证**：`npm run check` 全量通过（481 RPC、闭包、钉版、三端 tsc、`build:server`、RPC 契约），`npm run build:web` 通过，全量 Vitest **333/333 通过**（52 文件，新增 `server/tests/custom-commands.test.ts` 4 项，覆盖纯函数渲染、前后端一致性、项目覆盖用户、保留名与越界拒绝、事件广播与官方 RPC 集成）。Electron 加载真实编译产物 `server/dist` 的 `chatProtocolMethods` + RPC router 实测：弹窗初始显示预置全局命令 → UI 新建 `/review-fix`（含 `$1` 与 `$ARGUMENTS`）实时预览精确匹配 → 保存后文件真实写入项目 `.wexora/commands/review-fix.md` 且收到 `commands/change` 事件 → 用官方 wire 载荷 `{ args: { agentId, line } }` 调 `commands/list` 返回内置 + 2 条自定义命令且 `input.hint` 正确（无参数命令省略 `input`）→ 调 `commands/execute` 执行 `/review-fix` 与无占位符的 `/translate` 均成功且 fake `sessions.prompt` 收到精确展开后的文本；亮/暗色弹窗截图通过。截图 `docs/screenshots/custom-commands-modal.png`、`custom-commands-dark.png`。

### 补充升级：可选 LLM 语义记忆提炼（2026-12-25）

- **默认零成本不回归**：`wexora-memory` 新增 `autoExtractMode`（`heuristic` 默认 / `llm`），与既有 `autoExtractEnabled` 总开关组合：总开关关闭 = 不提炼；开启 + `heuristic` = 原启发式提取（零模型调用）；开启 + `llm` = 在回合成功结束时后台异步调用 `runLlm`（复用会话 `currentSelection` 或 `llm.defaultSelection()`，`purpose:'eval'`、`maxOutputTokens:1200`、`timeoutMs:30000` 自动计费记账）做语义提炼。
- **提炼质量与安全**：`server/src/services/memory-extract-llm.ts` 提示词携带当前工作区 + 全局最近已有记忆列表要求模型做语义去重（弥补哈希向量阈值 0.94 抓不到换说法近似事实的问题），规定 global（个人偏好）与 workspace（项目约定）作用域；`parseLlmMemoryCandidates` 容错剥离围栏与散文包裹、字段校验、长度 8–160、批次去重、上限 5 条；无工作区时 workspace 自动降级 global；落库统一 `source:'auto-llm'`、`untrusted:true`、`tags:['auto-llm',...]`（提示词中以「参考信息，不凌驾工具实测证据」呈现）。`index.ts` 侧带 `llmMemoryInflight` 单会话防重入集合，`finally` 清理，失败只 `console.warn` 不影响回合收尾。
- **UI**：`MemorySettingsCard` 新增「提炼方式」下拉（快速启发式 / 智能 LLM 提炼），关闭自动提炼总开关时自动禁用；`autoExtractMode` 持久化于 `wexora-memory.json`。
- **验证**：完整 `npm run check` 通过（分层、协议兼容 482 RPC、闭包、钉版、`server/tsconfig.json` 与 `tsconfig.json` 及 shell tsc、`build:server`、RPC 契约），`npm run build:web` 通过，全量 Vitest **336/336 通过**（53 文件，新增 `server/tests/memory-llm-extract.test.ts` 3 项覆盖容错 JSON 解析/作用域降级/截断与真实执行参数断言）。Electron 用真实编译产物 `runLlmMemoryExtraction` + 真实 `MemoryService`（模拟模型返回带散文包裹和围栏的 JSON）验证 2 条提炼入库、prompt 中确实包含已有记忆列表用于去重、工作区事实只在同 `workspaceId` 召回且持久化到 `memory.json`；UI 实测下拉默认 `heuristic`、切到 `llm` 后 `SettingsService` 持久化为 `llm`、关闭总开关后下拉禁用再开启恢复。截图 `docs/screenshots/memory-llm-mode-light.png`、`memory-llm-mode-dark.png`。

### 清单外补充落地：生命周期 Hooks（PreToolUse / PostToolUse，2026-12-25）

对齐 Claude Code 生命周期 Shell 钩子，补齐 PreToolUse 与 PostToolUse 两个核心事件（`Stop` 钩子与 `followup_message` 自动续跑循环**未做**，如实标注）：

- **挂载点与安全边界**：`server/src/services/hooks.ts` + 在 `server/src/tools/registry.ts` `run()` 内挂载——PreToolUse 放在 `checkExecutionGate` **审批门禁之后**与只读 TTL 缓存命中返回之后（命中缓存说明未真实执行工具，不跑钩子），拦截返回 `isError` + `HOOK_BLOCKED` 给模型调整，不炸回合；PostToolUse 仅工具 `!result.isError` 成功且 `maybeSpill` 之后触发，反馈文本拼接在返回副本上、不污染 TTL 缓存与 `isError`。`sessionId` 取 `opts?.sessionId ?? currentToolSession()`（复用权限 ALS），`cwd` 取 `this.effectiveRoot()`。
- **双门槛与只读保护**：全局设置命名空间 `wexora-hooks.enabled` **默认 `false`**（`index.ts` 注册并注入 `setHooksGlobalEnabledProvider`），且 `.wexora/hooks.json` / `~/.wexora/hooks.json`（项目根走 `findInstructionRoot`；可用 `WEXORA_USER_HOOKS_FILE` 重定向测试）中存在启用的匹配规则才执行。**`read-only` 会话跳过外部 shell 钩子并记 `skip` 审计**，防止借钩子绕过只读沙箱写文件。
- **执行协议**：stdin 写 JSON `{ sessionId, toolName, args, cwd, event }`（写前挂 `stdin.on('error')` 防 EPIPE 崩溃），附 `WEXORA_HOOK_*` 环境变量；超时 500–30000ms（默认 5000ms）夹紧并 Windows `taskkill /T /F` 杀整棵进程树，stdout/stderr 各截断 16KB，Promise 必定 resolve。Pre 拦截条件仅「退出码 2」或 stdout JSON `decision:'block'` / `block:true` / `hookSpecificOutput.permissionDecision:'deny'`（支持 Claude 兼容字段），其余非零码、超时、启动失败一律 **fail-open**。Post 静默 exit 0 不改结果，有输出时汇总追加（总长 ≤ 2000 字）。matcher 支持裸正则或 `/pat/i`，项目规则优先、同事件同命令去重、单次最多 5 条。
- **RPC 与 UI**：新增 `server/src/methods/hooks.ts`（`hooks.get` / `hooks.save` / `hooks.test` 三个 RPC，注册进 `DOMAIN_METHOD_MODULES` 的 `hooks` 模块，依赖 `sessions`+`settings`），进程内保留最近 80 条审计环形缓冲。前端新增 `AgentSection` 行为分组「钩子」标签（`HooksTab.tsx` + 纯逻辑 `hooks-ui-utils.ts`）：全局开关（走 `settings.mutate` live 生效）、项目/用户双作用域编辑、新增/填入示例/删除/超时配置、行内与底部「命令试跑」结果展示（含 BLOCK 判定）、审计列表每 4s 静默刷新（不覆盖编辑草稿）与协议速查卡；命令面板（Ctrl+K）新增「钩子管理」直达项（深链 `openPage('agent', { tab: 'hooks' })`）。
- **验证**：完整 `npm run check` 通过（含并行新增 ESLint 与 `check-any-budget` 检查，协议兼容 486 RPC、后端注册 493、契约表 69 项、前端字面量 261 项，三端 tsc、`build:server`、RPC 契约全过），`npm run build:web` 通过，全量 Vitest **352/352 通过**（55 文件，其中 Hooks 新增 14 项：`server/tests/hooks.test.ts` 12 项覆盖解析/匹配/判定纯函数、stdin JSON 与 EPIPE 子进程实测、真实 `ToolRegistry` 中 Pre 拦截 `HOOK_BLOCKED` / JSON block / exit 1 与超时 fail-open / Post 静默与反馈追加 / `read-only` 跳过与 RPC 校验，`src/features/chat/__tests__/hooks-ui-utils.test.ts` 2 项覆盖纯工具与 zh/en 词条一致性）。Electron 加载真实编译产物 `server/dist` RPC router + `SettingsService` + `ToolRegistry` 与真实 `AgentSection` 端到端实测：默认开关为 false → UI 点开开关持久化为 true → 点首行「试跑」243ms 返回 `退出码 2` BLOCK 判定与原因 → UI 新增第三条规则点保存真实写入隔离目录 `.wexora/hooks.json`（确认未写到仓库根）→ 真实 `registry.run('read_file', {path:'secret.txt'})` 被 `HOOK_BLOCKED` 拦截、`{path:'hello.txt'}` 成功且内容末尾附加 `prettier --check` Post 反馈 → 审计列表展示真实「放行 / 拦截」记录；亮/暗色截图核对通过。截图 `docs/screenshots/hooks-tab-light.png`、`docs/screenshots/hooks-tab-dark.png`。

### 复核修正与补齐：自定义 HTTP 工具（T-10 勘误 + 模板执行 bug 修复 + 管理闭环，2026-12-25）

**勘误说明**：本报告前文 3.2 节与路线图曾写「`customTool.*` 无 UI、需重启才热生效、绕过审批/只读门禁（T-10）」，该结论与 `OPTIMIZATION-POINTS.md` T-10 已完成记录矛盾。本次逐行核查代码并实跑官方脚本 `server/scripts/verify-custom-tools.mjs`，确认 **T-10 安全收口早已在代码中实现**（**15/15 通过**）：敏感 header 转存 `CredentialsService`（落盘仅 `$ref:<ref>`）、动态权限 `registerToolPermission`（GET/HEAD 默认 network/never、其余默认 write/always）、`customTool.run` 走 `ToolRegistry.run` 审批与只读门禁（`read-only` 返回 `TOOL_ACCESS_READ_ONLY`、未审批返回 `TOOL_APPROVAL_REQUIRED`）、创建/删除实时同步注册表、`ToolsTab` 已有基础创建表单。原 3.2 行与路线图对应描述已修正为过时结论。

在复核中转而发现并修掉了以下**真实存在**的问题：

- **URL 不做参数插值**：原先 `runCustomTool` 直接 `fetch(tool.url)`，`https://api.../search?q={{args.q}}` 会把 `{{args.q}}` 原样发给服务器。现新增 `interpolateToolUrl` 对 `{{args.key}}` 值做 `encodeURIComponent` 编码后替换，并且**把 SSRF / 网络白名单校验 `assertToolNetworkTarget` 移到插值后的最终 URL 上**（防止模型通过 host 占位参数把请求引向私网地址）。
- **请求体被二次编码成 JSON 字符串字面量**：`bodyTemplate` 插值后统一 `JSON.stringify(body)`，导致默认 `{{args}}`（含 `{}` 入参）和 `{"sku":"{{args.sku}}"}` 这类模板发出的 body 是 `'"{\\"sku\\":...}"'` 字符串而非 JSON 对象。新增 `serializeToolBody`：合法 JSON 文本原样作为 JSON 正文发送，非 JSON 文本模板按原始字符串正文发送，不再多加引号。
- **管理 UI 只能建不能删、配置项残缺**：
  - 原 `CustomToolForm` 只调 `customTool.create`，前端没有任何界面调用 `host.customToolRemove` → 用户创建的自定义工具与关联加密凭据无法在 UI 删除。现补完整面板：**已创建工具列表 + 两步确认删除（调 `customTool.remove` 同步清理注册表与对应凭据）+ 行内「试跑」**（按 `inputSchema` 自动生成示例入参 `defaultArgsExampleForSchema`，走真实 `customTool.run` 审批/只读门禁并展示 `TOOL_APPROVAL_REQUIRED` 等拦截码）+ **高级字段**（`description`、`bodyTemplate`、JSON Schema）与严格校验（header 坏行从静默忽略改为显式报错，JSON Schema 语法预检，纯逻辑抽在 `custom-tool-ui-utils.ts`）。放宽 `host.customToolCreate` 入参 TS 类型，`ToolsTab` 透传 `sessionId` 让试跑继承当前会话访问模式。

- **验证**：完整 `npm run check` 通过（ESLint、any 预算、协议兼容 486 RPC、闭包、钉版、三端 tsc、`build:server`、RPC 契约：契约表 69 项 / 后端注册 493 项 / 前端字面量 263 项），`npm run build:web` 通过；官方 `verify-custom-tools.mjs` **15/15 通过**；全量 Vitest **367/367 通过（58 文件，本轮新增 5 项：`server/tests/custom-tools-template.test.ts` 2 项（本地真实 HTTP server 验证 URL 编码插值、JSON 对象 body 不二次编码、默认 `{{args}}` body、未审批拦截不发请求、删除注销注册表）与 `src/features/chat/__tests__/custom-tool-ui-utils.test.ts` 3 项）**。Electron 加载真实编译产物 `ToolRegistry` + `CredentialsService` + `registerToolMethods` 与真实 `ToolsTab` 对本地 HTTP 服务实测：UI 建 GET 工具（带敏感 `Authorization` 与 URL `?q={{args.q}}`）→ 磁盘 `custom-tools.json` 无明文 token → 行内试跑自动填 `{"q":"demo"}` 成功返回且服务端实收 `GET /api/search?q=demo` 与解密后的 `Authorization: Bearer ui-secret-token-9988` → UI 两步删除 POST 工具行消失且条目注销 → 新建 `pay_charge` POST 工具试跑显示 `[TOOL_APPROVAL_REQUIRED]` 审批门禁拦截。截图 `docs/screenshots/custom-tools-panel-light.png`、`docs/screenshots/custom-tools-panel-dark.png`。

---

## 6. 建议实施路线图

### 第一阶段：止血与接线修复（第 1 周，纯修 bug、体验立刻质变）

1. 修 `callRpc` envelope 解包（P0-5），恢复命令面板搜索/导出/分享/检查点/Ctrl+P/多标签标题。
2. 修 `session/queue` `message.id` 与 `session/subscribed`（P0-1）。
3. 撤 `turn-tail` 抢占，交付物改挂 `conversation.chat.turnTail` chain（P0-3），同时补 `messageFeedback/*` 路由让赞踩可用。
4. 修 `MAX_SESSION_EVENTS` 淘汰策略与 `session.history` 的 `maxMessages`/`beforeSeq` 分页（P0-2）。
5. 修图片四断点（P0-4）与 `host.openPath` 空实现（P1-7）。
6. 修 `interrupted` 标记、中止 `partialText` 写入 `llmMessages`（P1-4/C-4）与自动 compact 摘要落库 X-1。
- **验收标准**：排队消息立即可见可撤回；50+ 轮长会话重开不丢首条消息且分页可加载；每条助手回复有复制和分叉按钮且分叉后历史正确；发图、看历史图、看图工具结果正常；导出 `.md` 非空。

### 第二阶段：对话渲染与过程体验追平（第 2–4 周）

1. 过程组正确性与性能重构（P1-1）+ `content-visibility` 屏外跳过 + 代码块/工具输出高度与首尾截断（P1-2）。
2. 废除工具改名，注册真实工具名 toolview：激活 `TerminalBlock`（退出码/ANSI/分色/耗时）、真 Diff 组件（红绿/行号/`+N/-M`/统一并排切换）、恢复 `web_search`/`web_fetch` 来源卡（P1-3）。
3. 过程组状态与中文化：已中断/已完成区分、`session.turnTiming` 耗时、隐藏英文 `Deep diving...`、错误卡加重试/回滚按钮。
4. 发四个统计投影，点亮官方上下文占用环与统计行；接通 `commands/list|execute`（先支持 `/compact`、`/model`、`/plan`、`/goal`、`/fork`）与 `fileReferences/list`（`@` 文件/文件夹引用注入 prompt）。
5. 子智能体专属工具卡 + 父回合停止联动取消子任务（✅ 已完成 2026-12-25，见第 5 节第 8 项）+ `session/jobs` 帧点亮页头后台任务入口（待做）。
6. 外观设置接入官方主题 token 并修复暗色启动清除 bug（P1-6）。
7. 右栏「本对话大纲」时间线跳转、Todo/Goal 进度与交付物汇总（✅ 已完成 2026-12-25）与 `@` 引用历史会话摘要注入（✅ 已完成 2026-12-25，均见第 5 节第 12 项）。

### 第三阶段：对标先进工作台的核心差异化能力（第 2–3 个月，按需选型）

1. **审阅闭环**：文件级 Accept/Revert + 跨文件行级批注汇总 + 右栏变更审阅页（✅ 见第 5 节第 2 项）+ 三选 Checkpoint 回退（对话/文件多 ref 快照，✅ 见第 5 节第 3 项）已完成（2026-12-25）；单 hunk 独立 Stage 仍待做（消息编辑重发截断事件流亦已具备）。
2. **设计反馈闭环**：右栏浏览器元素点选 / 文字直改 / 截图批注 / Console 错误一键回填 Composer；文件卡与对话 localhost 链接一键带 URL 打开右栏浏览器。
3. **富媒体对话**：Mermaid / ECharts / SVG 预览卡与导出、表格排序导出、图片灯箱下载、HTML 沙箱预览（✅ 已完成并强化 2026-12-25，见第 5 节第 11 项）。
4. **工作流升级**：Plan 卡片可编辑/存 `.wexora/plans`、Queue 与 Steer 安全边界分离、审批卡「修改参数后允许 / 总是允许」、非阻塞提问草稿保留 + Needs Me 收件箱。
5. **生态补齐（谨慎决策）**：生命周期 Hooks（~~PreToolUse/PostToolUse~~ ✅ 已于 2026-12-25 落地；`Stop` 事件与 `followup_message` 自动续跑循环未做）与 ~~`.wexora/commands/*.md` 自定义斜杠命令~~（✅ 自定义斜杠命令已于 2026-12-25 落地）；~~修复自定义 HTTP 工具绕过审批漏洞（T-10）并补管理 UI~~（✅ 复核 T-10 门禁/凭据加密早已生效；URL 参数插值、body 防二次编码与列表/删除/试跑管理 UI 已于 2026-12-25 补齐，见前文自定义工具小节）；~~跨会话项目 Memory 与 Rules（`.wexora/rules`）~~（✅ 已于 2026-12-25 落地规则编辑器、三种生效方式注入、记忆开关与作用域分流）。是否重新引入插件包市场需结合此前主动移除的战略决策再定（优先走标准 MCP + Skills 生态兼容）。

---

## 附录 A：本次探查发现的「文档与代码不一致」勘误汇总

写代码或排期时请以本报告代码复核结果为准，避免被旧文档误导：

1. **「流式输出每 token 重渲染一次」不准确**：客户端有 rAF 合帧（`dsh-client-runtime:5668-5704`），真正瓶颈是过程组订阅整棵 `chat` 导致 O(N×M) 重算、全量历史无窗口 fold 和无虚拟化。
2. **`session.search` 不是只搜标题**：实际搜了 `title` 和 `record.messages`（`sessions.ts:643-644`）；问题是线性扫描、20 条截断、`hasMore` 恒 false，以及自绘命令面板 envelope 解包失败。
3. **「模型不能自己派子智能体、`send_message`/`list_agents` 未注册」错误**：`task`、`task_parallel`、`orchestrate`、`list_agents`、`send_message`、`interrupt_agent` 都已在 `server/src/index.ts` 注册；初稿所称「聊天流子智能体卡片与停止信号传递缺失」已于 2026-12-25 补齐；当前仍未做的仅剩继承父上下文的 `subagent_fork` 工具。
4. **「MCP stdio 继承完整 `process.env`」已修复**：`server/src/mcp/client.ts:88-93` 已改走 `mergeToolEnv(buildToolEnv(), this.env)` 白名单。
5. **`todo_write` 不支持 `phase`/`dependsOn`/`nodeType`**：`todos.ts:54-57` 严格拒绝多余字段；那些字段属于 `plans.ts` 的 PlanItem。
6. **插件市场不是「缺失未做」而是 2026-12-24 主动移除**：`AGENT-OPTIMIZATION-VS-DSH.md` 顶部声明与后文把插件市场/SBOM 面板标 ✅ 的表格互相矛盾，文件中 `MarketSection.tsx` 等路径已不存在。
7. **Skills `allowedTools` 按预设过滤已实现**：`skills.ts:454-461` 与 `index.ts:3319` 已在消费，旧文档「留待 P2 未完成」已过时。

## 附录 B：竞品调研主要来源 URL

- **Kimi Work**
  - 概览与 FAQ：https://www.kimi.com/help/kimi-work/overview 、https://www.kimi.com/help/kimi-work/kimi-work-faq
  - 发布日志（3.1.x–3.2.34）：https://www.kimi.com/help/kimi-work/release-notes
  - 插件中心 / Skills / Widgets / 看板 / 目标模式 / 定时任务：https://www.kimi.com/help/kimi-work/plugin-center 、https://www.kimi.com/help/plugins-and-skills/what-are-skills 、https://www.kimi.com/help/kimi-work/widgets 、https://www.kimi.com/help/kimi-work/dashboard 、https://www.kimi.com/help/kimi-work/goal-mode 、https://www.kimi.com/help/features/scheduled-tasks
- **TRAE（TraeWork / SOLO / 全新 TRAE）**
  - Trae Work 更名与融合公告：https://www.trae.ai/blog/trae_work_0609 、https://docs.trae.cn/ide_traework-to-traecode-data-migration.md
  - 更新日志与内置智能体/工作流：https://docs.trae.ai/ide/changelog?_lang=zh 、https://docs.trae.ai/ide/built-in-agent?_lang=zh 、https://docs.trae.cn/ide_built-in-workflows.md
  - Subagents / Agent Team / 上下文 / Rules / 记忆 / Skills / 压缩：https://docs.trae.cn/ide_subagents.md 、https://docs.trae.cn/ide_agent-team.md 、https://docs.trae.cn/ide_basic-usage-of-context.md 、https://docs.trae.cn/ide_rules.md 、https://docs.trae.cn/ide_memories.md 、https://docs.trae.cn/ide_skills.md 、https://docs.trae.cn/ide_context-compaction.md
  - 权限沙箱 / 工具面板 / 浏览器与 Computer Use / 部署与产物 / Handoff / Worktree / 自动化：https://docs.trae.cn/ide_permission-and-approval.md 、https://docs.trae.cn/ide_sandbox.md 、https://docs.trae.cn/ide_tool-panel.md 、https://docs.trae.cn/ide_browser-use.md 、https://docs.trae.cn/ide_computer-use.md 、https://docs.trae.cn/ide_deploy-artifacts.md 、https://docs.trae.cn/ide_my-space.md 、https://docs.trae.cn/ide_handoff.md 、https://docs.trae.cn/ide_worktree.md 、https://docs.trae.cn/work_automated-tasks.md
- **Qoder（QoderWork / 全新 Qoder / IDE / CLI）**
  - 产品状态与迁移公告：https://docs.qoder.com/qoderwork/introduction 、https://qoder.com/zh/download 、https://www.aliyun.com/notice/118632 、https://docs.qoder.com/release-notes/quest-retirement-notice
  - 全新 Qoder 概览 / 新任务 / 审批权限 / Plan / Goal / Forge：https://docs.qoder.com/qoder/overview.md 、https://docs.qoder.com/qoder/new-task.md 、https://docs.qoder.com/qoder/approval-and-sandbox.md 、https://docs.qoder.com/qoder/plan-driven.md 、https://docs.qoder.com/qoder/goal-driven.md 、https://docs.qoder.com/qoder/forge.md
  - 输入 / 上下文压缩 / Repo Wiki / Memory / Rules / Connectors / Plugins / Hooks：https://docs.qoder.com/qoder/conversation-input.md 、https://docs.qoder.com/qoder/context-compaction.md 、https://docs.qoder.com/qoder/repo-wiki.md 、https://docs.qoder.com/qoder/memory.md 、https://docs.qoder.com/user-guide/rules.md 、https://docs.qoder.com/qoder/connectors.md 、https://docs.qoder.com/qoder/plugins.md 、https://docs.qoder.com/qoder/hooks.md
  - 自定义 Agent / Agent Team / 任务管理 / Review / 终端沙箱 / Canvas / Sites / Automations / Changelog：https://docs.qoder.com/qoder/custom-agents.md 、https://docs.qoder.com/qoder/custom-agent-teams.md 、https://docs.qoder.com/qoder/task-management.md 、https://docs.qoder.com/qoder/review-and-commit.md 、https://docs.qoder.com/qoder/terminal-and-sandbox.md 、https://docs.qoder.com/user-guide/editor/terminal.md 、https://docs.qoder.com/extensions/canvas.md 、https://docs.qoder.com/qoder/sites.md 、https://docs.qoder.com/qoder/automations.md 、https://qoder.com/en/changelog
  - IDE Agent 与 Planning / Qoder CLI：https://docs.qoder.com/user-guide/chat/agent.md 、https://docs.qoder.com/user-guide/editor/spec-driven.md 、https://docs.qoder.com/cli/overview.md
- **行业标杆参考**
  - Claude Code / Cowork / Artifacts：https://code.claude.com/docs/en/desktop.md 、https://code.claude.com/docs/en/interactive-mode.md 、https://code.claude.com/docs/en/checkpointing 、https://code.claude.com/docs/en/permission-modes.md 、https://code.claude.com/docs/en/sub-agents.md 、https://code.claude.com/docs/en/artifacts.md 、https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork 、https://support.claude.com/en/articles/16761823-claude-cowork-and-chat-are-one-claude 、https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them
  - OpenAI Codex：https://developers.openai.com/codex/app.md 、https://developers.openai.com/codex/code-review.md 、https://developers.openai.com/codex/artifacts-viewer.md 、https://developers.openai.com/codex/permission-modes.md 、https://developers.openai.com/codex/environments/modes.md 、https://developers.openai.com/codex/visualizations.md
  - Cursor / Windsurf(Devin Desktop) / WorkBuddy：https://cursor.com/blog/plan-mode 、https://cursor.com/blog/agent-best-practices 、https://docs.windsurf.com/windsurf/cascade/cascade.md 、https://docs.windsurf.com/windsurf/cascade/modes.md 、https://www.workbuddy.cn/docs/workbuddy/Conversation 、https://www.workbuddy.cn/docs/workbuddy/Results
  - 备注：调研中抓取 `cursor.com/docs/agent/*` 正文显示为「Grok Build agent」、`docs.windsurf.com` 正文呈现 Devin Desktop 品牌，本报告涉及这两处已如实区分，未把 Devin Local 特性混记为旧 Cascade 特性。
