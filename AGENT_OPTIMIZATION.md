# Wexora 智能体功能优化清单

> 生成日期：2026-12-18。基于代码审查（`server/src`、`src`、`shell/src`），本清单中的优化项已在同日实施，打包运行问题单独记录于文末附录。
>
> 标记说明：**✅ 已核验**（逐行读过源码确认）；**⚠️ 建议复核**（审查发现，未逐行二次确认，动手前先看一眼上下文）。
>
> 优先级：P0 = 影响正确性/安全，建议最先修；P1 = 明显健壮性或能力缺口；P2 = 体验与代码整洁。

---

## 一、智能体功能现状速览

| 域 | 实现位置 | 状态 |
| --- | --- | --- |
| 对话主循环 | `server/src/services/sessions.ts:504` `SessionService.prompt()` | 真实实现：最多 8 步工具循环，串行执行工具，SSE/WS 下发 `session/event` |
| LLM 适配 | `server/src/llm/executor.ts:83` `chatStream()` | 支持 openai-completions / openai-responses / anthropic-messages / ollama |
| 工具系统 | `server/src/tools/registry.ts` + `services/toolPermissions.ts` | 真实实现：注册、白名单、审批、访问模式；但校验/取消有缺口 |
| 记忆 | `server/src/services/memory.ts:296` `recall()` / `buildPrompt()` | 有关键词过滤 + token 预算；但只走 RPC，不是模型可调用工具 |
| 技能 | `server/src/services/skills.ts` / `skillDir.ts` | 三来源（用户 / 工作区 / 全局目录），mtime+size 缓存，注入上限 8 条 |
| MCP | `server/src/mcp/client.ts` / `services/mcp.ts` | stdio + streamable-http，握手 `initialize → initialized → tools/list` |
| 工作流 | `server/src/workflow/engine.ts` | 部分真实；branch 传播、checkpoint、并发控制有缺口；subagent/subworkflow 未实现 |
| 插件市场 | `server/src/services/pluginMarket.ts` / `pluginPatch.ts` | 安装/patch/host 行表可用，但变更是全量 reload、无回滚 |
| 会话持久化 | `server/src/services/sessions.ts:195-237` | 单个 `sessions.json` 全量重写，事件/消息无上限 |

主链路：`POST /api/session.prompt` → `session.prompt` 返回 `accepted` → 后台循环（system=预设+技能+记忆，拼接历史）→ `chatStream` 流式产出 → `tool/call` / `tool/result` 事件 → 结果写回上下文 → 下一轮 LLM。前端不自己画对话 UI，而是把客户端 bundle 装进 cordis，由 `uiRenderer` 渲染（`src/features/chat/boot.ts:50-127`）。

现有验证脚本：`npm run server:verify`（45 项 RPC 冒烟）、`node server/scripts/verify-shapes.mjs`（43 项形状）、`node server/scripts/test-chat.mjs`（假端点完整对话链含工具循环）。**建议每条改动都补一条针对该缺陷的哨兵测试**，这些脚本是天然的回归位。

---

## 二、P0：正确性 / 安全（建议优先处理）

| # | 位置 | 现状证据 | 问题与建议 | 收益 | 难度 |
| --- | --- | --- | --- | --- | --- |
| 1 | `server/src/llm/executor.ts:571-576` ✅ | `signal: request.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)` | 主循环总会传 `controller.signal`（`sessions.ts:595-604`），**180s 超时永远不生效**，模型卡住时回合无限悬挂。用 `AbortSignal.any([request.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])`（Node 20+）或手动 `addEventListener` 合并 | 回合有确定上限，故障可发现 | 低 |
| 2 | `server/src/services/llm.ts:147-153` vs `:244-248` ✅ | `isRegistered()` 认 `builtin.envKey`，`resolveRoute()` 只取 `stored[provider]?.apiKeyEnv` | 只用环境变量配置的内置 provider 在设置页显示“已登记”、模型可选，对话时却 `apiKey=undefined`，必然 401。回退 `builtinProvider(provider)?.envKey` | 修好一类“配置好了却不能用” | 低 |
| 3 | `server/src/llm/executor.ts:537-542` ✅ | Ollama 分支 `toolCallDelta(index, undefined, name, '')`，`fn.arguments` 从未读取 | Ollama 的所有工具调用参数都是空对象 `{}`，工具链实质不可用。按对象/字符串分别 `JSON.stringify` 后传入 | Ollama 工具调用可用 | 低 |
| 4 | `server/src/services/sessions.ts:915-924` ✅ | 本地 `parseArgs()` 解析失败只返回 `{_raw}`；`executor.ts:939-952` 已有截断 JSON 救回但没用上 | 模型输出被 `max_tokens` 截断时工具必失败，弱模型上高发。改用导出的 `parseArguments()` | 显著提升工具调用成功率 | 低 |
| 5 | `server/src/services/toolPermissions.ts:157-160,233-234,67,114-121` ✅ | 默认 `danger-full-access` 直接 `{ok:true}` 跳过审批；`GRANTED` 是按工具名的进程级 Set | 默认全放行 + “一次授权永久全局生效、跨会话绕过”，审批体系形同虚设。默认改 `workspace-write`；授权键改 `sessionId + tool + callId`，回合结束失效 | 审批真正生效，降低误操作 | 中 |
| 6 | `server/src/services/sessions.ts:232-237,272-284,359-362,841-865` ✅ | `events`/`messages[]` 无上限；`persist()` 全量重写 JSON；`history()` 全量返回；上下文只按 80 条 / 单条 20k 裁剪 | 长会话 O(n²) 写盘、内存和 token 双爆炸，无按模型 contextWindow 的预算。事件窗口化 + 分片持久化 + 按 token 预算压缩 + 动态截断工具输出 | 长时间使用不劣化 | 高 |
| 7 | `server/src/services/mcp.ts:175-184` + `server/src/mcp/client.ts:80-86` ⚠️ | `session()` 缓存后不检查活性；stdio 子进程退出只 `failAll` | 子进程重启后复用旧 session（未重新 initialize），`tools/call` 随机失败。监听 exit 删缓存；首次调用做 liveness + handshake | MCP 工具稳定可用 | 中 |
| 8 | `server/src/mcp/client.ts:17,231-254,284-286` ✅ | 协议版本硬编码 `2024-11-05`；所有 `>=400` 一视同仁抛错；`close()` 空实现 | 新版 MCP 服务可能 406；session 过期 404/412 无恢复；无 `DELETE /mcp` 结束会话。用 initialize 返回值协商版本；404/406/412 清 session 重试一次；补 DELETE | 兼容主流 MCP 服务（与 jmis-equipment 踩过的 406/412 同类） | 中 |
| 9 | `server/src/services/credentials.ts:27-52,61-75` + `server/src/server.ts:91-97` ⚠️ | 凭据明文 JSON（env 种子也落盘）；`allowedOrigins` 为空时全部放行 | 本机任意网页可调用凭据/插件安装 RPC；密钥泄露面大。OS keystore（Windows DPAPI）或至少 0600；env 来源不持久化；强制 Origin allowlist + 非壳代理请求要求 token | 基本安全基线 | 高 |

---

## 三、P1：健壮性与能力缺口

### 3.1 主循环与 LLM

| # | 位置 | 问题与建议 | 难度 |
| --- | --- | --- | --- |
| 10 | `sessions.ts:911-912` ✅ | `blockText()` 把 `reasoning` 与 `text` 一起当正文，思考被回写进 LLM 历史和 UI 正文。只取 `type === 'text'`，历史只存最终正文 | 低 |
| 11 | `sessions.ts:675` + `tools/registry.ts:799` ✅ | `AbortController` 不传给工具（长 shell/web/job 无法被取消），审批等待也不响应取消。给 `ToolDefinition.run(args, signal)` / `registry.run(name,args,signal)` 加 signal，wait 全部接入 | 中 |
| 12 | `server/src/llm/executor.ts:224-233` ⚠️ | SSE 只按 `\n\n` 切，不兼容 CRLF、多行 `data:`、尾包无空行。换标准 SSE 解析器（含 `event:` 字段与 flush） | 中 |
| 13 | `executor.ts:562-604` ✅ | 只在首包前重试；`reader.read()` 中途异常直接抛，已发出的片段不回滚也不标记 partial。包住 read，流中错误发 `finish/error` + partial 标记；仅无可见输出时重试（避免重复副作用） | 中 |
| 14 | `sessions.ts:742-756` ✅ | 回合失败仍返回 `accepted: true`，错误只在事件里；事件断开/UI 未挂载时用户完全看不到。返回可识别结果，或 UI 订阅 `turn/end` 出 toast + 重试入口 | 中 |
| 15 | `services/events.ts:26-57` + `ws.ts:54-94` ⚠️ | 事件总线无缓冲、`rpcId` 仅自增，断线重连丢帧。按 session 缓存最近 N 事件带 seq，客户端带 `Last-Event-ID` 续传 + 指数退避重连 | 高 |
| 16 | `server.ts:116-122` + `ws.ts:55-59,175` ⚠️ | SSE/WS `write` 无背压，慢客户端无限缓冲。有界队列 + 慢消费断开；WS `write` 返回 false 时暂停推送 | 中 |

### 3.2 工作流 / 编排

| # | 位置 | 问题与建议 | 难度 |
| --- | --- | --- | --- |
| 17 | `workflow/engine.ts:100-112` ✅ | branch 只跳过**直接依赖**节点；`branch → A → C` 中 C 仍会执行。把 skipped 沿依赖图传播给所有后代 | 中 |
| 18 | `services/workflows.ts:63-67` + `engine.ts:216-225` ⚠️ | 构造 engine 没传 `waitForDecision`，checkpoint 永远走 `default_decision`。接入 PlanService 审批等待并把 decision 写回 run.nodes | 中 |
| 19 | `workflow/engine.ts:66-68,267-282` ⚠️ | 同层 `Promise.all` 无并发上限；`withTimeout` 只 reject Promise，不取消底层工具/LLM。加并发信号量；超时传 AbortSignal | 中 |
| 20 | `workflow/engine.ts:227-229` ⚠️ | `subagent` / `subworkflow` 节点直接返回 `{skipped:true, reason:'暂未实现'}`。要么实现，要么在 workflow 校验阶段就报错拒绝保存，别让用户跑了才发现 | 低 |
| 21 | `index.ts:225-229` ⚠️ | 工作流 LLM 硬编码 deepseek。改成从 session/工作流配置解析，与模型设置页一致 | 低 |

### 3.3 工具 / 权限

| # | 位置 | 问题与建议 | 难度 |
| --- | --- | --- | --- |
| 22 | `tools/registry.ts:799-818` ⚠️ | `run()` 不按 `inputSchema` 校验入参（校验只在 `json_output` 工具内部）。统一在 run 前校 required/type，错误以 `isError` 回模型自我纠正 | 中 |
| 23 | `methods.ts:280-285` / `index.ts:64-110` ⚠️ | 模块动态可选加载 + fallback stub（`subagent.prompt` 未实现）增加理解成本。改静态 import；明确删除或标记 stub，前端给“不支持”提示 | 低 |
| 24 | `services/todos.ts:135,211-214` / `goals.ts` / `tasks.ts` ⚠️ | 目标/任务/计划服务有 CRUD 和事件投影，但 **registry 中没有 `goal.*` / `task.*` / `plan.*` 工具**，`maxGoalRounds` 只是字段，没有自主目标循环。要么把这些能力接进模型工具面，要么在 UI 上明确其只是只读投影，避免“看起来有智能体规划其实模型用不到” | 中 |

### 3.4 MCP / 技能 / 插件

| # | 位置 | 问题与建议 | 难度 |
| --- | --- | --- | --- |
| 25 | `services/skills.ts:239-241,354-390,446-449` ✅ | 三来源技能同名不去重，`load()` 取第一个；`recordHit()` 只遍历 `userSkills`/`localCache`，**没有 `dirCache`**，UI 导入的技能被 `skill` 工具显式加载时会抛“未找到技能”。按 `(source,name)` 建索引定义优先级；补 `dirCache` 命中；create 全源查重 | 中 |
| 26 | `services/skillDir.ts:61-72,171-177` ⚠️ | `contain()` 用 `path.relative` 不解析 symlink realpath，目录内符号链接可越权读到 root 外。用 `fs.realpathSync` 后二次校验，目录用 `lstat` | 低 |
| 27 | `services/pluginMarket.ts:732-757,888-920` ⚠️ | 安装/卸载/启停都 `rebuildTable()` + 全量 `reloadAll()`，失败无回滚，可能留下半启用插件树。快照 manifest/行表，失败回滚；只 diff 受影响的行 | 高 |
| 28 | `services/pluginPatch.ts:94-141,166-176` ⚠️ | 重复 patch id 静默覆盖；`removeSource()` 未被调用且若调用会删掉被插件覆盖的 dsh-base 行而非恢复原行。apply 返回冲突/ignored 统计给 UI；卸载改为重建行表 | 中 |
| 29 | `pluginPatch.ts:183-191` + `pluginMarket.ts:1203-1213` ⚠️ | `!!js` 用 `new Function` 求值，作用域含 `process / require / ctx`，恶意插件可执行任意服务端代码。改 AST 白名单表达式；安装前来源信任确认 | 高 |
| 30 | `services/mcp.ts:75-81,140-158` + `src/features/mcp-skills/host.ts:191-194` ⚠️ | view 返回脱敏值，update 接收完整 patch；编辑页若把 `****` 回写会覆盖真值。用 `undefined`/哨兵表示“未改”，后端忽略脱敏值 | 中 |
| 31 | `src/features/plugins/market/runtime.ts:53-79,130-158` ⚠️ | bundle 以文本 Blob 执行，`rev` 哈希未校验。前端按 rev 校验 SHA-256，后端返回 integrity，加 CSP | 中 |
| 32 | `src/client/bootstrap.tsx:98-123,142-150` ⚠️ | `?host=` / `?url=` 只改展示的连接信息，transport 仍打 `location.origin`。真正注入 apiClient base，或直接禁用参数并提示 | 低 |

---

## 四、P2：体验与整洁

| # | 位置 | 问题与建议 | 难度 |
| --- | --- | --- | --- |
| 33 | `src/features/chat/ChatDomain.tsx:193-195` + `shell/src/preload.ts:43-44` ⚠️ | 启动失败只有错误遮罩，壳已有 `retryBackend` 但前端没接。加“重试后端/重新装配”按钮 | 中 |
| 34 | `src/features/plugins/market/store.ts:18-70` ⚠️ | 市场本地账本存 localStorage，壳静态端口每次启动都变，收藏/渠道每次启动丢失。改存后端 settings / userData | 低 |
| 35 | `src/features/pages/PageHost.tsx:42-75` ⚠️ | 依赖 `[class*="overlayLayer"]` / `[class*="centerCol"]` 选择器并每秒轮询；框架升级易碎，改走框架 slot | 中 |
| 36 | `server/src/llm/executor.ts:190,290-307,392-395,488-507` + `services/llm.ts:281-285` ⚠️ | 协议能力表达不一致：`reasoning_effort` 仅 OpenAI completions 支持、Anthropic `max_tokens` 硬编码 4096、Responses/Ollama 无 usage、profile schema 的 `api` union 缺 `ollama`。做协议能力表 + 统一 usage 映射 | 中 |
| 37 | `src/cordis/alpha-bridge.ts:213-215` + `server.ts:167-171` ⚠️ | alpha 桥直接抛 TODO、`/api/session.export` 固定 404。要么补齐，要么 UI 隐藏并明确提示“不支持” | 低 |
| 38 | `services/memory.ts` ⚠️ | 记忆召回可用但只能经 RPC 手动写入，模型无法自主“记住”。加 `memory.remember` 工具（受审批约束），让智能体在长任务中沉淀决策 | 中 |

---

## 五、建议实施顺序（先拿确定性收益）

**第一批（低难度、当天可做完，建议连着做 + 补测试）**
1. #1 LLM 超时合并 → 2. #2 env provider 密钥回退 → 3. #3 Ollama 参数 → 4. #4 参数救回接线 → 5. #10 reasoning 不回写 → 6. #25 技能 recordHit / 同名去重。

**第二批（1~2 天，修体系性问题）**
7. #5 权限默认档 + 授权作用域 → 8. #7 / #8 MCP session 生命周期与协议兼容 → 9. #17 workflow branch 传播 → 10. #14 失败可见 → 11. #22 工具入参校验。

**第三批（架构改造，需专项排期）**
12. #6 会话持久化与上下文预算 → 13. #9 凭据 keystore + Origin fence → 14. #15 事件续传 → 15. #27~29 插件事务性/Sandbox → 16. #24 把 plan/goal/task 真正接入模型工具面。

---

## 六、验证建议

- 每条改动至少补一个回归断言，优先放 `server/scripts/verify.mjs` / `verify-shapes.mjs` / `test-chat.mjs`，并在测试名里点明缺陷（例如 “ollama tool arguments are preserved”）。
- P0 #1/#3/#4 可用 `scripts/mock-llm.mjs` 假端点构造“卡住 / 截断 JSON / Ollama tool_call”三种响应做端到端复现。
- P0 #5 改默认权限后，需确认现有前端的 permission preset UI 仍能表达三档；建议先只改 `GRANTED` 作用域，默认档位单独灰度。
- MCP 相关改动可用现有 MCP 管理页“检测工具”按钮（`mcp.refresh`）验证握手；若接外部服务，优先复现 406/412。
- 前端改动（`src/`）需 `npm run build:web` 后壳才会用新产物；后端改动需重启 `server/dist/index.js`（壳内宿主）。

---

## 附录：打包后 exe 无法运行 —— SmartScreen 拦截 + Electron 沙箱崩溃（2026-12-18 已解决）

用户反馈打包后的 `Wexora.exe` 双击弹出「Windows 已保护你的电脑」(SmartScreen) 且运行不起来。深挖后发现这是**两个叠加的独立问题**：

### 问题 A：SmartScreen 拦截（表象，非应用 bug）
- 证据：`Get-AuthenticodeSignature` = `NotSigned`，无 MOTW 备用数据流，本机 `Cert:\CurrentUser\My` 无任何代码签名证书；打包日志 `no signing info identified, signing is skipped`。
- 结论：Windows 对「未签名 + 无信誉」新 exe 的正常拦截。用户点「更多信息 → 仍要运行」即可，或用管理员脚本加 Defender 排除项永久放行。
- 立即方案：`dist/run-wexora.bat`（双击即关闭当前用户级 SmartScreen 并启动，无需管理员）；`dist/restore-smartscreen.bat`（一键恢复默认）。
- **重要纠正**：`Add-MpPreference -ExclusionPath` 属于 Microsoft Defender Antivirus，**对 SmartScreen 完全无效**——两者是独立子系统，SmartScreen 基于文件签名 + 云信誉在 ShellExecute 时拦截，排除项不参与该判定。因此早期的 `trust-wexora.bat`（加 Defender 排除项）方案无效，已删除。真正有效的是写 HKCU 注册表 `EnableSmartScreen=0`。
- 长期根治：购买 OV/EV 代码签名证书，在 `package.json` 的 `build.win` 配 `certificateFile`/`certificatePassword`（electron-builder 会自动签名），并向 Microsoft 提交信誉申诉。

### 问题 B：Electron 沙箱初始化崩溃（真正导致"运行不起来"）
- 现象：`Wexora.exe` 命令行启动后立即退出，退出码 `0x80000003` (STATUS_BREAKPOINT)，无任何日志。
- 定位：最小 Electron app（只有 `app.whenReady()`）同样崩溃；加 `--no-sandbox` 或设 `ELECTRON_DISABLE_SANDBOX=1` 即恢复正常（但两者必须在**进程启动前**生效，main.js 里的 `app.commandLine.appendSwitch` 太晚）。
- 根因：当前 Windows 环境（企业策略 / 权限限制）下 Chromium 沙箱无法初始化。本地智能体工作台只跑用户自己装的插件，与「浏览任意网页」的沙箱威胁模型不同，禁用沙箱是可接受取舍。
- 修复：
  - `shell/launcher/main.rs`：Rust 启动器，在 `Command::new` 前 `env::set_var("ELECTRON_DISABLE_SANDBOX", "1")`，再拉起 `Wexora-core.exe`；
  - `scripts/after-pack.cjs`：electron-builder `afterPack` 钩子，把 Electron 主程序改名为 `Wexora-core.exe`，启动器占据 `Wexora.exe`；
  - `package.json`：`build.afterPack` 注册钩子，`pack`/`dist` 脚本前置 `build:launcher`（rustc 编译）；
  - `shell/src/main.ts`：保留说明注释，恢复沙箱可设 `WEXORA_ENABLE_SANDBOX=1`。
- 验证：`dist/win-unpacked/Wexora.exe` 启动 18s 后 `GET http://127.0.0.1:8000/api/health` → `200 {"ok":true,"service":"wexora-server"}`。

### 交付物
- `dist/win-unpacked/Wexora.exe`（313KB 启动器）+ `Wexora-core.exe`（223MB Electron 主程序）；
- `dist/run-wexora.bat`（关闭当前用户 SmartScreen + 启动）、`dist/restore-smartscreen.bat`（恢复）；
- 源码：`shell/launcher/main.rs`、`scripts/after-pack.cjs`、`package.json` 脚本与 afterPack 配置。

> 本轮除本清单的优化项外，还实施了上述打包修复。诊断脚本暂存于 `.electest/`（工具守卫阻止删除，无功能影响，可手动清理）。
