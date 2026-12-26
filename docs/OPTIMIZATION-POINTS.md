# Wexora 可优化点清单（对标并超越 DSH 内核）

> 日期：2026-12-25
> 基线：`D:\wexora`（Wexora 0.1.1）+ `node_modules/@deepseek-ai/*`（173 个包，`0.1.1-rc.2` 为主）
> 方法：8 个子 agent 分领域并行审查（内核编排 / 上下文记忆 / 模型路由 / 工具安全 / Bots 自动化 / 前端与桌面壳 / 工程化交付 / DSH 未接线能力），每条结论要求 `文件:行号` 证据并由 `read` 逐段核对；本人负责跨领域去重、分级与结构性判断。
> 关系：本文是**增量**。`docs/AGENT-OPTIMIZATION-VS-DSH.md`（P0–P6 已完成）与 `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md`、`docs/ABSORB-FROM-FASTPLAN.md` 里已闭环的项不再重列，只汇总在[第 13 节](#13-已闭环不再列为优化点)。
> 原始审查：`.opt-review/{core,ctx,llm,tools,bots,ux,eng,dshgap}.md`（未改动任何源码）。

---

## 0. 结论

共 **106** 条优化点：P0 **22** 条、P1 **55** 条、P2 **29** 条；其中 **A 追平 69** 条、**B 超越 29** 条，另有 8 条为 DSH 能力移植判定（不套 A/B 二分）。

三句话概括：

1. **Wexora 的后端已经把 DSH 内核的服务端整体自研重写了一遍**，宿主侧对 `@deepseek-ai/*` 的运行时导入为 **0**。所以「超越 dsh 内核」在这个项目里的确切含义不是「把内核的包接上」，而是**逐能力对比自研实现与 DSH 同名内核包**：自研强的要加固并写进对外叙事，内核强的要追平，声明了却不用的依赖要清掉。
2. **真正的差距不在「能力面」，而在「执行内核的可靠性与安全层」**。产品面（Agent 预设、MCP/技能市场、Bots、工作流 DAG、多租户、审计、备份、Office 产出、多模型成本治理）已经明显超过 DSH 官方客户端；但沙箱、spill、重试、超时、写护栏、token 计量这三层，**内核默认全开而 Wexora 默认全关**。*（实施进展：第 1–5 批已全部落地并验证——第 1–3 批见 §13.1–§13.3，第 4 批「静默失败与能力面」与第 5 批「工程化与卫生」见 §13.4–§13.5；P0 总表 22 条全部标 ✅。下表保留审查时的原始快照描述以便对照，不代表当前代码仍处该状态。）*
3. **P0 里有一半同源于一个设计缺陷：模型可控的数据进入了不受控的执行面。** 审批规则绕过、子进程环境继承、SSRF、本机代理短路、渲染进程沙箱关闭、键盘输入合成缺陷——这些不是彼此独立的 bug，是**一条信任边界画错了 6 次**（其中 5 条仍是 P0）。建议按第 14 节的批次 1 一次性收敛，而不是逐条修补。

### 最该先做的 5 件事

| # | 做什么 | 为什么是它 | 编号 |
|---|---|---|---|
| 1 | 收敛「模型可控值 → 执行面」的信任边界（审批绕过 / 子进程 env / SSRF / 本机代理 / 渲染沙箱 / IPC） | 5 处 P0 同源，且可被**提示词注入**触发，是当前唯一能导致静默外泄或拿到真 PTY 的路径 | T-2、T-3、C-2、U-1、U-9 |
| 2 | 补执行内核的可靠性四件套：spill 落盘、工具超时、读前写护栏、LLM 错误分类重试 | 内核默认全开、Wexora 默认全关；这四条决定「长任务能不能跑完、大输出会不会丢」 | G-2、G-4、G-5、G-3 |
| 3 | 修 token 与成本的计量断点（Anthropic/Responses/Ollama 不回传 usage、只记 output、缓存双重计费、Bedrock 恒为 $0） | 成本治理是 Wexora **相对 DSH 的超越点**，但当前算法错到「对最贵的流量恒为 0」，护栏等于没有 | L-1、L-4、X-4、L-9 |
| 4 | 修压缩环（回合内摘要不落库）+ 上下文窗口读取 | 实测 4 次压缩 4 次摘要 LLM 调用后落库为空串——每回合白烧一次 LLM 调用且收益归零 | X-1、X-2、X-5、L-3 |
| 5 | 把已有的门禁接进流水线（`release:gate --strict`、`sca`、前端 `tsc`、`verify:all`） | 门禁写得完整、结论正确，但**没有任何一条路径会执行它**；前端类型检查盲区已实测出 17 个真实错误 | E-1、E-2、E-4 |

### 相对 DSH 内核，Wexora 已经更强的地方（应保留并对外叙事）

- **Bots（有身份的本地智能体）**：独立 home + SOUL/MEMORY + 跨会话工作项 + 入站连接器 + 群聊。DSH 内核 173 个包里**没有 bot 这个概念**，`dsh-subagent*` 只有一次性子智能体。
- **计划模式是硬拒而非软引导**：内核自己写明「Plan mode 只进行引导，而不强制执行」；Wexora 在工具派发层硬拒 write/exec。
- **`todo_write` 语义更丰富**：内核刻意保持最小（`content` + 三态 `status`）；Wexora 有 `phase` / `dependsOn` / `nodeType`（`human-checkpoint` / `condition` / `loop`）。
- **成本治理**：DSH 对定价**没有任何消费者**（`dsh-llm-pi-ai/README.md:84`），Wexora 有价格表 + 成本归因 + 预算护栏 + 灰度成本回滚。
- **三作用域记忆 / 会话树 + 检查点 / 相关性保留**：DSH 的 `dsh-session` 无记忆域、无会话树、无相关性回填。
- **工作流的固定 DAG + 人工审批闸门**：内核的工作流是「模型写的 JS 脚本」，脚本里没有人工闸门原语，且自认「worker/vm 不是安全边界」。
- **多智能体控制面**：`listDescendants` / `send` / `report` / `interrupt` + UI 可视化；DSH 的远程子代理仍是 one-shot 且不可枚举。

### 相对 DSH 内核，Wexora 系统性落后的地方

| 层 | 内核默认行为 | Wexora 现状 | 编号 |
|---|---|---|---|
| 写入沙箱 | `CreateRestrictedToken` + `WRITE_RESTRICTED` 受限令牌，失败即 `SANDBOX_UNAVAILABLE`，**绝不静默回退** | 仅 Job Object（杀进程树），且 helper 缺失时**静默回落到无限制 spawn** | G-1、T-4、T-5、T-6 |
| 大输出处理 | `spill` 落盘 + head/tail 预览 + 取回指引（默认 50KB） | 全仓 `spill` 0 命中；截断 + 让模型调大参数，**数据永久丢失** | G-2、X-3 |
| 重试 | 按 provider 错误分类重试 5 次（含 `EMPTY_RESPONSE`）+ 有界退避 + 10% jitter | HTTP 层 2 次、只认状态码、无 jitter、`retryPolicy` 是死字段 | G-3、L-5 |
| 工具超时 | `TOOL_TIMEOUT` 统一截止时间，插件零配置 | 全仓 `TOOL_TIMEOUT` 0 命中，各工具自己管 | G-4 |
| 写前新鲜度 | `FS_NOT_OBSERVED` + 版本守卫，未读即拒写 | 只有**可选**的 `expected_hash`，模型不传就无保护 | G-5 |
| 取消传播 | `signal` 是一次性 `start` 的**必填**规范取消通道 | `task` / `task_parallel` / `orchestrate` 都不传，点停止后子任务跑满 600s | C-3 |

---

## 1. 先读这一节：三条结构性事实

这三条决定了整份清单怎么读，也解释了为什么「把 DSH 包加进 `package.json`」在多数情况下是错的做法。

### 1.1 后端已经把 DSH 内核服务端整体自研重写，宿主侧零导入

证据：

1. `server/package.json` **没有任何 `dependencies`**（只有 `devDependencies`），且 `server/node_modules` 目录不存在。后端是零第三方依赖的 TypeScript 实现。
2. 全仓扫描 `src/`、`server/src/`、`shell/src/`、`scripts/`、`e2e/` 共 306 个文件，`@deepseek-ai/` 的 import **全部落在 client 半侧**：`src/client/bootstrap.tsx`（`cordis`）、`src/features/chat/roster.ts`（`UI_CLIENT_PLUGINS` 去重后 54 个 bundle = **38 个官方 `@deepseek-ai/*`** + 16 个 `@wexora/*` 自有插件）、`src/features/chat/static-modules.ts`。
3. `server/src` 里对 `@deepseek-ai` 的引用**只有注释**（如 `server/src/services/todos.ts:2`、`services/questions.ts:11`、`services/goals.ts:5`），没有一处 `import ... from '@deepseek-ai/...'`。
4. `scripts/collect-server-deps.mjs` 把 `dsh-base` / `dsh-tool-todo` / `dsh-fs-local` / `dsh-home-paths` 列为「后端运行时 import 的包」，但同文件又承认这是**防御性收集**——打包期多带、运行期不用。

**推论**：`server/src/services/sessions.ts`（3592 行）、`tools/registry.ts`（2455 行）、`llm/executor.ts`（1660 行）就是 DSH 的 `dsh-session` / `dsh-tools` / `dsh-llm` 的自研对应物。所以本清单里所有「接线方案」都是**能力移植 / 设计吸收**，不是 `package.json` 加一行。唯一例外是 client 半侧（那条链路是真的在用内核包）。

### 1.2 `package.json` 声明的 93 个 `@deepseek-ai/*` 依赖里，38 个在仓库中连字符串引用都找不到

这 38 个正好是**已被自研重写的那批内核服务端能力**：

```
cordis-plugin-include          dsh-agent-presets            dsh-anonymous-user-id
dsh-atomic-write               dsh-attachment               dsh-authorization
dsh-bash-local                 dsh-brand                    dsh-code-runtime
dsh-compaction                 dsh-cordis-host-runner       dsh-credentials
dsh-file-reference             dsh-host-plugin-inventory    dsh-host-webserver
dsh-invariants                 dsh-jobs                     dsh-launch-environment
dsh-message-feedback           dsh-output-retention         dsh-pwsh-local
dsh-sandbox                    dsh-session-persistence      dsh-session-projection-cache
dsh-session-query              dsh-session-reference        dsh-session-stats
dsh-session-telemetry          dsh-session-title-llm        dsh-settings
dsh-shell                      dsh-skill                    dsh-spill
dsh-storage                    dsh-storage-domain           dsh-subagent-in-process-driver
dsh-timeout                    dsh-workflow
```

代价是实打实的：安装包体积、供应链攻击面（38 个包的传递依赖全部要审计）、以及「我们用了 DSH 内核」这个**错误认知**——它会让后续开发者以为改内核配置就能改后端行为。

> **三个容易混淆的数字，这里一次说清**：`node_modules/@deepseek-ai` 实装 **173** 个包；`package.json` 声明 **93** 个；其中 **38** 个在仓库里连字符串引用都没有（本节列出的死依赖），另有 6 个只在注释/文案里出现；反过来，实装的 173 个里有 **80** 个**未被声明**（它们是被声明包的传递依赖，或本项目根本不需要的包）。第 12 章讨论的是「这 80 个未声明包里有哪些能力值得吸收」，与本节讨论的「38 个死依赖该清掉」是两个方向，不要混为一谈。
>
> 这 38 个的判定口径：`server/src` 无 import、`src/` 与 `shell/src` 无 import、`scripts/` 无字符串引用、`src/features/chat/cordis.patch.yml` 的 28 个 `name:` 里也**一个都没有命中**（已脚本核对）。唯一例外形态是 `dsh-base` / `dsh-tool-todo` / `dsh-fs-local` / `dsh-home-paths` 被 `scripts/collect-server-deps.mjs` 以「防御性收集」列进打包清单——它们因此不在这 38 个里。

另需注意：`dsh-client-ui-*` 官方 UI 包**没有缺口**——`roster.ts` 的 `UI_CLIENT_PLUGINS` 去重后 54 个 bundle（38 个官方 `@deepseek-ai/*` + 16 个 `@wexora/*`）全部已声明并装配。客户端 UI 层不是缺口。

### 1.3 「追平」与「超越」在本项目的确切含义

- **A 追平**：DSH 已有该能力、Wexora 未实现或实现不完整 → 照 DSH 补。成本低、收益确定，但**不产生差异化**。
- **B 超越**：DSH 没有或明显更弱 → Wexora 的自研形态可以做得更好。**这才是用户要的「超越 dsh 内核」**，也是本清单里优先级判断的加权项。

分领域看，比例很说明问题（A/B 由 8 份审查逐条标注后汇总；第 12 章的 8 条为「能力移植」判定，用追平 / 可超越 / 不值得三分类，不套 A/B 二分）：

| 领域 | 条数 | A 追平 | B 超越 | 判断 |
|---|---|---|---|---|
| 内核编排与 RPC | 14 | 7 | 7 | 能力面已追平；**接缝**（四套并行实现）与跨机编排是主要问题，一半是超越项 |
| 上下文与记忆 | 11 | 7 | 4 | 三作用域记忆 / 会话树是 B 类壁垒；压缩环与 token 计量是 A 类欠账 |
| 模型接入与路由 | 13 | 8 | 5 | 成本治理是 B 类超越点，但算法错到对最贵流量恒为 0 |
| 工具 / 权限 / 沙箱 / 审计 | 16 | 14 | 2 | 自研面很宽，但**安全语义系统性弱于内核默认**——A 类占绝大多数，即全是欠账 |
| Bots / 自动化 / 工作流 | 16 | 9 | 7 | Bots 是纯增量壁垒（DSH 无此概念）；自动化可靠性是欠账 |
| 前端与桌面壳 | 16 | 14 | 2 | 过程可见性自绘一层是 B 类，但它遮掉了官方能力；安全基线是最大欠账 |
| 工程化 / 交付 | 12 | 10 | 2 | 门禁写得完整、结论正确，**但没有一条路径会执行它** |
| DSH 未接线能力 | 8 | — | — | 追平 21 项 / 可超越 3 项 / 不值得 22 项（见第 12 章表格） |

**读法**：A 类占比最高的三个领域（工具安全 14/16、前端壳 14/16、工程化 10/12）恰好是「用户感知不到、但出事就不可逆」的三层。B 类集中在 Bots、编排、成本治理、记忆——这些才是 Wexora 相对 DSH 的差异化资产。

---

## 2. 跨领域同源问题（本清单最高的杠杆点）

8 份审查里有大量条目表面分散、根因相同。合并处理比逐条修补省一半以上工作量，且能消除整类缺陷。

### 2.1 信任边界画错：模型可控数据进入不受控执行面（6 处 P0）

| 编号 | 入口 | 模型可控的值去了哪 | 后果 |
|---|---|---|---|
| T-1 | `type_text` 工具 | 转义顺序错误 + SendKeys 元字符未转义（`services/computer.ts:45-50`） | `~` 按下回车、`%` 打开 Alt 菜单、换行失效（**非代码执行**，见下方注） |
| T-2 | 权限规则 | 一条 `effect:'allow'` 规则跳过 `approval:'always'` 闸门（`toolPermissions.ts:814`） | 通配 `*` 可放行全部工具 |
| T-3 | MCP stdio | 子进程继承完整 `process.env`（`mcp/client.ts:90`） | 密钥经 MCP server 外泄 |
| C-2 | `browser.fetch` / `browser.inspect` RPC | 用户 URL 无 SSRF 守卫（`browserFetch.ts:238-295`） | 读 `127.0.0.1` / `169.254.169.254`、内网端口扫描 |
| U-1 | 本机 `/api` 代理 | 无条件重写 Origin + 注入 Bearer（`shell/src/main.ts:786-815`），WS upgrade 不校验 token（`server.ts:496-508`） | 未信任 HTML 经 WebSocket 拿到真 PTY |
| U-9 | Electron IPC | `open-path` 任意路径、`setWindowOpenHandler` 任意 URL | 本地文件读取 / 任意导航 |

同源变体（P1/P2）：T-10（自定义工具 headers 明文 + 绕过审批）、T-11（`im_send`/`ssh_tunnel`/`web_search` 绕过网络策略）、A-5（工作流 `http` 节点无 SSRF）、U-3（渲染进程沙箱整体关闭）、T-4/T-5/T-6 + G-1（沙箱 fail-open、允许脱离作业、无写限制）、U-2（更新链不验签）。

> **复核说明**：T-1 初版结论为「PowerShell 命令注入，可 RCE」，汇编时实测**已证伪**——`'` → `''` 正是 PowerShell 单引号字符串的正确转义，注入载荷被当作字面量。真实缺陷降级为输入合成错误（`~` / `%` / `+` / `^` 等 SendKeys 元字符未转义，换行被二次转义）。它仍属「模型可控数据进入执行面」，但严重性从 P0 降为 P1，**不要按 RCE 处理**。其余 5 条（T-2、T-3、C-2、U-1、U-9）已逐条核对源码确认成立。

**建议的统一修法**：引入一条明确的规则——**任何来自模型、用户输入、网络响应或 agent 产出文件的数据，只能以「数据」形式进入执行面**：
1. 命令类：一律 `execFile` + 参数数组，绝不拼 shell 字符串（对齐 `dsh-native-command`）；必须走 shell 时用 base64/`-EncodedCommand` 传值，脚本里只出现固定模板。
2. 策略类：`approval:'always'` 与参数规则**两级分离**，参数规则只能压制命令风险分级触发的审批。
3. 进程类：子进程环境变量走**白名单**（已有 P0-5 的 env 白名单，但未覆盖 MCP）。
4. 网络类：把 `assertPublicUrl` + `isHostAllowed` 抽成单一 `urlGuard`，所有抓取路径（工具 / RPC / 工作流 http 节点 / 连接器）共用。
5. 渲染类：未信任 HTML 一律 `sandbox=""`（去掉 `allow-scripts`），或与预览源彻底分离端口。
6. 本机代理类：按「来源」而不是「端口」授权（校验 `Sec-Fetch-Site` 或应用自签 nonce），upgrade 路径补 token 校验。

### 2.2 静默失败：系统说成功了，其实什么都没做

| 编号 | 现象 | 证据 |
|---|---|---|
| C-1 | 远程 A2A 发裸 body、服务端要信封 → 返回空文本但被判定为成功 | `remoteAgents.ts:100-124` |
| X-1 | 回合内压缩的摘要只写内存、落库被剔除 → 下一轮 `historySummary` 恒为空 | `sessions.ts:2355-2361`、`:2924-2937` |
| X-3 | 工具结果截断只留头，尾部（错误码/退出码/结论）被丢弃 | `sessions.ts:3283-3291` |
| L-1 | Anthropic / Responses / Ollama 不回传 usage → 成本恒为 0 | `executor.ts:633-637`、`:492-519`、`:701` |
| L-4 | 缓存命中双重计费 + Bedrock 恒为 $0 | `pricing.ts:105-108`、`catalog.ts:85-87` |
| B-2 | 工作流 checkpoint 闸门在定时运行 / 审批超时时**静默自动通过** | `index.ts:571`、`plans.ts:174` |
| T-7 | 审计哈希链只与本进程 chain 文件比对，可自证自改 | `audit.ts:252-324` |
| T-4 | 沙箱 helper 缺失时静默回落无限制 spawn | `helper.ts:9`、`registry.ts:514-530` |
| C-6 | `session_queue` 的 `starting` 项跨重启永久卡死 | `sessionQueue.ts:77-91,136,148` |
| C-5 | 浏览器实际使用的 WS 下行没有断线续传 | `server.ts:593-601` |

**共同点**：失败被吞掉，调用方拿到的是「成功」。修法统一为**显式错误码 + 结构化上报**：`SANDBOX_UNAVAILABLE`、`TOOL_TIMEOUT`、`FS_NOT_OBSERVED`、`EMPTY_RESPONSE`、`NETWORK_BLOCKED`、`SPILL_WRITTEN`——宁可报错，不要假装成功。

### 2.3 声明了但没接线：死字段 / 死配置 / 死依赖

| 编号 | 声明在哪 | 谁也没读 |
|---|---|---|
| L-2 | `catalog.ts:13` 的 `maxTokens`、`llm.ts:342` 的 `defaultMaxTokens` | 5 个协议的 payload 都没有输出上限 |
| L-3 | `ProviderEditor.tsx:65-85` 的 `contextWindow` | `sessions.ts:2236` 只查内置目录 |
| L-5 | `llm.ts:30` 的 `StoredProfile.retryPolicy` | 全仓无读取点 |
| C-9 | `agentPresetSchema.ts:539-543` 的 `sandbox`/`writeScope`/`network`、`subagentCaps.ts:55`、`resourceRegistry.ts:33` 的 `minClientVersion` | 4 处 |
| B-3 | `bots.ts:392`/`453` 的 `BotRecord.model`/`agentPreset` | 全仓无读取点 → UI 选模型/预设不生效 |
| A-1 | `methods.ts:1726` 的 `goal.addTokens` | 真实回合循环零调用 → token 预算死代码 |
| A-4 | 自动化的 `chatId`/`reportTo`/`signingSecretRef`/`timeZone` | UI 上不存在 |
| U-4 | `sessionStats`/`tokenUsage`/`contextPressure`/`contextBreakdown` 四个官方投影 | 后端没发、前端零消费 |
| E-1 | `release:gate --strict`、`sca` | 只存在于 `package.json:54-55` |
| E-4 | `verify:all`、`server:verify`、`e2e` | 全仓零调用点 |
| §1.2 | 38 个 `@deepseek-ai/*` 依赖 | 仓库中无任何引用 |

**建议**：加一条 CI 检查——**「声明了但无消费者」的字段与依赖**。做法可以是：settings schema 的每个字段必须有读取点；`package.json` 的每个依赖必须被 import 或出现在配置里。这条检查本身就能挡住这一整类问题。

### 2.4 取消 / 超时 / 预算护栏只接了一半

| 编号 | 缺口 |
|---|---|
| C-3 | `task` / `task_parallel` / `orchestrate` 不传父回合 `AbortSignal`，点停止后子任务跑满 600s（workflow 路径已正确，说明是遗漏） |
| L-11 | 预算只在回合末 / 回合开头检查，流式中超限不中断 |
| A-5 | 工作流取消只在层与层之间生效，`withTimeout` 只 reject 不中止底层，`wait` 节点 1 小时就真睡 1 小时 |
| G-4 | 无统一 `TOOL_TIMEOUT`，工具不返回就永远不超时 |
| L-6 | 只有 180s 总超时，没有空闲 watchdog；提前退出不 cancel 上游响应体 |
| C-8 | 子智能体嵌套深度上限跨重启失效 |

**共同点**：能力齐全、调用点漏接。修法是把 `AbortSignal` 与截止时间做成**贯穿运行时的一等公民**（一次 `start` 必填），而不是每个调用点自觉传。

---

## 3. 总表

按优先级排序（P0 → P3），同优先级按领域与编号。`类型` 列：**B 超越** = DSH 没有或更弱；**A 追平** = DSH 已有、Wexora 欠账。

| 编号 | 优化点 | 类型 | 优先级 | 工作量 | 领域 |
|---|---|---|---|---|---|
| B-1 | 连接器入站鉴权：飞书无签名校验 + sender 可伪造 + 全链路无限流 | B 超越 | P0 | M | Bots / 自动化 / 工作流 |
| B-2 | 工作流 checkpoint 人工闸门：定时运行 / 审批超时会静默自动通过 | B 超越 | P0 | M | Bots / 自动化 / 工作流 |
| C-1 | 远程 A2A 协议不匹配：`agent.task` 静默返回空成功 | B 超越 | P0 | M | 内核编排与 RPC 主链路 |
| C-2 | 两条 fetch 路径的 SSRF 守卫不一致：`browser.inspect` / `browser.fetch` 可打内网 | B 超越 | P0 | S | 内核编排与 RPC 主链路 |
| C-3 | 取消信号不传给子智能体：点「停止」后子任务继续跑满 600s | B 超越 | P0 | S | 内核编排与 RPC 主链路 |
| E-1 | 把 `release:gate --strict` 与 `sca` 接进真实发布链（现在只存在于 package.json） | A 追平 | P0 | S | 工程化 / 测试 / 发布 / 性能 |
| G-1 | Windows 写入沙箱：内核有 OS 级写限制，Wexora 只有进程树隔离 | — | P0 | L | DSH 内核未接线能力（追平清单） |
| G-2 | 工具结果 spill：Wexora 现在直接丢弃大输出，内核落盘让模型自己取 | — | P0 | M | DSH 内核未接线能力（追平清单） |
| L-1 | Anthropic / Responses / Ollama 三条协议不回传 usage → 成本归因为 0、预算护栏失效 | B 超越 | P0 | S | 模型接入与路由 |
| L-2 | 除 Anthropic 外全部协议没有请求级输出上限，`maxTokens` / `defaultMaxTokens` 是死配置 | A 追平 | P0 | M | 模型接入与路由 |
| L-3 | 上下文窗口只查内置目录，用户登记模型的 `contextWindow` 被忽略 | A 追平 | P0 | S | 模型接入与路由 |
| L-6 | 只有 180s 总超时，没有空闲 watchdog；提前退出不 cancel 上游响应体 | A 追平 | P0 | M | 模型接入与路由 |
| T-2 | `effect: 'allow'` 规则直接跳过审批闸门（权限模型被自己绕过） | A 追平 | P0 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-3 | MCP stdio 子进程继承完整 `process.env`，与 P0-5 的 env 白名单自相矛盾 | A 追平 | P0 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-4 | 沙箱辅助进程缺失时静默降级为无限制 spawn | A 追平 | P0 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-5 | Windows Job Object 显式允许子进程脱离作业（`SILENT_BREAKAWAY_OK`） | A 追平 | P0 | S | 工具 / 权限 / 沙箱 / 审计 |
| U-1 | 本机 `/api` 代理把 origin fence 与 Bearer 同时短路，未信任 HTML 可经 WebSocket 拿到真 PTY | A 追平 | P0 | M | 前端与桌面壳 |
| U-2 | 更新链关闭了签名校验，且 after-pack 用 Rust launcher 顶替了 Electron 主程序 | A 追平 | P0 | S | 前端与桌面壳 |
| X-1 | 回合内压缩的摘要不落库，下一轮从零开始 | B 超越 | P0 | S | 上下文与记忆治理 |
| X-2 | 摘要输入被硬切 12,000 字符，超出部分静默蒸发 | A 追平 | P0 | M | 上下文与记忆治理 |
| X-3 | 工具结果截断只留头，尾部（错误/退出码/结论）被丢弃，且无落盘 | A 追平 | P0 | M | 上下文与记忆治理 |
| X-4 | token 记账只算输出，预算与配额全部失真 | A 追平 | P0 | S | 上下文与记忆治理 |
| A-1 | 目标轮次驱动未接线：`dsh-goal-round-driver` 的语义一个都没用上，token 预算是死代码 | A 追平 | P1 | M | Bots / 自动化 / 工作流 |
| A-2 | 补跑（catch-up）：`reload()` 吃掉补跑窗口、无幂等键、孤儿 running 不回收 | A 追平 | P1 | M | Bots / 自动化 / 工作流 |
| A-3 | 模板事件自动化永不触发：filter 与连接器实际载荷不匹配 | A 追平 | P1 | S | Bots / 自动化 / 工作流 |
| A-4 | 自动化的 4 个关键字段在 UI 上不存在（chatId / reportTo / signingSecretRef / timeZone） | A 追平 | P1 | M | Bots / 自动化 / 工作流 |
| A-5 | 工作流引擎硬化：取消/超时只到层边界、`foreach`/`loop` 语义不完整、`http` 节点无 SSRF 防护 | A 追平 | P1 | L | Bots / 自动化 / 工作流 |
| B-3 | Bot 身份模型：home/SOUL/MEMORY 隔离是真的，但模型与预设是死配置 | B 超越 | P1 | M | Bots / 自动化 / 工作流 |
| B-4 | bot 工作项看板：跨会话事件溯源 + Needs you 唤醒（DSH 只有会话级 todo） | B 超越 | P1 | S | Bots / 自动化 / 工作流 |
| B-5 | 连接器入站 → thread 会话 → bot_reply：重复执行（GitHub 全量重灌 / Telegram offset 不持久） | B 超越 | P1 | M | Bots / 自动化 / 工作流 |
| B-6 | bot worker：worktree 隔离是真的，但 `-B` + `rmSync` 有数据丢失窗口 | B 超越 | P1 | S | Bots / 自动化 / 工作流 |
| C-4 | 中止回合的部分回复不进模型上下文 | B 超越 | P1 | M | 内核编排与 RPC 主链路 |
| C-5 | 浏览器实际使用的 WS 下行没有断线续传 | B 超越 | P1 | M | 内核编排与 RPC 主链路 |
| C-6 | `session_queue` 的 `starting` 项跨重启永久卡死 | A 追平 | P1 | S | 内核编排与 RPC 主链路 |
| C-7 | 会话搜索是线性扫描，`hasMore` 永远为 false | A 追平 | P1 | M | 内核编排与 RPC 主链路 |
| C-8 | 子智能体嵌套深度上限跨重启失效 | A 追平 | P1 | S | 内核编排与 RPC 主链路 |
| C-9 | 权限与兼容性声明是死字段（4 处） | A 追平 | P1 | M | 内核编排与 RPC 主链路 |
| C-10 | 子智能体并发与配额上限接线不全 | A 追平 | P1 | M | 内核编排与 RPC 主链路 |
| E-2 | 前端类型检查进 CI，并删掉遮蔽真实类型的 `export = any` 通配声明 | A 追平 | P1 | M | 工程化 / 测试 / 发布 / 性能 |
| E-3 | 给前后端 RPC 契约做单一来源校验（前端契约表 ↔ 后端注册表） | B 超越 | P1 | M | 工程化 / 测试 / 发布 / 性能 |
| E-4 | 统一三套验证体系：单一 manifest + 全量进 CI + 并行 + 防漏注册 | A 追平 | P1 | M | 工程化 / 测试 / 发布 / 性能 |
| E-5 | 覆盖率门禁从"聚合数字"改成"逐文件 + 增量" | A 追平 | P1 | S | 工程化 / 测试 / 发布 / 性能 |
| E-6 | 修 `collect-server-deps` 的嵌套依赖盲区，并把 `collect:server` 接进 `pack` / `dist` | B 超越 | P1 | M | 工程化 / 测试 / 发布 / 性能 |
| G-3 | LLM 请求级重试：只认 HTTP 状态码，`EMPTY_RESPONSE` 在 provider 层完全没重试 | — | P1 | M | DSH 内核未接线能力（追平清单） |
| G-4 | 工具调用超时强制：没有统一预算，也没有 `TOOL_TIMEOUT` | — | P1 | S | DSH 内核未接线能力（追平清单） |
| G-5 | 读前写 / 新鲜度护栏：只有可选 `expected_hash`，模型不传就无保护 | — | P1 | M | DSH 内核未接线能力（追平清单） |
| G-8 | 模型侧子智能体委派 + fork：子智能体只能由人点，模型不能自己派活 | — | P1 | M | DSH 内核未接线能力（追平清单） |
| L-4 | 成本算法三处错：缓存命中双重计费、缓存价默认 10%、Bedrock 恒为 $0 | B 超越 | P1 | M | 模型接入与路由 |
| L-5 | LLM 重试/退避弱于 DSH：2 次、无抖动、不读 Retry-After、`retryPolicy` 是死字段 | A 追平 | P1 | M | 模型接入与路由 |
| L-7 | 上游错误不按语义分类：`context_length_exceeded` 不会触发自动压缩重试，错误文案带内部 URL | A 追平 | P1 | M | 模型接入与路由 |
| L-8 | 没有"按任务类型分派便宜模型"：标题 / 子智能体 / workflow / eval 全用主模型 | A 追平 | P1 | M | 模型接入与路由 |
| L-9 | 成本归因有五个绕过口：workflow / sampling / 标题 / eval / modelCompare 都不写 usage | B 超越 | P1 | M | 模型接入与路由 |
| L-10 | 模型对比不是"质量-成本"对比：串行、无 cost、第二个模型硬编码 | B 超越 | P1 | M | 模型接入与路由 |
| L-11 | 预算只在回合末/回合开头检查，流式中超限不中断 | B 超越 | P1 | M | 模型接入与路由 |
| L-12 | eval 成本阈值名实不符：`maxAvgCostUsd` 比的是**总额** | A 追平 | P1 | S | 模型接入与路由 |
| T-1 | `type_text` 的 SendKeys 元字符未转义：`~` 会按下回车、`%` 会打开 Alt 菜单，换行则完全失效 | A 追平 | P1 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-6 | Windows 没有文件系统级写限制，`dsh-sandbox-windows-acl` 未接线 | B 超越 | P1 | M | 工具 / 权限 / 沙箱 / 审计 |
| T-7 | 审计哈希链可自证自改，无外部锚点 | A 追平 | P1 | M | 工具 / 权限 / 沙箱 / 审计 |
| T-8 | 审计字段级脱敏对嵌套对象键完全失效 | A 追平 | P1 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-9 | 备份不含 DPAPI 密钥信封，凭据恢复后静默失效 | A 追平 | P1 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-10 | `customTools` 的 headers 明文落盘 + 自定义工具绕过审批与只读模式 | B 超越 | P1 | M | 工具 / 权限 / 沙箱 / 审计 |
| T-11 | `im_send` / `ssh_tunnel` / `web_search` 绕过网络策略与 SSRF 校验 | A 追平 | P1 | M | 工具 / 权限 / 沙箱 / 审计 |
| T-12 | 重试策略把确定性错误当瞬态错误，且 `job_output` 被错误列入可重试 | A 追平 | P1 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-14 | 审计链的 `verify()` 与 `readEntries()` 对坏行的处理会掩盖截断 | A 追平 | P1 | S | 工具 / 权限 / 沙箱 / 审计 |
| U-3 | 渲染进程沙箱被整体关闭（`sandbox:false` + launcher 默认 `ELECTRON_DISABLE_SANDBOX=1`） | A 追平 | P1 | M | 前端与桌面壳 |
| U-4 | 官方过程可见性投影未接线：丢失 token 账目 / 首 token 延迟 / tok-s / 上下文占用环 | A 追平 | P1 | M | 前端与桌面壳 |
| U-5 | 过程组缺「过程成本」，且把中断显示成「已完成」 | B 超越 | P1 | M | 前端与桌面壳 |
| U-6 | 长会话渲染：整快照订阅 + O(N×M) 重算 + 无虚拟化 + 无淘汰 Map | A 追平 | P1 | M | 前端与桌面壳 |
| U-7 | 自研交付物卡片以 `priority: -1` 抢占了官方 `turn-tail`，官方每轮操作条（含分支 fork）整体消失 | A 追平 | P1 | M | 前端与桌面壳 |
| U-8 | 多窗口：`mainWindow` 单例被覆盖，第一个窗口失去托盘 / 通知 / 更新广播 / 后端就绪 | A 追平 | P1 | M | 前端与桌面壳 |
| U-9 | IPC 校验缺失：`open-path` 任意路径、`setWindowOpenHandler` 任意 URL | A 追平 | P1 | S | 前端与桌面壳 |
| U-10 | dev-only HMR 客户端未按环境剔除，生产环境每 ~3s 重连 `/plugins/events` | A 追平 | P1 | S | 前端与桌面壳 |
| X-5 | 上下文占用环在回合内压缩后不重算 | A 追平 | P1 | S | 上下文与记忆治理 |
| X-6 | 工具 token 归因缺失：只有调用次数与耗时 | A 追平 | P1 | M | 上下文与记忆治理 |
| X-7 | 项目指令无预算、无嵌套发现、无合并、无审计 | A 追平 | P1 | L | 上下文与记忆治理 |
| X-8 | 子智能体上下文不按角色裁剪，工具描述一字未裁 | B 超越 | P1 | M | 上下文与记忆治理 |
| X-9 | 记忆混合检索：哈希向量 + 0.94 去重阈值，验证脚本不可复现 | B 超越 | P1 | M | 上下文与记忆治理 |
| A-6 | 未使用 `dsh-workflow-worker-thread`：同步引擎 + 无真停 + 无环境隔离 | A 追平 | P2 | L | Bots / 自动化 / 工作流 |
| A-7 | jobs 域与 cron 解析重复实现，未复用 DSH 内核 | A 追平 | P2 | M | Bots / 自动化 / 工作流 |
| A-8 | `isRunning` 钩子每次轮询全量排序会话；自动化会话无限累积 | A 追平 | P2 | S | Bots / 自动化 / 工作流 |
| A-9 | 5 套任务概念并存，信息架构重复 | A 追平 | P2 | L | Bots / 自动化 / 工作流 |
| B-7 | 群聊（botRooms）：@提及多 bot 协作是 DSH 没有的，但并发与身份可伪造 | B 超越 | P2 | M | Bots / 自动化 / 工作流 |
| C-11 | 缺子智能体生命周期事件对与统一 correlation id | B 超越 | P2 | M | 内核编排与 RPC 主链路 |
| C-12 | 投影水位是进程内 Map，重启后 `seq` 回退 | A 追平 | P2 | M | 内核编排与 RPC 主链路 |
| C-13 | 多租户隔离在桌面形态下不可达 | B 超越 | P2 | L | 内核编排与 RPC 主链路 |
| C-14 | `/api/session.export` 是硬编码 404 壳，导出面弱于 DSH 的 downloads 面 | A 追平 | P2 | M | 内核编排与 RPC 主链路 |
| E-7 | 启动性能门禁：换掉 3000ms 硬编码基线，补端到端与产物体积 | A 追平 | P2 | M | 工程化 / 测试 / 发布 / 性能 |
| E-8 | 构建可增量 + `dev` 真的热更后端（`predev` 只构建一次） | A 追平 | P2 | S | 工程化 / 测试 / 发布 / 性能 |
| E-9 | 依赖钉版策略统一 + 依赖更新自动化（现在 77/89 用 `^` 且 lockfile 处于漂移态） | A 追平 | P2 | S | 工程化 / 测试 / 发布 / 性能 |
| E-10 | 补 CHANGELOG 与灰度/回滚路径（现在发版无变更记录、更新失败无退路） | A 追平 | P2 | S | 工程化 / 测试 / 发布 / 性能 |
| E-11 | `npm run check` 缺 lint，且 3 处 `eslint-disable` 无对应配置 | A 追平 | P2 | S | 工程化 / 测试 / 发布 / 性能 |
| E-12 | `docs/OPS.md` / `CONTRIBUTING.md` / `SECURITY.md` 与代码的三处事实不符 | A 追平 | P2 | S | 工程化 / 测试 / 发布 / 性能 |
| G-6 | 会话投影注册表：Wexora 有三个投影但各自为政 | — | P2 | M | DSH 内核未接线能力（追平清单） |
| G-7 | 跨会话全文检索：Wexora 的 `session.search` 只搜标题 | — | P2 | M | DSH 内核未接线能力（追平清单） |
| L-13 | 供应商目录是静态内置 12 家，3 种协议无法"获取可用模型"，`llm.health` 前端未接 | A 追平 | P2 | M | 模型接入与路由 |
| T-13 | 权限模板只覆盖 10 个工具，且 `read-only` 档与 `read-only` 会话模式语义冲突 | A 追平 | P2 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-15 | `read_file` 行号模式的上限与 `total_lines` 语义不一致 | A 追平 | P2 | S | 工具 / 权限 / 沙箱 / 审计 |
| T-16 | `search_text` 的 ReDoS 与路径返回不一致 | A 追平 | P2 | M | 工具 / 权限 / 沙箱 / 审计 |
| U-11 | 命令面板：无方向键导航、死命令「关于」、缺「检查更新」、无法深链到 agent 的 15 个 tab | A 追平 | P2 | M | 前端与桌面壳 |
| U-12 | 右栏：无拖拽分屏/排序、`secondaryId` 悬空、预览标签复用不更新 sessionId、标签条嵌套按钮 | B 超越 | P2 | M | 前端与桌面壳 |
| U-13 | 终端：不随会话切换重连（注释与实现不符）、无 `addon-fit`、授权检测靠中文字符串匹配 | A 追平 | P2 | S | 前端与桌面壳 |
| U-14 | 无统一 store：13 处独立轮询 + 4 处 DOM 注入定时器 | A 追平 | P2 | L | 前端与桌面壳 |
| U-15 | i18n 覆盖不全：4 个 `locales.ts` 之外仍有 764 行硬编码中文 | A 追平 | P2 | M | 前端与桌面壳 |
| U-16 | 死代码与未声明依赖：`ansi.ts` 零调用、`jszip` / `dsh-token-meter` 未声明、工具名白名单硬编码 | A 追平 | P2 | S | 前端与桌面壳 |
| X-10 | 会话检索不覆盖工具结果，`hasMore` 恒为 false | B 超越 | P2 | M | 上下文与记忆治理 |
| X-11 | checkpoint 保留 10 份全量 `llmMessages` 快照，无体积上限 | A 追平 | P2 | M | 上下文与记忆治理 |

---

## 4. P0 清单

> 说明：第 12 章（DSH 未接线能力）的 **G-1（Windows 写沙箱）与 G-2（spill）** 在本节同样标为 P0，但它们与 **T-6**、**X-3** 是**同一件工作**的不同视角（前者从「内核有什么」出发，后者从「自研缺什么」出发）。**T-6 在 tools 审查里被标为 P1，但按 G-1 的判定应视为 P0**——它是当前唯一「内核能做到、Wexora 做不到」的安全能力。实施时按 T-6 + G-1 合并、X-3 + G-2 合并处理，不要拆成四份工单。

### 4.1 P0 总表

| # | 编号 | 优化点 | 类型 | 工作量 | 关键证据 | 状态 |
|---|---|---|---|---|---|---|
| 1 | B-1 | 连接器入站鉴权：飞书无签名校验 + sender 可伪造 + 全链路无限流 | B 超越 | M | server/src/server.ts:256-257 | ✅ 第 4 批 |
| 2 | B-2 | 工作流 checkpoint 人工闸门：定时运行 / 审批超时会静默自动通过 | B 超越 | M | server/src/index.ts:524-536 | ✅ 第 4 批 |
| 3 | C-1 | 远程 A2A 协议不匹配：`agent.task` 静默返回空成功 | B 超越 | M | server/src/services/remoteAgents.ts:100-108 | ✅ 第 4 批 |
| 4 | C-2 | 两条 fetch 路径的 SSRF 守卫不一致：`browser.inspect` / `browser.fetch` 可打内网 | B 超越 | S | server/src/tools/registry.ts:661-683 | ✅ 第 1 批 |
| 5 | C-3 | 取消信号不传给子智能体：点「停止」后子任务继续跑满 600s | B 超越 | S | server/src/index.ts:947-966 | ✅ 第 2 批 |
| 6 | E-1 | 把 `release:gate --strict` 与 `sca` 接进真实发布链（现在只存在于 package.json） | A 追平 | S | package.json:55 | ✅ 第 5 批 |
| 7 | G-1 | Windows 写入沙箱：内核有 OS 级写限制，Wexora 只有进程树隔离 | — | L | shell/sandbox-helper/src/main.rs:5-12 | ✅ 第 1 批 |
| 8 | G-2 | 工具结果 spill：Wexora 现在直接丢弃大输出，内核落盘让模型自己取 | — | M | server/src/tools/registry.ts:2223-2226 | ✅ 第 2 批 |
| 9 | L-1 | Anthropic / Responses / Ollama 三条协议不回传 usage → 成本归因为 0、预算护栏失效 | B 超越 | S | server/src/llm/executor.ts:374-375 | ✅ 第 3 批 |
| 10 | L-2 | 除 Anthropic 外全部协议没有请求级输出上限，`maxTokens` / `defaultMaxTokens` 是死配置 | A 追平 | M | server/src/llm/executor.ts:287-329 | ✅ 第 3 批 |
| 11 | L-3 | 上下文窗口只查内置目录，用户登记模型的 `contextWindow` 被忽略 | A 追平 | S | server/src/services/sessions.ts:2236 | ✅ 第 3 批 |
| 12 | L-6 | 只有 180s 总超时，没有空闲 watchdog；提前退出不 cancel 上游响应体 | A 追平 | M | server/src/llm/executor.ts:115 | ✅ 第 2 批 |
| 13 | T-2 | `effect: 'allow'` 规则直接跳过审批闸门（权限模型被自己绕过） | A 追平 | S | server/src/services/toolPermissions.ts:814-816 | ✅ 第 1 批 |
| 14 | T-3 | MCP stdio 子进程继承完整 `process.env`，与 P0-5 的 env 白名单自相矛盾 | A 追平 | S | server/src/mcp/client.ts:89-90 | ✅ 第 1 批 |
| 15 | T-4 | 沙箱辅助进程缺失时静默降级为无限制 spawn | A 追平 | S | server/src/sandbox/helper.ts:9 | ✅ 第 1 批 |
| 16 | T-5 | Windows Job Object 显式允许子进程脱离作业（`SILENT_BREAKAWAY_OK`） | A 追平 | S | shell/sandbox-helper/src/main.rs:147-148 | ✅ 第 1 批 |
| 17 | U-1 | 本机 `/api` 代理把 origin fence 与 Bearer 同时短路，未信任 HTML 可经 WebSocket 拿到真 PTY | A 追平 | M | src/features/preview/FilePreview.tsx:416 | ✅ 第 1 批 |
| 18 | U-2 | 更新链关闭了签名校验，且 after-pack 用 Rust launcher 顶替了 Electron 主程序 | A 追平 | S | package.json:263 | ✅ 第 5 批 |
| 19 | X-1 | 回合内压缩的摘要不落库，下一轮从零开始 | B 超越 | S | server/src/services/sessions.ts:2355 | ✅ 第 3 批 |
| 20 | X-2 | 摘要输入被硬切 12,000 字符，超出部分静默蒸发 | A 追平 | M | server/src/index.ts:3347-3350 | ✅ 第 3 批 |
| 21 | X-3 | 工具结果截断只留头，尾部（错误/退出码/结论）被丢弃，且无落盘 | A 追平 | M | server/src/services/sessions.ts:3281 | ✅ 第 2 批（=G-2） |
| 22 | X-4 | token 记账只算输出，预算与配额全部失真 | A 追平 | S | server/src/services/sessions.ts:2520-2526 | ✅ 第 3 批 |

### 4.2 按领域分布

- **内核编排与 RPC 主链路**（3 条）：C-1 远程 A2A 协议不匹配：`agent.task` 静默返回空成功；C-2 两条 fetch 路径的 SSRF 守卫不一致：`browser.inspect` / `browser.fetch` 可打内网；C-3 取消信号不传给子智能体：点「停止」后子任务继续跑满 600s
- **上下文与记忆治理**（4 条）：X-1 回合内压缩的摘要不落库，下一轮从零开始；X-2 摘要输入被硬切 12,000 字符，超出部分静默蒸发；X-3 工具结果截断只留头，尾部（错误/退出码/结论）被丢弃，且无落盘；X-4 token 记账只算输出，预算与配额全部失真
- **模型接入与路由**（4 条）：L-1 Anthropic / Responses / Ollama 三条协议不回传 usage → 成本归因为 0、预算护栏失效；L-2 除 Anthropic 外全部协议没有请求级输出上限，`maxTokens` / `defaultMaxTokens` 是死配置；L-3 上下文窗口只查内置目录，用户登记模型的 `contextWindow` 被忽略；L-6 只有 180s 总超时，没有空闲 watchdog；提前退出不 cancel 上游响应体
- **工具 / 权限 / 沙箱 / 审计**（4 条）：T-2 `effect: 'allow'` 规则直接跳过审批闸门（权限模型被自己绕过）；T-3 MCP stdio 子进程继承完整 `process.env`，与 P0-5 的 env 白名单自相矛盾；T-4 沙箱辅助进程缺失时静默降级为无限制 spawn；T-5 Windows Job Object 显式允许子进程脱离作业（`SILENT_BREAKAWAY_OK`）
- **Bots / 自动化 / 工作流**（2 条）：B-1 连接器入站鉴权：飞书无签名校验 + sender 可伪造 + 全链路无限流；B-2 工作流 checkpoint 人工闸门：定时运行 / 审批超时会静默自动通过
- **前端与桌面壳**（2 条）：U-1 本机 `/api` 代理把 origin fence 与 Bearer 同时短路，未信任 HTML 可经 WebSocket 拿到真 PTY；U-2 更新链关闭了签名校验，且 after-pack 用 Rust launcher 顶替了 Electron 主程序
- **工程化 / 测试 / 发布 / 性能**（1 条）：E-1 把 `release:gate --strict` 与 `sca` 接进真实发布链（现在只存在于 package.json）
- **DSH 内核未接线能力（追平清单）**（2 条）：G-1 Windows 写入沙箱：内核有 OS 级写限制，Wexora 只有进程树隔离；G-2 工具结果 spill：Wexora 现在直接丢弃大输出，内核落盘让模型自己取

### 4.3 为什么这个顺序

1. **先收敛信任边界（T-2、T-3、C-2、U-1、U-9，加 T-1 的输入合成缺陷）**——它们可被提示词注入直接触发，是当前唯一能导致静默外泄或拿到真 PTY 的路径；且六处同源，统一修法（第 2.1 节）比逐条修补更快。
2. **再修静默失败（C-1、X-1、B-2）**——它们不崩、不报错，但会让上游所有质量措施失效（模型基于空结果继续推理、摘要白烧、人工闸门自动通过）。
3. **然后补计量（L-1、X-4、L-4）**——成本与 token 是预算护栏、eval 门禁、灰度回滚的唯一输入；计量错了，上面三层全部失效。
4. **最后修执行内核（G-2、G-4、G-5、G-3、T-4）**——这四条决定长任务能不能跑完，工作量集中在 S–M，可以并行。

---

## 分领域详情

以下 8 节是各领域的完整条目。每条包含：类型 / 现状（带 `文件:行号` 证据）/ 问题 / 目标形态 / 超越点 / 优先级与工作量 / 验证方式 / 风险。P2、P3 条目为控制篇幅省略了「验证 / 风险」两行（其优先级与工作量见[第 3 节总表](#3-总表)）。

领域顺序：内核编排 → 上下文记忆 → 模型路由 → 工具安全 → Bots 自动化 → 前端与桌面壳 → 工程化 → DSH 未接线能力。
---

## 5. 内核编排与 RPC 主链路

### 领域结论

1. **「多智能体运行时」不是一套，是四套并行实现，且互不相通。** `SubagentService`（父子会话 + `subagents.json` + 内存 waiters + `Semaphore(4)`）、`BotWorkerService`（`bot-workers.json` + 250ms 轮询 + 独立状态机）、`remoteAgents`（裸 `fetch`）、`orchestrator`（角色轮转，跑在 subagent 之上）各自持有状态文件、状态枚举、完成判定与重试；`workflow` 的 `subagent` 节点又走 `runAndWait` 的第 5 条调用路径。DSH 只有**一个** `ctx.subagents` seam：具名 provider 注册表 + 版本化 `subagent/descriptor` 事件 + `subagent/start|end` 生命周期事件对（`dsh-subagent/README.zh.md:9-33,92-96`）。Wexora 缺的不是能力面，是**接缝**。
2. **权限/兼容性声明大面积「声明了但没接线」**，共 4 处死字段：预设 `permissions.sandbox` / `permissions.writeScope` / `permissions.network`（`agentPresetSchema.ts:539-543` 计算后无人消费）、子智能体能力交集的 `sandbox`（`subagentCaps.ts:55` 算了但 `runAndWait` 没有该参数）、`resourceRegistry.minClientVersion`（`resourceRegistry.ts:33` 只存不校验）。而同一批文件里 `tools` / `writeScope`（子智能体级）是真接线的 —— 说明这是**接线遗漏**，不是设计取舍。
3. **会话主链路有 3 处用户可感知的断点，且都是「已有能力没接上」而非「没有能力」**：① 中止回合的部分回复只进 `record.messages`、不进 `llmMessages`（`sessions.ts:2594-2607`），下一轮模型看不到用户刚看到的内容；② 浏览器实际使用的 WS 下行**没有断线续传**（`server.ts:593-601`），而 SSE 那条没人用的路径才有 replay + 断档 409（`server.ts:348-370`）；③ `session_queue` 里 `starting` 状态的项跨重启**永久卡死**且无法编辑/撤回（`sessionQueue.ts:77-91,136,148`）。
4. **远程 A2A（P4-8）是静默不通的**：`remoteAgents.runRemoteTask` 发的是裸 body `{prompt,context,tools}`（`remoteAgents.ts:100-108`），而服务端 unary 路由强制要求 `ClientRequest` 信封（`server.ts:468-483`）→ 返回 HTTP 200 + `result.ok=false`，客户端只看 `result.status`（`remoteAgents.ts:114-124`）→ **判定为成功并返回空文本**。同时 `agent.task` 完全忽略 `tools`（`methods.ts:1316-1342`）。
5. **取消/预算/并发三条护栏都只接了一半**：`task` / `task_parallel` / `orchestrate` 都不把父回合的 `AbortSignal` 传给子智能体（`index.ts:947,1097,1245`），而 workflow 的 `runSubagent` 传了（`index.ts:546-550`）、`runOnce` 也支持（`subagents.ts:539-557`）→ 用户点「停止」后子智能体仍会跑满 600s 默认超时；子智能体并发上限是硬编码 `new Semaphore(4)`（`subagents.ts:101`），预设的 `subagents.maxConcurrent` 只收紧 `task_parallel` 的 worker 数（`index.ts:1059-1063`），对全局信号量无效。
6. **巨石文件的接缝是清楚的**，且 `index.ts` 的 4181 行里真正属于「装配」的只有 `main()`（202-4181 中约 200-700 行），其余是 40+ 个工具定义 + 10 个域的增强回调。`sessions.ts` 3592 行里 2003-3132 是单个 `prompt()`（1129 行，含 4 层嵌套循环）。`registry.ts` 2455 行里 1534-2378 是 `registerCoreTools()` 一个方法（844 行），且 630-975 的 web 抓取栈与 `browserFetch.ts`（345 行）**重复实现**。

---

### 优化点

### C-1 远程 A2A 协议不匹配：`agent.task` 静默返回空成功
- 类型：**B 超越**（跨机多智能体编排面，DSH 的 ACP 远程子代理仍是 one-shot 且不可枚举，见 `dsh-subagent/README.zh.md:152`）
- 现状（证据）：
  - `server/src/services/remoteAgents.ts:100-108` —— `fetch(\`${agent.baseUrl}/api/agent.task\`, { body: JSON.stringify({prompt, context, tools}) })`，**裸 body，没有 `ClientRequest` 信封**。
  - `server/src/server.ts:468-483` —— unary 路由要求 `isClientRequest(parsed)`（`{type:'client-request',rpcId,method,payload}`）且 `parsed.method === path`；不满足时回 **HTTP 200** + `result:{ok:false,error:{code:'bad-request'}}`。
  - `server/src/services/remoteAgents.ts:110-124` —— 只判 `response.ok`（HTTP 层）与 `result.status`；`result.status === undefined` 时落到 `remoteAgents.ts:125-131` 的 `return { ok: true, text: '' }`。
  - `server/src/methods.ts:1328-1330` —— `agent.task` 只读 `payload.prompt` / `payload.context`，**`tools` 被完全忽略**（`RemoteTaskInput.tools` 在 `remoteAgents.ts:80` 声明、`:106` 发送，服务端不消费）。
- 问题：跨机派发 100% 失败，但调用方（`index.ts:877-898` 的 `task` 工具 `remote` 分支）看到的是「远程任务完成，无输出」而不是错误。模型会把空结果当作远端结论继续推理，且不报错 → 不可发现、不可重试。`tools` 不生效意味着远端拿到的是完整工具面，与本地 `task` 的 `toolAllowlist` 语义不一致（越权面）。另外 `agent.task` 每调用建一个会话且**从不回收**（`methods.ts:1322`），10 分钟超时用 500ms 忙轮询（`methods.ts:1333-1340`）。
- 目标形态：
  1. `runRemoteTask` 改发信封：`{type:'client-request', rpcId, method:'agent.task', payload:{prompt, context, tools, budget}}`，并解析 `parsed.result.ok === false` → 返回 `{ok:false, error: parsed.result.error.message}`；`result.ok === true` 才取 `value`。
  2. `agent.task` 消费 `tools`：`sessions.setSubagentCaps(sessionId, { tools })` + `setBudget`；并在 `finally` 里 `sessions.remove(sessionId)`（一次性会话，跑完即删），超时改为等待 `turn/end` 事件而非轮询。
  3. 增加 `agent.task` 的幂等键（调用方传 `requestId`，服务端去重），避免网络重试产生重复会话。
- 超越点：DSH 的远程子代理（ACP）**仍为一次性且无法通过追踪枚举**，且需要「独立的 Activation 所有权约定 + 经认证的控制」才能支持可继续子代理（`dsh-subagent/README.zh.md:152`）。Wexora 可以把 `agent.task` 做成**带幂等键 + 预算继承 + 结果回执**的跨机一次性委派，并复用本地 `subagent/result` 帧语义，这是 DSH 明确留白的地方。
- 优先级：**P0**（正确性：静默假成功会污染模型推理）｜ 工作量：**M**
- 验证：`node server/scripts/verify-p4.mjs` 增用例：起两个后端实例（不同 port），A 配 `remoteAgents` 指向 B，断言 ① 裸 body 场景返回 `ok:false` 且带 `bad-request`；② 信封场景返回真实文本；③ 远端会话在返回后已从 `session.list` 消失；④ `tools:['read_file']` 时远端 `run_command` 被拒。
- 风险与依赖：需要确定「远端」的信任模型（见 C-1 的 baseUrl 白名单）；改协议要同步 `scripts/check-protocol-compat.mjs`。

### C-2 两条 fetch 路径的 SSRF 守卫不一致：`browser.inspect` / `browser.fetch` 可打内网
- 类型：**B 超越**（安全面，DSH 的网关不做 URL 抓取，这是 Wexora 自有 RPC 面）
- 现状（证据）：
  - `server/src/tools/registry.ts:661-683` —— `assertPublicUrl()`：协议白名单 + 字面量私网段（`isPrivateIp` `:637-653`，覆盖 `127/8`、`10/8`、`172.16/12`、`169.254/16`、CGNAT、`::ffff:` 映射）+ DNS 解析后逐地址复查；`registry.ts:713` 再叠 `isHostAllowed()`（域名 allowlist）。
  - `server/src/services/browserFetch.ts:238-280`（`inspectUrl`）与 `:283-` （`fetchPage`）—— **只有 `isHttpUrl()`（`:58-60`）**，没有 `assertPublicUrl`、没有 `isHostAllowed`、没有私网判断。
  - `server/src/methods.ts:567-589` —— `browser.inspect` / `browser.fetch` 直接把用户 URL 交给上述两个函数，仅校验 `^https?://`。
- 问题：同一个后端里两条抓取路径的安全等级不同。`browser.fetch` 会把响应体原文回传给渲染进程，因此可以：① 读 `http://127.0.0.1:<port>/api/*`（用 bearer token 之外的路径，如 `/api/health`、`/api/share/<token>`）绕过后端鉴权读数据；② 读云元数据 `http://169.254.169.254/`；③ 扫描内网端口（`inspectUrl` 返回 status/error，是天然的端口探针）。`web_fetch` 工具反而有完整守卫 → 模型走工具被拦、走 RPC 不被拦。
- 目标形态：
  1. 把 `assertPublicUrl` + `isPrivateHost` + `isHostAllowed` 抽成 `server/src/services/urlGuard.ts`，导出 `assertFetchableUrl(url, { allowPrivate?: boolean })`；`browserFetch.inspectUrl/fetchPage` 在发起请求前调用，`registry.ts:705/732` 改为复用同一函数（消除两份实现）。
  2. `browser.fetch` 增加 `maxBytes` 硬上限（默认 2MB）+ 只回 `text/*` / `application/json` + **不转发任何请求头**（尤其禁止把本机 `Authorization` 带给目标）。
  3. `browser.inspect` 对私网目标返回 `{ok:false, error:'NETWORK_BLOCKED'}` 而不是 `status`。
- 超越点：DSH 网关根本不代抓 URL，所以这是 Wexora 独有的攻击面；把它收敛成**单一守卫 + 双路径共用**，比 DSH 现状更安全（DSH 无此面，也无此风险）。
- 优先级：**P0**（安全：本机 SSRF → 读后端数据 / 内网探测）｜ 工作量：**S**
- 验证：`npm run verify:browser` 增用例：`browser.fetch({url:'http://127.0.0.1:1/'})` 与 `browser.inspect({url:'http://169.254.169.254/'})` 必须返回 `NETWORK_BLOCKED`；`http://2130706433/`、`http://[::ffff:127.0.0.1]/` 同样被拒（对齐 `registry.ts:657-659` 已覆盖的写法）。
- 风险与依赖：抽函数会动 `registry.ts`（2455 行巨石），需先做 C-14 的接缝拆分或至少保证 `registry.ts` 只改 import；`WEXORA_TOOL_ALLOW_PRIVATE_HOSTS=1` 的语义要明确是否对 RPC 路径同样生效（建议：不生效，RPC 面永远禁止私网）。

### C-3 取消信号不传给子智能体：点「停止」后子任务继续跑满 600s
- 类型：**B 超越**（运行时治理；DSH 把 `signal` 定为一次性 `start` 的**必填**规范取消通道，`dsh-subagent/README.zh.md:29`）
- 现状（证据）：
  - `server/src/index.ts:947-966`（`task`）、`:1097-1108`（`task_parallel` 每个子任务）、`:1245-1255`（`orchestrate` 的 runner）—— 三处 `subagents.runAndWait(...)` **都没有 `signal`**。
  - 对照 `server/src/index.ts:546-550` —— workflow 的 `runSubagent` **传了** `signal`；`server/src/services/subagents.ts:434` 声明了 `signal?: AbortSignal`，`:539-557` 实现了 abort → `sessions.cancel(childSessionId)`。
  - `server/src/services/toolPermissions.ts:966-968` —— `currentToolSignal()` 已经能从 ALS 拿到当前回合的取消信号（`runWithToolSignal` `:962-964` 由 `sessions.ts:2414` 包裹）。
- 问题：能力齐全、调用点漏接。后果可量化：`runOnce` 默认超时 `timeoutMs = 600_000`（`subagents.ts:503`），所以用户按「停止」后，已派发的子智能体**平均还要跑最多 10 分钟**，继续消耗 token / 成本 / 写文件；`task_parallel` 一次最多 8 个子任务（`index.ts:1054`）会一起失控。`orchestrate` 更糟：`runOrchestration` 的 `maxRounds` 默认 3、每角色一次 `runAndWait`（`index.ts:1212,1245`），一次编排最多可派 6 角色 × 3 轮 = 18 个子任务，取消后全部继续。而 workflow 路径已经正确，说明这是遗漏而非设计。
- 目标形态：
  1. 在 `task` / `task_parallel` / `orchestrate` 的 `run()` 开头取 `const signal = currentToolSignal()`，透传给每个 `runAndWait`；`task_parallel` 再叠一层 `AbortSignal.any([signal, perTaskController.signal])`，任一子任务失败时可选取消其余（新增 `failFast` 入参，默认 true）。
  2. `runOrchestration` 增加 `signal` 入参：每轮每个角色调用前 `signal.throwIfAborted()`，捕获后返回 `status:'failed'` + `error:'orchestration-aborted'`（`orchestrator.ts:140-147` 的入参类型要加）。
  3. 取消时把 `subagent/result` 的 `status` 置为 `aborted` 并在父会话推一条可见提示（复用 `subagents.ts:201-211` 的 progress 通道）。
- 超越点：DSH 的取消语义是「取消收敛期间存在唤醒缺口」（`dsh-subagent/README.zh.md:155`），Wexora 可以做到**父回合 signal → 子会话 cancel → 父会话 result 帧**的端到端闭环，并在 `task_parallel` 上提供 `failFast`，这是 DSH 一次性 `SubagentRun` 没有的编排层语义。
- 优先级：**P0**（正确性 + 成本：失控子任务持续烧钱/写文件）｜ 工作量：**S**
- 验证：`node server/scripts/verify-subagents.mjs` 增用例：用 `mock-llm.mjs` 起一个长回合子任务，父回合 2s 后 abort，断言 ① 子会话 `state === 'idle'`；② 子会话 `tokenUsageOf` 不再增长；③ 父会话收到 `subagent/result{status:'aborted'}`。`orchestrate` 用例断言取消后 `usage.tokens` 停止增长。
- 风险与依赖：`currentToolSignal()` 只在 `registry.run` 的 ALS 里存在，`orchestrate` / `task` 是工具 → 可用；但 `subagents.runAndWait` 也被 `workflow` 调用（已传 signal），改签名要保持向后兼容。

### C-4 中止回合的部分回复不进模型上下文
- 类型：**B 超越**（DSH 明确做了 `interrupted: true` 锚点，`dsh-agent-loop/README.zh.md`「每次提供方调用成功结束时…轮次取消打断流式输出时…追加一个带 `interrupted: true` 的锚点…使下一次请求包含用户看到的内容」）
- 现状（证据）：
  - `server/src/services/sessions.ts:2594-2607` —— `turnFailure !== undefined` 分支把已收到的块写进 `record.messages`（`:2603`）并发 `assistant/message` 事件（`:2604`），**但没有 push 到 `llmMessages`**。
  - `server/src/services/sessions.ts:2942-2946` —— 失败/中止回合落库走 `sanitizeFailedHistory(llmMessages)`，而 `llmMessages` 里没有这段正文。
  - 对照 `server/src/services/sessions.ts:2577-2583` —— 只有「流式抛错」这条路径才把 `partialText` push 进 `llmMessages`；`finish{reason:'aborted'}`（`:2539-2545`）走的是上一条路径。
  - 对照 `server/src/services/sessions.ts:3361-3388` —— `sanitizeFailedHistory` 对未配对的 `tool_call` 是**直接丢弃**（`:3375` / `:3380-3382`），不留下「结果未知」的标记。
- 问题：用户点「停止」时看到的半截回复，下一轮模型完全看不到 → 模型会重复刚说过的话、或以为任务还没开始；同时被丢弃的未配对 `tool_call` 让模型**不知道某个写/执行类工具是否已经执行过**，可能重复执行副作用（这正是 DSH 用 `TOOL_OUTCOME_UNKNOWN` 结果解决的问题，见 `dsh-session-checkpoint-policy/README.zh.md`「恢复会提供模型可见的 `TOOL_OUTCOME_UNKNOWN` 结果…要求对可能有副作用的调用验证状态或请求用户确认」）。
- 目标形态：
  1. 在 `:2594` 分支里，若 `contextText.trim().length > 0`，push `{ role:'assistant', turn, content: contextText, interrupted: true }`（**不带 `tool_calls`**，保持协议合法），并在事件里带 `interrupted: true`。
  2. `sanitizeFailedHistory` 对「有 `tool_call` 无 `tool` 结果」的调用，不静默丢弃，而是补一条 `{ role:'tool', tool_call_id, content:'（TOOL_OUTCOME_UNKNOWN：上一次中断发生在此工具调用之后，结果未知；如为写/执行类操作请先核实状态再重试。）' }`；只对 `TOOL_PERMISSIONS[name].category === 'read' | 'meta'` 的调用补「可安全重试」的措辞。
  3. 增加 `interrupted` 字段的持久化（`LlmMessage` 加可选字段），`prepareHistory` 原样保留。
- 超越点：DSH 的 `TOOL_OUTCOME_UNKNOWN` 是**会话恢复**时的语义（`dsh-session` 负责），Wexora 可以在**用户主动停止**这个更高频的场景先做，并且能进一步做「副作用意图账本」：在 `write_file` / `run_command` 执行前落一条 `tool/intent` 事件（含幂等键），恢复时按账本判定「已派发未回执」，这是 DSH 明确说「以持久方式记录执行意图，而非为通用副作用提供恰好一次保证」（`dsh-session-checkpoint-policy/README.zh.md`「已知限制」）的下一步。
- 优先级：**P1**（正确性 + 用户可感知：停止后模型行为错乱）｜ 工作量：**M**
- 验证：`node server/scripts/verify-p1-session.mjs` 增用例：mock LLM 输出 3 段文本后挂起 → `session.cancel()` → 断言 ① `session.history` 有 `assistant/message`；② 下一轮 `LlmExecutor` 收到的 `messages` 最后一条 assistant 正文等于用户看到的前缀；③ 未配对 `tool_call` 场景下下一轮含 `TOOL_OUTCOME_UNKNOWN`。
- 风险与依赖：补 `tool` 结果会改变 `llmMessages` 形状，需同步 `scripts/check-protocol-compat.mjs`；`TOOL_OUTCOME_UNKNOWN` 文案不要写死英文，走 `errorKinds`。

### C-5 浏览器实际使用的 WS 下行没有断线续传
- 类型：**B 超越**（DSH 的 `events.mux` 是 SSE，本身带 `Last-Event-ID`；Wexora 自研了 WS 下行却没给它续传）
- 现状（证据）：
  - `server/src/server.ts:593-601` —— `acceptDownlink(...)` 里只 `eventBus.subscribe(stream, ...)`，**没有 replay、没有 since、没有断档检测**。
  - 对照 `server/src/server.ts:348-370` —— SSE 路径解析 `Last-Event-ID` / `?since=`，调 `eventBus.hasGap()` 命中则回 **409** 让客户端全量重建。
  - `server/src/server.ts:172-226`（`openSse`）—— 先 `eventBus.replay(stream, since)` 补发再订阅，并有 4MB 背压 + 30s 宽限。
  - `server/src/services/events.ts:77-98` —— `replay()` / `hasGap()` 已实现且注释写明「配合 SSE 的 `Last-Event-ID` 使用」。
  - `shell/src/main.ts:863` —— 注释确认「客户端的下行是两条**只发不收的 WebSocket**（`/api/events.mux`、`/api/events.host`）」。
- 问题：断线续传、断档检测、重放窗口这三件事**只在没人用的 SSE 路径上实现了**。桌面客户端走 WS，因此：后端重启 / 网络抖动 / 渲染进程休眠后，客户端丢掉窗口期内的所有帧，且没有任何信号告诉它「你丢了」——`session/queue`、`session/projection`、`host/session-status` 这些**增量帧**会永久不一致，只能等下一次全量 `session.list`。REPLAY_WINDOW=2000（`events.ts:20`）的缓冲也因此对真实客户端完全无效。
- 目标形态：
  1. WS 握手 URL 支持 `?since=<seq>`（与 SSE 同参），`acceptDownlink` 在 `subscribe` **之前**先 `link.send` 重放 `eventBus.replay(stream, since)`；`hasGap` 命中时发一帧 `{type:'server-request', method:'event/gap', payload:{since, current}}` 后 `link.close()`，客户端据此丢弃本地投影并全量重建。
  2. 帧里带上 `seq`（现在 `publish` 的 `seq` 只用于 SSE `id:`，WS 帧里没有），客户端才能自己判重/判序。
  3. 复用 `openSse` 的背压策略（4MB / 30s 宽限）到 `acceptDownlink`（现在只有 `sock.writableLength > 4MB` 立即断开，`ws.ts:226-229`，没有宽限）。
- 超越点：DSH 只有 SSE 一条下行（且 README 明确「没有协议版本字段」），Wexora 有 WS + SSE 两条；把续传做成**两条下行共用的事件游标契约**（`since` + `gap` + `seq`），并让 `session/projection` 的水位（见 C-12）与之对齐，是 DSH 没有的「双传输一致性」设计。
- 优先级：**P1**（用户可感知：重连后队列/投影/状态不一致）｜ 工作量：**M**
- 验证：`node server/scripts/test-ws.mjs` 增用例：连上 WS → 收 N 帧 → 主动断开 → 服务端再发 M 帧 → 用 `?since=` 重连，断言补齐 M 帧且 `seq` 连续；把 `REPLAY_WINDOW` 临时调到 2 制造断档，断言收到 `event/gap` 并关链。
- 风险与依赖：帧格式新增 `seq` 字段会被客户端的严格 schema 校验丢弃（`events.ts:4-8` 注释「schemastery 严格校验，解析失败即丢弃」）——需要同步改客户端 bundle，或把 seq 放进 `payload.seq`（不改外壳）。

### C-6 `session_queue` 的 `starting` 项跨重启永久卡死
- 类型：**A 追平**（DSH 的 queued 输入是 `agent/inbox` 的持久化事件流 + `session/queue` 快照，`dsh-host-apiproxy/README.zh.md`「待处理的 queued 输入属于实时控制平面约定…网关根据持久 `agent/inbox/spliced` 变化派生完整的 `next-turn` 队列」；Wexora 的持久化缺了状态归一化）
- 现状（证据）：
  - `server/src/services/sessionQueue.ts:77-91` —— `load()` 只做 `Array.isArray` 过滤，**不归一化 `status`**；`starting` 原样保留。
  - `server/src/services/sessionQueue.ts:118-120` —— `pending()` 只取 `status === 'pending'`，所以 `starting` 项永远不会被 `claim()`（`:185-193`）再次领取。
  - `server/src/services/sessionQueue.ts:136` / `:148` —— `update()` / `remove()` 都要求 `row.status === 'pending'`，因此卡死项**既不能编辑也不能撤回**。
  - `server/src/services/sessionQueue.ts:123-132` —— `list()` 却返回 `pending || starting`，所以 UI 上一直显示这条消息，形成「看得见、动不了、永远不执行」。
  - `server/src/services/sessions.ts:1351-1370` —— `dispatchQueue()` 只在回合收尾 `finally`（`:3105`）和 `queueResume`（`:1346`）调用，**启动时不调用**；`repairRunning()`（`:492-505`）只把 `running` 归一为 false，不处理队列。
- 问题：进程在「已 claim、回合未结束」时被强杀（这正是 `starting` 的定义），重启后该队列项成为不可回收的孤儿。文档声称「持久化到 `session_queue.json`，刷新 / 重启后不丢」（`sessionQueue.ts:9`），实际是「重启后卡住」。同时 pending 项在启动后也不会自动派发，要等用户再发一条消息触发一次回合收尾才会被领走。
- 目标形态：
  1. `load()` 里把 `status === 'starting'` 归一为 `'pending'`（并记一条 `session/queue-requeued` 事件），语义与 `repairRunning()` 对齐。
  2. `SessionService` 构造末尾（`sessions.ts:439-441` 之后）对所有有 pending 项的会话调用 `dispatchQueue`（或至少 `publishQueue`），让重启后的队列立刻可见/可执行。
  3. 给 `queueRemove` 增加对 `starting` 的兜底（若该会话当前无 in-flight 回合则允许删除），避免再次出现不可回收项。
- 超越点：追平 DSH 的 inbox 语义（`agent/inbox/spliced` 让「插入/编辑/移除/领取/取消」都能通过同一组 splice 坐标回放，`dsh-agent-loop/README.zh.md`）。Wexora 可以进一步把 `session/queue` 从「自研 JSON 数组」升级为**会话事件流上的 `queue/spliced` 事件**，这样队列天然可审计、可跨重启重放，且与 C-5 的续传游标一致。
- 优先级：**P1**（正确性：用户消息永久丢失且无法清理）｜ 工作量：**S**
- 验证：`node server/scripts/verify-session-repair.mjs` 增用例：写入 `{items:[{status:'starting',...}]}` 到 `session_queue.json` → 重启 `SessionService` → 断言 `queueView().items[0].status === 'pending'` 且可被 `queueRemove` 删除；另一用例断言 pending 项在构造后被 `dispatchQueue` 领取。
- 风险与依赖：归一化会改变「重启后队列项从 starting 回到 pending」的语义，需在 `session/queue` 帧里让客户端知道（否则 UI 会看到消息「重新排队」）。

### C-7 会话搜索是线性扫描，`hasMore` 永远为 false
- 类型：**A 追平**（DSH 有 `ctx.sessionQuery` + `dsh-session-query-sqlite` 的 SQLite FTS5 后端）
- 现状（证据）：
  - `server/src/services/sessions.ts:638-662` —— 双重循环：外层遍历所有会话，内层 `[record.title, ...record.messages.map(m => m.content)]` 逐条 `toLowerCase().indexOf(needle)`；命中 20 条即 `break`（`:659`）。
  - `server/src/services/sessions.ts:661` —— `hasMore: false` **硬编码**，没有任何分页游标。
  - 对照 DSH：`dsh-session-query-sqlite` 的 description 是「Concrete ctx.sessionQuery backend with SQLite FTS5 search」；`dsh-host-apiproxy/README.zh.md` 记录网关契约「向 `ctx.sessionQuery` 请求**全局排序后**的当前内容视图…直到获得至多 20 个可见会话/snippet 对…提供方分页初始请求 20 个命中；如果第一页请求因这一上限被拒绝，网关会依次降级 10、5、2、1，并在续传和陈旧世代重启中借用探测所得的页面大小…snippet 最多包含 240 个 Unicode 码点」。
- 问题：① 复杂度 O(会话数 × 消息数 × 平均长度)，且**无命中时是全表扫描**——命令面板（`src/features/chat/command-palette.tsx:192` 调用 `session.search`）每次输入都触发一次；② 无排序（DSH 是全局排序），命中顺序取决于 `records` 数组顺序；③ `hasMore` 恒 false，调用方无法翻页，20 条之后的结果**永远不可达**；④ 无高亮位置（只有 ±40 字符的 snippet）。
- 目标形态：
  1. `session.search` 增加 `{query, cursor?, limit?}`，返回 `{items, nextCursor, hasMore}`；排序键 = `updatedAt desc` 为主、命中字段权重（title > user > assistant > tool）为辅。
  2. 建立倒排索引：会话分片写入时同步维护 `search-index.json`（或直接用 `node:sqlite` 的 FTS5，Node 22+ 内置），索引按 `sessionId` 增量更新，删除会话时同步删除。
  3. snippet 按 DSH 契约限制 240 码点并返回命中 `offset`，让前端能高亮。
- 超越点：追平 DSH 的 `sessionQuery` 分页/排序契约。Wexora 可以额外做 DSH 没有的**跨会话聚合**：把 `task` / `subagent` 产生的子会话也纳入索引（DSH 的 `session.search` 只覆盖 `session.list` 所列会话），并给出「这条结论出现在哪个子任务里」的溯源。
- 优先级：**P1**（用户可感知：会话多了以后搜索变慢且翻不到第二页）｜ 工作量：**M**
- 验证：`node server/scripts/verify-p1-session.mjs` 增用例：造 30 个会话各 50 条消息，断言 ① `hasMore === true` 且 `nextCursor` 非空；② 翻完所有页能取到全部 30 条；③ 命中按 `updatedAt` 降序；④ 无命中查询在 200ms 内返回（索引路径）。
- 风险与依赖：引入索引文件要纳入 `backup.ts` 的备份清单与 `tenant` 目录（`paths.ts:48-52` 已自动覆盖）；`node:sqlite` 需要确认 Electron 打包后的 Node 版本可用性，否则退回 JSON 倒排。

### C-8 子智能体嵌套深度上限跨重启失效
- 类型：**A 追平**（DSH 把 `SessionHeader.delegationDepth` 做成**权威且单调**的持久字段）
- 现状（证据）：
  - `server/src/services/toolPermissions.ts:539` —— `const AGENT_DEPTH = new Map<string, number>()`，纯内存。
  - `server/src/services/toolPermissions.ts:541-549` —— `setAgentDepth` / `getAgentDepth` 只读写这个 Map，无持久化、无恢复。
  - `server/src/services/subagents.ts:504` —— `if (options.depth !== undefined) setAgentDepth(childSessionId, options.depth)`，只在**创建时**写一次。
  - `server/src/index.ts:863-870` / `:1027-1031` / `:1190-1194` —— 三处 `getAgentDepth(parentSessionId)` 判定 `depth >= maxDepth`。
  - 对照 DSH：`dsh-subagent/README.zh.md:56` ——「持久化的 `SessionHeader.delegationDepth` 具有权威性且单调：运行时选项可以增大委派深度，但绝不能将其降到这个下界以下，**因此恢复后的子 agent 不会被重新计为顶层**」。
- 问题：深度只存在于内存。后端重启后，一个**已经存在的子会话**（它的 `SessionRecord` 从分片恢复，`sessions.ts:447-485`）的 depth 归零 → 该子会话再调用 `task` 时 `depth(0) < maxDepth(2)`，可以继续往下派生 2 层。也就是说「最多 2 层嵌套」的约束在每次重启后被重置，一个长驻的深层子会话可以无限套娃。
- 目标形态：
  1. 把 depth 写进持久层：`SessionRecord.delegationDepth?: number`（与 `sessions.ts:59-76` 的 `SessionRecord` 同处），`create()` 时写入、`forkAt()` 时继承（`forkAt` 的 `structuredClone` 已自动带上）。
  2. `getAgentDepth` 改为「内存 Map 优先，回落 `sessions` 的 `delegationDepth`」，并在 `SessionService.load()` 里把分片中的值回填进 Map（或彻底去掉 Map，只读会话记录）。
  3. 语义对齐 DSH：**单调**——恢复时 `max(持久值, 运行时传入值)`，禁止下调。
- 超越点：追平 DSH 的持久深度。Wexora 可以更进一步：把 depth 与 `subagents.json` 的 `entry` 一起持久化（`subagents.ts:34-45` 的 `SubagentEntry` 加 `depth`），这样 `subagent.descendants` 的 `depth`（`subagents.ts:783-798` 现算是运行时遍历层数）与真实委派深度一致，UI 的深度缩进在重启后不会错乱。
- 优先级：**P1**（正确性/资源：深度护栏可被重启绕过，导致递归派生与成本失控）｜ 工作量：**S**
- 验证：`node server/scripts/verify-subagents.mjs` 增用例：创建 depth=2 的子会话 → 落盘 → 重建 `SessionService`（模拟重启）→ 断言 `getAgentDepth(childSessionId) === 2` 且该会话调用 `task` 返回 `TASK_DEPTH_LIMIT`。
- 风险与依赖：`SessionRecord` 加字段是向后兼容的（旧分片缺字段 → 回落 0）；需同步 `verify-session-sharding.mjs`。

### C-9 权限与兼容性声明是死字段（4 处）
- 类型：**A 追平 + B 超越**（DSH 把委派策略做成「写进子 agent 自己日志的 `source:'delegation'` 事件」，见下）
- 现状（证据）：
  1. **子智能体 `sandbox` 算了不用**：`server/src/services/subagentCaps.ts:55-56` 计算 `stricterSandbox` 并写入 `out.sandbox`；`server/src/index.ts:938`（`task`）与 `:1094`（`task_parallel`）把 `template.sandbox` 放进 `declaredCaps`；但 `runAndWait` 的 options（`subagents.ts:410-435`）**没有 `sandbox` 参数**，`runOnce`（`:471-499`）也没有 → `caps.sandbox` 无任何消费点。
  2. **预设 `permissions.sandbox` 不接线**：`server/src/services/agentPresetSchema.ts:540` 给出 `sandbox: config.permissions?.sandbox ?? 'workspace'`，但全仓库只有 `sandbox/helper.ts`（定位辅助进程）与 `toolSandboxEnabled()`（全局开关）真正影响执行，`permissions.sandbox` 无人读取。
  3. **预设 `permissions.writeScope` / `permissions.network` 不接线**：`agentPresetSchema.ts:541-542` 声明了 `writeScope: ['.']` / `network: 'loopback'`；实际写范围只来自子智能体级 `setSubagentCaps`（`subagents.ts:572` → `sessions.ts:833-837` → `index.ts:3285`），网络策略是**进程级全局 allowlist**（`networkPolicy.ts:8,23-28`，无会话维度）。
  4. **`minClientVersion` 只存不校验**：`server/src/services/resourceRegistry.ts:33` 声明「最低客户端版本；不满足时拒绝安装」，`server/src/methods.ts:367` 接收该字段，但全仓库没有任何地方拿它和 `HOST_VERSION`（`methods.ts:89`）比较。
- 问题：这些字段的共同点是**schema 校验通过、UI 能编辑、文档写着「已生效」，但执行路径上没有读取点**。具体风险：① 一个声明 `sandbox:'none'` 的子智能体模板与声明 `sandbox:'full'` 的父会话在能力交集里被判定为「取严」，但运行时子会话拿到的是父会话的**全局**沙箱开关，交集结果被丢弃 → 声明与行为不符；② 预设声明 `network:'loopback'` 的会话仍然可以访问任意域名（只要全局 allowlist 为空）；③ 一个要求 `minClientVersion: '9.9.9'` 的市场条目会被安装到 0.1.0 上并静默失败。对照 DSH：委派边界会 `captureDelegatedPolicyOverrides(parent)` 快照父级沙箱覆盖、把子级审批策略钉成 `'never'`，并把每个值作为 `source:'delegation'` 事件写进**子 agent 自己的日志**，使「子 agent 的生效策略始终可以仅凭其日志重建」（`dsh-subagent/README.zh.md:64`）。
- 目标形态：
  1. `runAndWait` / `runOnce` 增加 `sandbox?: SandboxLevel`，落到**会话级**覆盖：`setSessionSandbox(sessionId, level)`（新 API，与 `setSessionAccessMode` 同构），`registry.ts` 的 `runShell`（`:442-609`）与 `jobs.ts:200-216` 在决定 `sandboxArgvFor` 前读它；`'none'` = 强制不走 helper，`'full'` = 允许 helper 即使全局开关关闭。
  2. `index.ts` 的 `task` / `task_parallel` / `orchestrate` 把 `caps.sandbox` 传给 `runAndWait`；预设的 `permissions.sandbox` 作为**父能力**参与交集（`parentCaps.sandbox`）。
  3. `permissions.writeScope` 注入到主会话：`SessionService.create()` 后按预设写 `setSubagentCaps(sessionId, { writeScope })`（或新增 `setWriteScope`），让 `index.ts:3285` 对普通会话也生效。
  4. `permissions.network` 映射到 `networkPolicy` 的**会话维度**：`isHostAllowed(host, sessionId?)`，非空时取「全局 ∩ 会话」；`registry.ts:713/746` 传入当前会话。
  5. `minClientVersion` 在 `resource.record`（`methods.ts:360-368`）里用 `semver.lt(HOST_VERSION, min)` 拒绝，返回 `RpcFailure('resource-incompatible', ...)`，并写审计。
- 超越点：追平 DSH 的「委派策略写入子 agent 日志、可仅凭日志重建」。Wexora 可以更进一步：把 `sandbox` / `writeScope` / `network` 的**生效值**作为 `source:'delegation'` 事件追加到子会话自己的事件流（复用 `sessions.appendExternal`，`subagents.ts:240` 已有该模式），这样 `subagent.trace` 能直接回答「这个子智能体当时到底被允许做什么」，而 DSH 需要读 header + 描述符两处。
- 优先级：**P1**（安全 + 正确性：声明与行为不符，且 `network`/`sandbox` 是安全边界）｜ 工作量：**M**
- 验证：`node server/scripts/verify-agent-p4.mjs` + `server/tests/subagent-caps.test.ts` 增用例：① 模板 `sandbox:'none'` + 父 `sandbox:'full'` → 子会话实际 `getSessionSandbox === 'none'`；② 预设 `permissions.network:['loopback']` 的会话 `web_fetch('https://example.com')` 被拒、`http://127.0.0.1:8000/` 放行；③ 预设 `permissions.writeScope:['./src']` 的会话写 `./docs/x.md` 被拒；④ `resource.record({minClientVersion:'9.9.9'})` 返回 `resource-incompatible`。
- 风险与依赖：`isHostAllowed` 加会话参数会影响 `customTools.ts:14` / `im.ts` / `mcp.ts:19` 三处调用点（需传会话或保持全局语义）；`setSessionSandbox` 要进 `methods.ts` 的 `session-access-mode` 持久化（`index.ts:296-302` 的恢复逻辑）。

### C-10 子智能体并发与配额上限接线不全
- 类型：**A 追平 + B 超越**
- 现状（证据）：
  - `server/src/services/subagents.ts:101` —— `private readonly semaphore = new Semaphore(4)`，**硬编码 4，无 env、无预设、无会话维度**。
  - `server/src/services/subagents.ts:448-466` —— `runAndWait` 在**整个 `runOnce`（含等待子回合结束）期间**持有信号量，因此 4 是「全局同时运行中的子智能体回合数」，跨所有父会话共享。
  - `server/src/index.ts:1058-1063` —— 预设的 `subagents.maxConcurrent` 只用于收紧 `task_parallel` 的 worker 数（`Math.min(4, args.maxConcurrency, presetMax)`），对全局信号量无效；`task`（单任务）与 `orchestrate`（`index.ts:1245`）完全不受 `maxConcurrent` 约束。
  - `server/src/index.ts:840` —— `task` 工具的 schema 暴露 `maxTokens` 但**没有 `maxCostUsd`**，而 `runAndWait` 支持 `maxCostUsd`（`subagents.ts:428`）→ 模型无法为子任务设成本上限，P5-2 的「双配额」在模型侧只有单配额。
  - 对照 DSH：`dsh-agent-loop/README.zh.md` 的 `maxParallelToolCalls` 默认 10、**per agent**、是 `agent-loop` Settings 段的全部内容、「叠加在该条目之上的用户层无需重启即可限制下一组工具调用，而非正整数的值会在写入时被拒绝」。子智能体并发在 DSH 侧由 provider 自己排队（`dsh-subagent/README.zh.md:48`）。
- 问题：① 4 是写死的，用户/预设都无法调整，且**没有重启即可生效**的路径；② `maxConcurrent` 声明了但只覆盖一个工具，形成「预设写了 2，实际能同时跑 4+」的错觉；③ `task` 不暴露 `maxCostUsd`，模型只能控 token 不能控钱。同时 `sessions.ts:3249-3253` 的 `MAX_PARALLEL_TOOLS`（工具并发，默认 4、上限 16）也是**模块加载时读一次 env**，改配置必须重启，与 DSH 的 live settings 语义不同。
- 目标形态：
  1. `SubagentService` 的信号量改为可配置：构造参数 `maxConcurrent`（默认读 `WEXORA_SUBAGENT_MAX_CONCURRENT`，默认 4），并提供 `setMaxConcurrent(n)`；`index.ts` 启动时从 settings 命名空间 `agent-subagents`（`{ maxConcurrent, maxDepth }`）读取，设置变更时热更新（对齐 DSH 的 live settings 语义）。
  2. 信号量支持**按父会话**分组：`acquire(parentSessionId)`，上限 = `min(全局, 该父会话的 maxConcurrent)`；`presetRuntime.maxConcurrent`（`presetRuntime.ts:48-50`）真正驱动它，而不是只驱动 `task_parallel`。
  3. `task` 工具 schema 增加 `maxCostUsd`（`index.ts:840` 附近），`task_parallel` 的每个子任务同样支持；`orchestrate` 的 `budget.maxCostUsd` 已有（`index.ts:1168-1175`）→ 补齐模型侧一致性。
  4. `MAX_PARALLEL_TOOLS` 从模块常量改为可热读的 settings（新增 `agent-tools` 命名空间 `{ maxParallel: 1..16 }`），默认 10（对齐 DSH 的 `maxParallelToolCalls` 默认 10）。
- 超越点：追平 DSH 的 per-agent 并发 + live settings。Wexora 可以做出 DSH 没有的**分层并发配额**：全局 / 租户（`tenantInfo().limits` 目前是预留空字段，`tenant.ts:20`）/ 父会话 / 预设 四级取小，并让 `usageBySubagent`（`subagents.ts:848-885`）回报「被限流等待了多久」，把并发从黑盒变成可观测指标。
- 优先级：**P1**（用户可感知 + 成本：并发与预算无法按需调整）｜ 工作量：**M**
- 验证：`server/tests/subagent-caps.test.ts` + `node server/scripts/verify-agent-p5.mjs` 增用例：① `setMaxConcurrent(1)` 后两个 `runAndWait` 串行（第二个的 `startedAt` 晚于第一个的 `finishedAt`）；② 父会话 `maxConcurrent:1` 时全局仍允许另一父会话跑 1 个；③ `task` 传 `maxCostUsd:0.0001` 时子任务返回 `status:'error'` 且 `budget.exceeded === true`。
- 风险与依赖：信号量改造要保证 `release()` 在 `finally` 中（`subagents.ts:464-466` 已正确）；按父会话分组需要 `Semaphore` 支持多键，注意 `release()` 的唤醒顺序（现在是 FIFO `queue.shift()`）。

### C-11 缺子智能体生命周期事件对与统一 correlation id
- 类型：**B 超越**（DSH 有 `subagent/start` / `subagent/end` 共享 `runId`，且事件受父作用域约束）
- 现状（证据）：
  - `server/src/services/subagents.ts:199-211` —— 子回合结束只发 `subagent/progress`（appendExternal 到父会话 + `publishMux`）。
  - `server/src/services/subagents.ts:237-253` —— 只发 `subagent/result`；两者都**没有 `runId`**，只有 `childSessionId`。
  - `server/src/methods/subagents.ts:106-108` —— 用量是 `subagent.usage` **拉取式 RPC**，不是事件。
  - `server/src/services/audit.ts:17-38` —— `AuditEntry` 字段为 `time/type/sessionId/actor/target/outcome/data/alert/seq/prev/hash`，**没有 `rpcId` / `turn` / `runId` / `traceId`**。
  - `server/src/services/events.ts:51-53` —— 帧信封是 `{type, rpcId, method, payload}`，**没有时间戳、没有 scope/tenant**。
  - 对照 DSH：`dsh-subagent/README.zh.md:94` ——「服务会为每次一次性运行以及每个已驻留的可继续 Activation 时段发出一对 `subagent/start`/`subagent/end`…这对事件共享由服务生成的 `runId`；`local` 标志…`provider` 字段…运行事件受执行委派的父级作用域约束」；`dsh-invariants` 提供「Registry service for package-owned runtime invariants」；`dsh-session-telemetry-otel` 提供 OTel 导出。
- 问题：① 父会话/UI 只能靠 `childSessionId` 关联「创建 → 进度 → 结算」，无法区分「刚创建」与「已结算」，也无法把一次 `task` 调用（一个 run）与它的多个子回合（多个 turn）区分开——DSH 用 `runId` 解决；② 可观测数据靠 RPC 轮询，父会话在 `task` 阻塞期间拿不到「子任务正在跑第几步」的结构化事件（`subagent/progress` 只在**回合结束**时发，`subagents.ts:180-181` 要求 `type === 'turn/end'`）；③ 审计条目与事件流/用量之间没有 join key：出现一次越权工具调用时，只能按 `time` + `sessionId` 模糊对齐，无法精确定位到哪次 RPC、哪一轮、哪个子任务。
- 目标形态：
  1. 新增 `subagent/start`（创建子会话时，payload `{runId, childSessionId, parentSessionId, mode, label, provider, model}`）与 `subagent/end`（结算时，payload `{runId, status, stopReason, text, usage:{tokens,cost}, durationMs}`）；`subagent/progress` 与 `subagent/result` 复用同一 `runId`。
  2. `runId` 由 `SubagentService` 生成（`subagents.ts:500` 生成 `childSessionId` 处同构），写进 `SubagentEntry`（`:34-45`）并持久化，使重启后仍能对账。
  3. `AuditEntry` 增加可选 `rpcId` / `turn` / `runId`；`tools.run` 的闸门处（`index.ts:3215-3292`，`checkExecutionGate` 在 `:3218`）从 ALS 取当前 rpcId/turn（`ACCESS_MODE_SESSION` 同层的 `AsyncLocalStorage`），审计与 `recordTelemetry` 共用。
  4. 把「子回合进行中」也发事件（`step/start` / `tool/call` 的聚合），让 `task` 阻塞期间 UI 能看到进度，而不是只有结束帧。
- 超越点：追平 DSH 的 `subagent/start|end` + `runId` 事件词汇。Wexora 可以做出 DSH 没有的**审计可回溯**：把 `rpcId / turn / runId` 三者打通后，一条 `permission.granted` 审计能直接定位到「哪个子智能体的哪一轮的哪个工具调用」，而 DSH 的 `subagent/end` 明确「只供观察」（`dsh-subagent/README.zh.md:159`），不影响运行、也不与审计关联。

### C-12 投影水位是进程内 Map，重启后 `seq` 回退
- 类型：**A 追平**（DSH 有持久化投影缓存 + seq 门 + 冷读阶梯）
- 现状（证据）：
  - `server/src/services/todos.ts:158-164` —— `const projectionWatermarks = new Map<string, number>()` + `nextProjectionSeq()` 从 0 自增；注释自己写明「框架的投影 seq 是单元水位，语义一致」。
  - `server/src/services/todos.ts:236-244` —— `publishProjection` 用这个自增序号作为 `session/projection` 帧的 `seq`。
  - `server/src/services/tasks.ts:127-131`、`server/src/services/plans.ts:234-241`、`server/src/services/goals.ts:266-275` —— 同类投影帧。
  - `server/src/services/sessions.ts:586-589` —— 只有 `title` 有持久基线：`session.list` 的 `summary()` 回传 `projections: { asOfSeq: record.seq, values: { title } }`。
  - 对照 DSH：`dsh-session-projection-cache` 的 description 是「Persisted projection cache (ctx.sessionProjectionCache): durable per-session projection checkpoints over the domain data form, throttled write-behind, and the cold-read ladder (cache row + persistence tail replay)」；`dsh-host-apiproxy/README.zh.md` 记录 `session.history` 尾页附带 `projections` 块，`asOfSeq` = 各单元水位共同反映的最后一个事件 seq（空日志为 `-1`），客户端「按 seq 高者胜维护一个按会话的通用值」。
- 问题：`projectionWatermarks` 是进程内 Map，**后端重启后从 1 重新开始**。而客户端（`ProjectionValueStore`）按「只接受 seq 更大的帧」维护值：如果渲染进程没重启（后端单独重启，或 `pnpm dev:server` 热重启），它手里还持有上一次的 seq（例如 47），那么重启后的第一帧（seq=1）会被**静默丢弃** → 任务清单/计划/目标面板显示旧数据，直到某个 seq 超过 47 的帧出现。同时 `session.list` 只给 `title` 播种基线，`todos` / `tasks` / `plans` / `goal` 在冷启动后没有 `asOfSeq` 可对账。
- 目标形态：
  1. 把每个投影单元的水位持久化到会话分片：`SessionRecord.projectionSeq?: Record<string, number>`，`nextProjectionSeq` 改为 `record.projectionSeq[key] = (… ?? 0) + 1` 并随分片落盘（复用 `sessions.ts:521-529` 的 dirty 分片写）。
  2. `session.list` 的 `projections.values` 从「只有 title」扩展为**所有已注册单元**（`title` / `todos` / `tasks` / `plans` / `goal`），`asOfSeq` 取各单元水位的最小值（对齐 DSH 语义）。
  3. 或者更简单且更稳：直接用 `record.seq`（持久、单调）作为投影帧 seq，并在同一事件循环内保证「先 append 事件再发投影」——现在 `todos.ts:216-224` 已经优先复用真实 seq，可统一这条路径。
- 超越点：追平 DSH 的持久投影缓存。Wexora 可以做出 DSH 没有的**投影可回放**：既然 Wexora 的投影帧已经进了会话事件流（`todos.ts:232` 的 `session/event` + `sessionEventSink`），可以把投影缓存做成「事件流 + 水位」的物化视图，冷读时用 `asOfSeq` 之后的 `session/event` 重放补齐，这正是 DSH 的 cold-read ladder（cache row + persistence tail replay）但**不需要额外的缓存文件**。

### C-13 多租户隔离在桌面形态下不可达
- 类型：**B 超越**（DSH 没有多租户概念，这是 Wexora 的差异化面；但「不可达」等于没有）
- 现状（证据）：
  - `server/src/store/paths.ts:26-35` —— `tenantId()` 只读 `process.env.WEXORA_TENANT_ID`，非法值抛错。
  - `server/src/store/paths.ts:48-52` —— `dataDir()` = `<dataRoot>/tenants/<id>`；所有服务经 `ensureDataDir()` 落盘，隔离在目录层是完整的。
  - `server/src/services/tenant.ts:23-31` —— `tenantInfo()` 只读返回，`limits` 是预留空字段（`:20`）。
  - `server/src/methods.ts:895` —— `'tenant.info': async () => tenantInfo()`，**只读，无切换入口**。
  - `shell/src/main.ts:558-566` —— 壳 spawn 后端时只设 `WEXORA_SERVER_HOST/PORT/TOKEN/DATA`，**从不设 `WEXORA_TENANT_ID`**；`grep tenant shell/src` 无任何命中。
- 问题：进程级隔离的代码是完整的（P4-17 / P5-7 的声明成立），但**唯一入口是一个环境变量**，而桌面应用没有让用户设置环境变量的地方 →  shipped 产品里这个能力 100% 不可达。文档把它写成「已落地（进程级）」（`docs/AGENT-OPTIMIZATION-VS-DSH.md:87,95,753`），与「用户摸不到」并存。另外 `limits` 是空预留，意味着即使能切换租户，也没有任何配额（会话数/存储）约束。
- 目标形态：
  1. 新增 settings 命名空间 `tenant`（schema `{ id: string, dataRoot?: string }`），启动时 `index.ts` 读它并覆盖 `WEXORA_TENANT_ID`（`paths.ts:27` 改为「env 优先，其次 settings 文件」）；非法 id 在**设置写入时**就拒绝（而不是启动时抛错），复用 `paths.ts:31` 的正则。
  2. 新增 `tenant.select` RPC（写 settings + 返回 `restartRequired: true`），壳侧在设置页加「数据空间」选择器；切换后壳重启后端（`shell/src/main.ts:552-567` 的 spawn 读同一 settings）。
  3. 实现 `tenantInfo().limits`：`{ sessions?: number, storageBytes?: number }` 从 settings 读；`sessions.create`（`sessions.ts:664-718`）与 `attachment`（`:900-935`）在超限时返回 `RpcFailure('tenant-quota-exceeded', ...)`。
  4. `tenant.info` 扩展返回 `usage: { sessions, storageBytes }`，让 UI 能显示配额水位。
- 超越点：DSH 完全没有多租户概念（单用户本地服务，`dsh-host-apiproxy/README.zh.md` 明确「网关是单用户本地服务」）。Wexora 做出**进程级数据空间 + 配额 + 可切换**，是相对 DSH 的净增能力；把「租户」从环境变量升级为产品概念，是这条差异化真正成立的前提。

### C-14 `/api/session.export` 是硬编码 404 壳，导出面弱于 DSH 的 downloads 面
- 类型：**A 追平**（DSH 的会话导出是宿主侧下载面，非 RPC）
- 现状（证据）：
  - `server/src/server.ts:409-412` —— `if (pathname === '/api/session.export' && (req.method === 'GET' || req.method === 'HEAD')) { sendJson(res, 404, { error: 'not-found', message: 'session export unavailable' }) }`，**无条件 404**，且 `HEAD` 也走同一条。
  - `server/src/services/sessions.ts:1484-1512` —— 真实导出在 RPC `session.export`（`methods.ts:680-683`），只支持 `markdown` / `json`，**单会话、无后代、无媒体目录**；图片以 base64 内嵌进 markdown（`sessions.ts:1497-1502`）。
  - 对照 DSH：`dsh-host-apiproxy/README.zh.md` —— 「会话日志导出是宿主侧的下载面，不是 RPC：`GET /api/session.export?sessionId=…&includeDescendants=true` 流式返回一个 ZIP，其中每个文件都是会话存储工具的逐字原文…根会话放在其原始基础文件名下，每个子代理后代放在 `subagents/<id>/` 下，每个被任何包含的日志引用的图片放在 `media/<attachmentId>.<ext>` 下…`HEAD` 会执行相同的根工作准备，并在没有响应 body 的情况下返回状态与响应头，使浏览器客户端可以在把 GET 交给原生下载管理器前发现流式传输前的失败」。
- 问题：① 一个**永远 404 的 HTTP 路由**留在传输层，是纯壳（`server.ts:409`），任何按 DSH 契约调用的客户端都会拿到 404 且无法区分「没实现」与「会话不存在」；② 导出不含子代理后代 —— 而 Wexora 的多智能体产出大量在子会话里（`subagents.ts` 的 `entries` + 子会话事件），用户导出一个父会话会丢掉所有子任务的实际工作；③ 无 HEAD 预检，前端无法在交给系统下载前发现失败；④ 无 ZIP/流式，长会话的 markdown 一次性进内存。
- 目标形态：
  1. 实现 `GET /api/session.export?sessionId=&includeDescendants=&format=zip|md`：`includeDescendants=true` 时递归 `subagents.listDescendants`（`subagents.ts:762-800`）并把每个后代写成 `subagents/<id>.md`（或 `.json`），附件写 `media/<attachmentId>.<ext>`；用 `archiver`/`fflate` 流式输出，响应头带 `content-disposition`。
  2. `HEAD` 走同一准备逻辑但不写 body，失败时返回 404/500 而不是空 200。
  3. RPC `session.export` 改为调用同一实现（去掉两份逻辑），并让 `/api/session.export` 走 `options` 注入（与 `shares` / `terminal` 同模式，`server.ts:58-90`），避免传输层直接依赖 `SessionService`。
  4. 删除 `server.ts:409-412` 的 404 壳，或改为返回 `501 not-implemented` + 明确 message（如果本期不实现）。
- 超越点：追平 DSH 的 downloads 面（含后代 + 媒体 + HEAD 预检）。Wexora 可以做出 DSH 没有的**分享即导出**：把 `session.share`（`sessions.ts:1552-1560`，现在只回 `/api/share/<token>` 相对路径）与导出合并，生成一个**自包含 ZIP 分享包**（含子代理后代 + 媒体），让「分享一个多智能体任务的完整过程」成为产品能力——DSH 的 `session.share` 不存在，它的分享靠 `session.export` 下载面。

---


---

## 6. 上下文与记忆治理

### 领域结论

1. **压缩环"看起来在跑，实际上每回合白烧一次 LLM 调用"。** 回合内自动压缩（`sessions.ts:2339-2373`）确实会触发并产出摘要，但摘要只写进**内存里的 `llmMessages`**（`:2356-2361`），**从不写回 `record.historySummary`**；回合收尾落库时 `prepareHistory(...).kept` 会把这条 `# 历史摘要` 的 system 消息当普通消息处理，下一轮开头 `historySummary = record.historySummary ?? ''`（`:2248`）读到的是空串。实测（400KB 工具结果 × 60 步）：4 次 `session/compact` 事件、4 次摘要 LLM 调用，`historySummary` 落库为 `""`。这是**正确性 + 成本双损失**，P0。
2. **单条巨型工具输出仍然能打爆窗口，而且截断只留头、丢尾。** 回灌上限 24,000 字符（`sessions.ts:3281-3291`），历史再砍到 20,000（`:3340`、`:3410-3418`）。对 `run_command` / `read_file` 这类"结论与退出码在末尾"的输出，砍尾等于把失败信号砍掉。DSH 的 `dsh-spill-policy` 是**首尾双保留 + 落盘 + 取回指引**，Wexora 连落盘都没有。
3. **token 记账只记输出。** `turnTokens` 只累加 `usage.output_tokens`（`sessions.ts:2520-2526`），`totalTokens`/`budgetTokens` 配额（`:2860`）与子智能体配额（`subagents.ts:596-606`）全部建立在"只算输出"之上；输入 token、cache read/write 一律不计。`usage.ts` 记了完整四桶，但**从未回流到会话预算**。P0。
4. **上下文占用环在回合内压缩后会失真。** `record.contextUsage` 只在回合开头算一次（`:2267-2274`），回合内压缩（`:2339`）之后不重算。实测：真实上下文已越过 `compactAt`，UI 仍显示 `usedTokens: 72`。
5. **项目指令（`WEXORA.md` / `AGENTS.md`）没有预算、没有嵌套发现、没有合并。** `readProjectPrompt`（`sessions.ts:1093-1106`）只读顶层两个文件、命中第一个就返回、整文件无上限地塞进 system。DSH `dsh-agent-instructions` 有 `maxBytes` 必填、`maxSourceBytes`、逐目录候选链、嵌套 scope 动态发现、内容 digest 去重。
6. **记忆混合检索是自研的、离线可用的，但"向量"是 256 维特征哈希**，且去重阈值 0.94 建立在这个弱向量上（`memory.ts:234-239`）；验证脚本 `verify-memory-hybrid.mjs` 在 Windows 上**根本跑不起来**（`ERR_UNSUPPORTED_ESM_URL_SCHEME`，已实测），且断言的 `.items` 字段实际是 `.facts`（已实测）。这条链是"文档说已闭环、实际无法复现"。
7. **子智能体上下文没有按角色裁剪。** 子会话复用父会话同一套 `enhancements`（`subagents.ts:378-391`），因此完整技能目录、完整记忆召回、完整 bot 身份全部注入；工具面只按 `toolAllowlist` 过滤（`sessions.ts:2184-2187`），**工具描述一字未裁**。父 transcript 只截尾部 8000 字符（`subagents.ts:520-524`）。
8. **DSH 明确"不做"的两件事，Wexora 做了且做得对，应当作为 B 类保留并写进对外叙事**：三作用域记忆（DSH 无记忆域）、会话树 + 检查点 + 相关性保留（DSH 的 `dsh-session` 无树、无相关性回填）。

### 优化点

### X-1 回合内压缩的摘要不落库，下一轮从零开始
- 类型：B 超越（DSH 的 `dsh-compaction-basic` 把摘要写进 `compaction/summary` 持久事件并作为 `<compacted-summary>` 进入表层，见其 README.zh.md:19、:89；Wexora 丢掉了这一步）
- 现状（证据）：
  - `server/src/services/sessions.ts:2355` —— `historySummary = summary` 只改局部变量；
  - `server/src/services/sessions.ts:2356-2361` —— 摘要被 splice 进**内存 `llmMessages`** 的第 0 位；
  - `server/src/services/sessions.ts:2924-2937` —— 回合收尾落库时，若 `llmMessages[0]` 是 `# 历史摘要`，走 `llmMessages.slice(1)` **把它剔掉**再 `prepareHistory(...).kept`；
  - `server/src/services/sessions.ts:2248` —— 下一轮 `let historySummary = record.historySummary ?? ''`，而 `record.historySummary` 只在**回合开头**那条路径（`:2257`）被赋值；
  - 实测（`node` 直调 `dist/services/sessions.js`，400KB 工具结果 × 60 步）：`session/compact` 事件 4 条（step 18/31/44/57，`summaryChars` 33~35），`historySummary` 落库为 `""`。
- 问题：回合内压缩产出的摘要**只对当前回合的后续步骤可见**；回合一结束即丢失。长任务里每次压缩都要重新付一次摘要 LLM 调用（`index.ts:3344-3363`），而收益在下一轮归零；用户手动 `session.compact`（`:1158`）也写 `record.historySummary`，与回合内路径不一致。
- 目标形态：
  - 在 `:2355` 之后加 `record.historySummary = summary.slice(0, 2_000)`，并 `this.dirty.add(sessionId)`；
  - 落库时（`:2924-2930`）保留 `record.historySummary`，不要把 `# 历史摘要` 从 `llmMessages` 剔除——改为**只在内存里保留、落库时统一剥离**，两条路径用同一个 helper；
  - 摘要**合并而非替换**：`summarize` 入参改为 `{ previous: record.historySummary, dropped }`，提示词里明确"这是上一份检查点，保留仍然成立的事实，丢掉过期的，合并成一份"（对齐 `dsh-compaction-basic` README.zh.md:147 的 merge 规则）；
  - 落库字段加 `historySummaryAt` / `historySummarySource: 'turn-start' | 'in-loop'`，便于审计"这份摘要覆盖了哪些 turn"。
- 超越点：DSH 的摘要持久化在 `compaction/summary` 事件里且带 `rawOutput` / `llmStreamCall` / `usage` 归因（README.zh.md:24），Wexora 可以在此基础上再加**摘要覆盖区间**（`turns: [from, to]`）与**逐次摘要成本**，做到"这次压缩花了多少钱、换回了多少 token"可见——DSH 没有把 compaction 的 usage 单独聚合。
- 优先级：P0 ｜ 工作量：S
- 验证：新增 `verify-ctx-compact-persist.mjs`：mock executor 返回 60 步工具调用（每步 400KB 结果），断言 (a) `record.historySummary.length > 0`；(b) `record.historySummary` 含 `SUM(` 前缀；(c) 第 2 轮 `prompt` 后 `llmMessages[0].content` 以 `# 历史摘要` 开头；(d) `session/compact` 事件数 == 摘要 LLM 调用数。
- 风险与依赖：摘要合并会略微增加 `summarize` 的输入 token；需要 `index.ts:3347-3350` 的 `slice(0, 12_000)` 改为按 token 预算截断（见 X-2）。

### X-2 摘要输入被硬切 12,000 字符，超出部分静默蒸发
- 类型：A 追平（DSH `dsh-compaction-basic` 用 `ctx.tokenMeter` 做预算、`maxTokens` 只限输出、输入是**逐字回放的完整前缀**，README.zh.md:18、:37；Wexora 是硬切字符）
- 现状（证据）：`server/src/index.ts:3347-3350` —— `messages.map(...).join('\n').slice(0, 12_000)`；提示词 `:3355` 要求"不超过 300 字"；调用方 `sessions.ts:2252` / `:2350` 再 `slice(0, 2_000)`。
- 问题：`prepareHistory` 把旧消息**从旧往新**丢（`sessions.ts:3423-3429`），所以 `dropped` 是"最老的一批"；但 `summarize` 只取 `dropped` 的**前 12,000 字符**。当 dropped 里含一条 20,000 字符的工具结果（`:3340` 的上限），这条结果的后 8,000 字符连同其后所有消息**完全不进摘要**，模型永远看不到。实测中 `summaryChars` 只有 33~35，说明摘要质量完全依赖被切剩的那一小段。
- 目标形态：
  - `summarize` 入参改为 `Array<{ role, content, turn? }>` + `budgetTokens: number`，由调用方按 `estimateTokens` 从**新往旧**装满预算，而不是 `slice`；
  - 单条 `content` 超过预算的 1/3 时，走**首尾双保留**（`head 4_000 / tail 1_000`，对齐 `dsh-compaction-tool-result-pruner` 的 `headChars`/`tailChars`，README.zh.md:25-27），而不是从头切；
  - 提示词从"300 字中文"改为**结构化 8 段**（Primary Request / Key Technical Concepts / Files and Code / Errors and Fixes / Pending Jobs / Current Work / Next Step / Critical Context），并强制"保留精确文件路径、命令、错误串、标识符、数值"（可直接复用 `dsh-compaction-basic` README.zh.md:113-148 的指令文本）；
  - 输出上限从 300 字提到 `maxTokens: 8192`（`dsh-compaction-basic` 默认值，README.zh.md:37），落库仍 `slice(0, 2_000)` 但改为按 token。
- 超越点：DSH 的摘要指令是**英文工程散文**，对中文项目（错误串、中文注释、中文路径）不利。Wexora 可以做**双语混合摘要**：结构标题用英文（模型更稳），正文按被压缩内容的语言走；并在摘要里强制保留"用户原话引用"（DSH 的 `Primary Request` 段也要求 verbatim，但 Wexora 可以把"用户最近 3 条纠正"单独抽一段——这是 DSH 没有的）。
- 优先级：P0 ｜ 工作量：M
- 验证：`verify-ctx-compact-quality.mjs`：构造 5 条 dropped 消息（含 1 条 20,000 字符工具结果，其中"文件路径 + 错误码"只在**尾部**），断言摘要文本包含该文件路径与错误码；断言 `summarize` 收到的消息总 token ≤ 预算。
- 风险与依赖：依赖 X-1 的合并逻辑；`summarize` 签名变更要同步 `SessionEnhancements`（`sessions.ts:318`）与 `index.ts:3344`。

### X-3 工具结果截断只留头，尾部（错误/退出码/结论）被丢弃，且无落盘
- 类型：A 追平（DSH `dsh-spill-policy` 是"完整文本落盘 + 首尾有界预览 + 定位信息 + 取回指引"，README.zh.md:21-29；`dsh-output-retention` 的 `TextRetainer` 明确支持 `headTail`，README.zh.md:27、:38）
- 现状（证据）：
  - `server/src/services/sessions.ts:3281` —— `MAX_TOOL_RESULT_CHARS = 24_000`；
  - `server/src/services/sessions.ts:3283-3291` —— `trimToolResult` 只做 `content.slice(0, 24_000)`，尾部全丢；
  - `server/src/services/sessions.ts:2730-2735` —— 回灌 `llmMessages` 时用 `trimToolResult`，UI / 事件保留完整；
  - `server/src/services/sessions.ts:3340`、`:3410-3418` —— 历史再砍到 20,000，同样只留头；
  - 提示词 `:3289` 只说"用 read_file 的 start_line / offset 续读"——**只对文件类工具有效**，对 `run_command` / `web_fetch` / `search_text` 的输出无效（这些输出没有可续读的源文件）。
- 问题：`run_command` 的失败信息、退出码、`npm test` 的失败用例几乎总在末尾；`web_fetch` 的正文结尾、`search_text` 的匹配数统计同理。砍尾后模型会"以为成功了"。这是**信息丢失型正确性缺陷**，比成本问题更严重。
- 目标形态：
  - 新增 `server/src/services/toolSpill.ts`：`spillToolResult({ sessionId, callId, toolName, content })` → 写 `<dataDir>/spill/<sessionId>/<toolName>-<callId>.txt`（原子写，沿用 `safeAtomicWriteFileSync`），返回 `{ locator, bytes, retrievalHint }`；
  - `trimToolResult` 改为 `head 4_000 + '\n\n[... 中间 N 字符已省略，完整结果见 <locator> ...]\n\n' + tail 1_000`，总长 ≤ 阈值（对齐 `dsh-spill-policy` README.zh.md:21 的"先扣通知字节，再缩预览"）；
  - `retrievalHint` 按工具类型分：文件类 → `read_file start_line/offset`；命令类 → 提示用 `grep`/`read_file` 读 locator 路径（locator 是真实文件，可读）；
  - `MAX_TOOL_RESULT_CHARS` 提到 32_000 但**只在 spill 失败时**用满（spill 失败绝不把成功调用变成 `isError`，对齐 README.zh.md:31）；
  - spill 文件按会话目录隔离，会话删除时随分片一起清理。
- 超越点：DSH 的 spill **不提供取回/搜索 API**（`dsh-spill` README.zh.md:41 明确"该 seam 没有取回或删除 API"）。Wexora 可以把 spill 文件同时**写进 `memory.indexWorkspace` 的索引面**（`memory.ts:617-697`），让 `memory.search` 能按语义召回"三个月前那次报错的关键行"——这是 DSH 做不到的跨会话工具结果检索。
- 优先级：P0 ｜ 工作量：M
- 验证：`verify-ctx-spill.mjs`：mock `run_command` 返回 400KB 文本（尾部含 `EXIT_CODE=1` 与 `FAILED test_x`），断言 (a) 回灌内容含 `EXIT_CODE=1`；(b) 回灌内容 ≤ 阈值；(c) spill 文件存在且字节数 == 原始字节数；(d) spill 失败（注入只读目录）时回灌仍含尾部且 `isError === false`。
- 风险与依赖：磁盘占用（需按会话上限 + 90 天清理）；`read_file` 的路径解析要允许 `<dataDir>/spill/`（当前工具按会话工作区根解析相对路径，见 `index.ts:3283`）。

### X-4 token 记账只算输出，预算与配额全部失真
- 类型：A 追平（DSH `dsh-token-meter` 求和不重叠的 input / cache-read / cache-write / output 四桶，README.zh.md:22；`dsh-compaction-basic` 用 `ctx.tokenMeter` 判压力，README.zh.md:13）
- 现状（证据）：
  - `server/src/services/sessions.ts:2520-2526` —— 只取 `output_tokens ?? completion_tokens ?? ...`，`turnTokens` / `record.turnTokens` / `record.totalTokens` 全部只加输出；
  - `server/src/services/sessions.ts:2856-2862` —— `budgetTokens` 判据是 `turnTokens >= record.budgetTokens`，即"输出预算"；
  - `server/src/services/subagents.ts:596-606` —— 子智能体 `maxTokens` 配额读 `tokenUsageOf`（`sessions.ts:870-875` 返回 `totalTokens`），同样是输出；
  - `server/src/services/usage.ts:54-67` —— `recordUsage` 已经算了 `inputTokens` / `cacheReadTokens` / `inputCost` / `outputCost`，但**没有回流到会话**；
  - `server/src/services/sessions.ts:2528-2535` —— 成本走 `estimateCost(routed.provider, routed.model, usage)`，**成本是全口径的**，与 token 口径不一致。
- 问题：一个 100K 输入 / 1K 输出的回合，`turnTokens` 记 1K。`budgetTokens: 100_000` 的会话实际可以烧掉 10M 输入 token 才"超预算"；子智能体 `maxTokens: 50_000` 的配额同样形同虚设。**这是成本护栏的失效，不是显示问题。**
- 目标形态：
  - `record` 增加 `totalInputTokens` / `totalCacheReadTokens` / `totalOutputTokens` 三个字段（保留 `totalTokens` 作为兼容别名 = 三者之和）；
  - `usage` chunk 处理处（`:2518-2536`）同时累加四桶，并写 `record.lastUsage = { input, output, cacheRead, cacheWrite, at }`；
  - `budgetTokens` 语义明确为"**输入+输出合计**"，并在 `session.setBudget` 的返回里带 `scope: 'total'`；如需保留"仅输出"语义，新增 `budgetOutputTokens`；
  - 子智能体 `maxTokens` 同样改为合计口径，并在 `subagents.ts:598` 的 `exceededTokens` 判定里用合计。
- 超越点：DSH 的 `dsh-token-meter` 只把用量做成**投影**（`tokenUsage` / `contextPressure` / `contextBreakdown`，README.zh.md:26-34），且明确"harness 中没有任何环节依据它做决策，压缩改为直接读取 `measure()`"（README.zh.md:42）。Wexora 可以做得更硬：**预算判据直接读四桶实测值**，并在超限暂停时给出"输入 X / 缓存读 Y / 输出 Z / 估算成本 $C"的明细——DSH 没有会话级预算熔断。
- 优先级：P0 ｜ 工作量：S
- 验证：`verify-ctx-budget-total.mjs`：mock executor 每次返回 `{ input_tokens: 90_000, output_tokens: 1_000 }`，`budgetTokens: 100_000`，断言第 2 轮被预算熔断（`turn/end` kind = `max-tokens` 且消息含"输出 token 已达预算"改为"token 已达预算"）；断言 `record.totalInputTokens === 180_000`。
- 风险与依赖：口径变更会让既有用户的"预算"突然变严；需要在设置面板标注"预算 = 输入 + 输出"。

### X-5 上下文占用环在回合内压缩后不重算
- 类型：A 追平（DSH `dsh-token-meter` 的 `projectedTokens` 专门解决"压缩后占用率不动"，README.zh.md:32 明确"这正是该字段存在的理由"）
- 现状（证据）：`server/src/services/sessions.ts:2267-2274` —— `record.contextUsage = buildContextUsage({...})` 只在回合开头、`prepareHistory` 之后算一次；`:2339-2373` 的回合内压缩分支**不更新** `record.contextUsage`。
- 问题：实测（60 步 × 400KB 工具结果）：真实上下文已多次越过 `compactAt = 102_400`，`record.contextUsage.usedTokens` 落库为 `72`。用户看到的占用环在长任务里永远是空的，等于**没有可观测性**；`session.contextUsage` RPC 也因此不可信。
- 目标形态：
  - 把 `buildContextUsage` 抽成 `this.refreshContextUsage(record, { system, tools, llmMessages, userText, model, window })`；
  - 在 `:2361` 的 `llmMessages.splice(...)` 之后调用一次；
  - 在 `:2753` 的 `this.persistSoon()` 之前调用一次（工具结果回灌后）；
  - `buildContextUsage` 的 `estimated: true` 保留，但增加 `providerAnchored?: { inputTokens, cacheReadTokens, at }`，当 `usage` chunk 带回真实 `prompt_tokens` 时用它覆盖 `usedTokens` 的锚点（对齐 `dsh-token-meter` 的"提供方锚点 + 增量估算"，README.zh.md:32）。
- 超越点：DSH 明确占用率"不是计费记录，也不是门控输入"（README.zh.md:42），只做展示。Wexora 可以让占用环**直接驱动降级**：`critical` 档自动切换"低上下文模式"（缩减技能目录到 3 条、关闭 reasoning 回灌、工具描述只留名称），这是 DSH 没有的闭环。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-ctx-usage-fresh.mjs`：mock 60 步工具调用，断言 `record.contextUsage.usedTokens` 在回合结束后 > `compactAt * 0.9`（或至少随步数单调变化，而不是恒为 72）。
- 风险与依赖：`buildContextUsage` 是 O(messages)，每步调用一次在 500 步上限下可接受（`estimateMessages` 是线性扫描）。

### X-6 工具 token 归因缺失：只有调用次数与耗时
- 类型：A 追平（DSH `dsh-token-meter` 的 `tokenUsage` 投影带 `uncachedInputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens` 四桶，README.zh.md:28；`dsh-session-telemetry` 可做 OTel 归因）
- 现状（证据）：
  - `server/src/services/toolStats.ts:23-42` —— `recordToolCall(name, durationMs, isError, code)` 只记 `calls` / `errors` / `totalMs` / `errorsByCode`，**没有 token**；
  - `server/src/services/sessions.ts:2432` —— `recordToolCall(call.name, Date.now() - startedAt, isError, lastCode)`；
  - `server/src/services/usage.ts:12-24` —— `UsageRecord` 只有 `sessionId` / `provider` / `model`，**没有 tool / step / turn 维度**；
  - `server/src/services/metrics.ts:28-39` —— `recordTurn` 只记 `tokens`（输出）/ `durationMs` / `error`，无工具维度。
- 问题：无法定位"哪个工具最烧 token"。而上下文工程的核心决策（该给哪个工具的输出设更小上限、该给哪个工具加 spill）完全依赖这个数据。目前只能靠 `toolStats` 的**耗时**间接猜。
- 目标形态：
  - `recordToolCall` 签名扩展为 `recordToolCall(name, { durationMs, isError, code, resultChars, resultTokens, sessionId, turn, step })`；
  - `ToolStat` 增加 `totalResultTokens` / `maxResultTokens` / `p95ResultTokens`；
  - `usage.ts` 的 `UsageRecord` 增加可选 `tool?: string` / `turn?: number` / `step?: number`（模型调用时按"本步最后一个工具"归因，或按 `step` 聚合）；
  - 新增 `tool.tokenUsage` RPC：按工具返回 `{ calls, totalTokens, avgTokens, maxTokens, topSessions }`，并在设置页"工具"分区展示 Top 10。
- 超越点：DSH 的 token 归因止步于"会话 + provider/model"（`dsh-token-meter` README.zh.md:28）与 OTel span（`dsh-session-telemetry-otel`）。Wexora 做**工具级 token 归因**后可以直接驱动 X-3 的按工具差异化 spill 阈值（例如 `web_fetch` 8KB、`run_command` 16KB、`read_file` 32KB）——这是 DSH 没有的策略面。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-ctx-tool-tokens.mjs`：跑 3 次 `read_file`（10KB/50KB/200KB 结果），断言 `tool.tokenUsage` 返回的 `maxTokens` 与最大那次同序，且 `totalResultTokens > 0`。
- 风险与依赖：`usage` chunk 是流式的，工具归因需要"本步工具结果 → 下一次模型调用"的错位映射，需在 `llmMessages` 里带 `step` 标记。

### X-7 项目指令无预算、无嵌套发现、无合并、无审计
- 类型：A 追平（DSH `dsh-agent-instructions`：`maxBytes` **必填**、`maxSourceBytes` 默认 1MiB、逐目录候选链 `AGENTS.md`/`CLAUDE.md` + `AGENTS.local.md` overlay、按内容 SHA-1 去重、嵌套 scope 在成功 fs 工具调用后动态发现、预算超限时"先丢宽泛文件再截断最具体文件"并发出可见通知，README.zh.md:9、:72、:78、:55）
- 现状（证据）：
  - `server/src/services/sessions.ts:1093-1106` —— `readProjectPrompt` 只遍历 `['WEXORA.md', 'AGENTS.md']`，**命中第一个有 guidance/hook 的就 `return`**，第二个文件完全不读；
  - `server/src/services/sessions.ts:1099` —— `fs.readFileSync(file, 'utf8')` **无大小上限**；
  - `server/src/services/promptLayers.ts:69-92` —— `parsePromptFile` 只认顶层 `##`，未知标题静默丢弃（`:84-86` 的 `current = key` 会把 `current` 置为 `undefined`）；
  - `server/src/services/sessions.ts:2223` —— 解析结果直接进 `buildPrompt` 的 `project`；
  - `server/src/services/promptLayers.ts:120-126` —— `projectChannel === 'developer'` 时进 system，否则进 user；`server/src/index.ts:3560-3563` 的开关是 `settings['prompt-trust'].projectChannel === 'developer'`。
- 问题：
  1. 一个 500KB 的 `AGENTS.md` 会被**整份**塞进 system，直接吃掉 125K token 的窗口；
  2. 同目录的 `AGENTS.md` 与 `WEXORA.md` **不会合并**，后者命中即忽略前者（与 DSH 的"候选链全加载 + 内容去重"相反）；
  3. 没有嵌套发现：`packages/app/AGENTS.md` 永远不会被加载；
  4. `## Contract` / `## Identity` 段会被解析出来后**静默丢弃**（`promptLayers.ts:127` 注释说"不参与合并"），用户改了却没有任何提示；
  5. 没有"这份指令是哪一版、什么时候读的"的审计。
- 目标形态：
  - 新增 `server/src/services/instructionFiles.ts`：`loadInstructionChain({ cwd, maxBytes = 48_000, maxSourceBytes = 256_000 })` → `{ chain: Array<{ path, scope, text, truncated, digest }>, omitted: string[], totalBytes }`；
  - 候选：用户级 `~/.wexora/AGENTS.md` → 项目根到 `cwd` 的**逐目录** `WEXORA.md` / `AGENTS.md` / `AGENTS.local.md`，同目录内容 SHA-1 相同则折叠；
  - 预算：按"最具体优先"保留，先丢最宽泛文件，再截断最具体文件，并产出 `omitted` 清单；
  - 嵌套发现：在 `enhancements.tools.run` 成功返回后（`index.ts:3286-3292` 的 `registry.run` 之后），若工具是 `read_file`/`write_file`/`edit_file`，检查目标路径的新目录是否含候选文件，有则 `appendExternal(sessionId, 'session/instructions', {...})` 并在下一轮注入；
  - 审计：`SessionRecord.instructionDigest?: string`，变化时写 `session/instructions-changed` 事件；
  - 未知 `##` 段（含 `## Contract`）在解析时记 warning 并进 `session/instructions-ignored` 事件，不再静默。
- 超越点：DSH 明确"指令内容受限但不会被摘要"（README.zh.md:171），且**不做** `@path` import / `.claude/rules/` 解释（README.zh.md:168）。Wexora 可以做两件 DSH 没有的事：(a) **指令分级生效**——`## Contract` 段经管理员显式信任后进 developer，其余段进 user（DSH 全部走 user-role `system-reminder`，见 README.zh.md:19-33）；(b) **指令命中率回传**——把"本轮注入的指令段"与"模型最终调用的工具/文件"做关联统计，让用户知道哪条指令真的起作用（DSH 无此数据）。
- 优先级：P1 ｜ 工作量：L
- 验证：`verify-ctx-instructions.mjs`：(a) 500KB `AGENTS.md` 注入后 `estimateTokens(system) <= 12_000`；(b) 同目录 `WEXORA.md` + `AGENTS.md` 内容不同时两者都进 chain；(c) 嵌套 `packages/app/AGENTS.md` 在 `read_file packages/app/x.ts` 后出现在 `session/instructions` 事件里；(d) `## Contract` 段产生 ignored 事件。
- 风险与依赖：嵌套发现要挂在工具执行路径上，注意与 `runWithToolRoot`（`index.ts:3289`）的相对路径解析一致；用户级 `~/.wexora/AGENTS.md` 需要 `ensureDataDir()` 之外的家目录读取权限。

### X-8 子智能体上下文不按角色裁剪，工具描述一字未裁
- 类型：B 超越（DSH `dsh-subagent` / `dsh-tool-subagent` 的 `task` 工具只传 `prompt` + 继承的会话上下文，没有"按角色裁剪工具描述"的机制；Wexora 已有 `subagentCaps` 能力交集，可以在此基础上做**按角色的工具描述裁剪**，这是 DSH 没有的）
- 现状（证据）：
  - `server/src/services/subagents.ts:378-391` —— 子会话复用父会话同一个 `SessionService`（`this.sessions.prompt(childSessionId, ...)`），因此 `enhancements`（`skillsPrompt` / `memoryPrompt` / `botPrompt`）**完全一致**；
  - `server/src/services/sessions.ts:2196-2203` —— 子会话同样注入 `skillsPrompt`（含完整技能目录 `skills.ts:538-554` 的 20 条）、`memoryPrompt`（900 token 预算）、`botPrompt`（SOUL 8K + MEMORY 预算）；
  - `server/src/services/sessions.ts:2184-2187` —— 工具面只按 `record.toolAllowlist` 过滤**名字**，`tool.description` / `inputSchema` 原样保留；
  - `server/src/services/subagents.ts:520-524` —— 父 transcript 只截 `slice(-8_000)` 字符；
  - `server/src/services/subagentTemplates.ts:26-63` —— 四个内置模板的 `tools` 列表已给出（researcher 6 个 / implementer 6 个 / reviewer 4 个 / planner 4 个），但**没有对应的描述裁剪**。
- 问题：一个 `reviewer` 子智能体只允许 4 个工具，但它的 system prompt 里仍然带着**全部 20+ 条技能目录 + 900 token 记忆 + bot SOUL**。子智能体通常跑 3~10 步，这些无关上下文直接占掉它 600s 超时内的有效窗口，还可能导致它去调用被 allowlist 挡掉的工具（然后撞 `TOOL_DENIED`）。
- 目标形态：
  - `SessionRecord` 增加 `subagentRole?: string` 与 `subagentMode?: 'task' | 'continuable'`；
  - `sessions.ts:2196-2203` 按 `record.subagentRole` 切换注入策略：
    - `skillsPrompt` → 只注入 `subagentTemplates` 里该角色的 `tools` 对应的技能，或退化为**名称 + 一句话**的 5 条目录；
    - `memoryPrompt` → `budgetTokens` 从 900 降到 300，且 `globalOnly: true`（不带工作区私有记忆）；
    - `botPrompt` → 子智能体一律不注入（bot 身份属于父会话）；
  - 新增 `server/src/services/toolDescribe.ts`：`describeTools(tools, { mode: 'full' | 'compact' | 'names' })`，`compact` = 描述截 120 字符 + `inputSchema` 只保留 `required` 与顶层 `properties` 的 `type`；`names` = 只留名字（用于 `MAX_TURN_STEPS` 后期或上下文 `critical` 档）；
  - 子智能体默认 `mode: 'compact'`，父会话默认 `'full'`；
  - 父 transcript 从 `slice(-8_000)` 改为**按 token 预算**（默认 3_000 token）+ 保留"最近的用户纠正"整段。
- 超越点：DSH 的 `dsh-subagent` 没有"按角色裁剪工具描述"的能力（`dsh-tool-subagent` 只传 prompt）。Wexora 可以把 `subagentTemplates` 的 `tools` 声明**升级为 `toolProfiles`**：`{ name, descriptionHint, schemaLevel }`，让模板作者声明"这个子智能体只需要 read_file 的名字和路径参数"，从而把 4 个工具的 schema 从 ~2KB 压到 ~200B。这是 DSH 没有的、可量化的 token 节省面。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-ctx-subagent-trim.mjs`：派发一个 `reviewer` 子智能体，断言 (a) 子会话 `contextUsage.breakdown` 的 `system` 项比同任务父会话小 ≥ 40%；(b) 子会话 `tools` 数组每项的 `JSON.stringify(inputSchema).length` ≤ 500；(c) 子会话不注入 `botPrompt`。
- 风险与依赖：裁剪过度会让子智能体"不知道有某工具"而放弃；需要保留 `environmentPrompt`（`sessions.ts:3227-3236`）里的**完整工具名清单**作为兜底（它已经只列名字，成本极低）。

### X-9 记忆混合检索：哈希向量 + 0.94 去重阈值，验证脚本不可复现
- 类型：B 超越（DSH **没有记忆域**——`node_modules/@deepseek-ai` 下无 memory/recall 包；Wexora 的三作用域记忆 + 混合检索是纯自研，属于"DSH 做不到"的能力）
- 现状（证据）：
  - `server/src/services/memory.ts:925-956` —— `hashEmbedding`：256 维、FNV-1a 哈希、中文二元组 + 英文词、L2 归一；**无模型、离线可用**（这是优点）；
  - `server/src/services/memory.ts:234-239` —— 去重判据 `item.text === text || cosine(...) >= 0.94`；
  - `server/src/services/memory.ts:730-741` —— 召回过滤：`keyword <= 0 && semantic <= 0.05 && importance < 0.8` 才淘汰；
  - `server/src/services/memory.ts:793-816` —— 打分 `relevance×0.5 + freshness×0.2 + skill×0.3 + importance×0.2`，`relevance = max(keyword, semantic × 0.8)`；
  - `server/src/services/memory.ts:116-118` —— `DEFAULT_LIMIT = 12` / `DEFAULT_BUDGET_TOKENS = 900` / `MAX_FACT_CHARS = 500`；
  - `server/src/services/memory.ts:456-469` —— `prune(maxAgeDays = 30, minImportance = 0.3)` 只在 `stale && low` 时删；
  - `server/scripts/verify-memory-hybrid.mjs:18` —— `await import(path.join(SERVER_ROOT, 'dist', 'services', 'memory.js'))`，**Windows 上抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`（已实测）**；
  - `server/scripts/verify-memory-hybrid.mjs:35` —— 断言 `byKeyword.items.some(...)`，而 `retrieve()` 返回 `{ facts, score, tokens }`（已实测 `items === undefined`）；
  - `package.json:35-82` —— `verify-memory-hybrid.mjs` **不在** `verify:all` / `server:verify` / 任何 npm script 里。
- 问题：
  1. **验证链断裂**：文档 `docs/GAP-ANALYSIS-...md:254-264` 把记忆相关项标为 ✅，但唯一验证脚本既跑不起来、又断言了不存在的字段、又没接进 `verify:all`。这是"已闭环"名单里的假闭环。
  2. **0.94 去重阈值建立在 256 维哈希向量上**：哈希碰撞会让两条**语义无关**但共享中文二元组的记忆被判为"同一事实"并**合并覆盖**（`memory.ts:241` 直接 `existing.text = text`），造成记忆被静默改写。
  3. **`importance` 的合成规则**（`memory.ts:227-232`）把 `weight > 1` 折成 0.7，但 `remember` 的 `weight` 默认 1，`rememberSessionState` 写 2（`:440`）——会话态被标成 importance 0.7，与"人工钉住"的 0.85 不同档。
  4. **`prune` 的 `stale && low` 是"与"**：一条 importance 0.5、30 天未命中、从未被召回的记忆**不会被删**（`low` 为 false）。记忆库会单调增长。
- 目标形态：
  - **修验证链**：`verify-memory-hybrid.mjs` 改用 `pathToFileURL`（对齐 `verify-p1-compact.mjs:18` 的正确写法），`.items` 改 `.facts`，并加进 `package.json` 的 `verify:all`；
  - **去重改为双判据**：`text === text` **或** `cosine >= 0.94 && keywordOverlap >= 0.5`（关键词与向量同时高才算同一事实）；合并时**不覆盖原文**，改为 `existing.text = existing.text`（保留先写的事实）+ `tags` 并集 + `confidence = max`；
  - **`prune` 改为"或"**：`stale && low` → `(stale && importance < 0.5) || (hit_count === 0 && age > 90d)`，并返回被删条目的 `id` 列表供审计；
  - **记忆与预算联动**：`sessions.ts:2198` 的 `memoryPrompt` 调用点传入 `budgetTokens`，按 `contextUsage` 档位动态收缩（`normal` 900 / `warn` 500 / `critical` 200），并在 `record.contextUsage.breakdown` 里加 `memory` 分项（当前 `ContextKind` 只有 `system | tools | history | user`，`contextBudget.ts:29`，**记忆成本被算进 system 但不可见**）。
- 超越点：DSH 完全没有记忆域，所以这一整块是 Wexora 的独占能力。可以进一步做 DSH 做不到的三件事：(a) **记忆与压缩联动**——compact 时把"被压缩掉的轮次里的高重要性事实"自动 `remember` 成 global 记忆（`memory.ts:526-554` 的 `extractFromTranscript` 已有启发式，但**从未被 compact 路径调用**，`index.ts:3433-3435` 的 `memoryExtract` 钩子也没有调用点）；(b) **记忆命中率回传**——`recordHits`（`memory.ts:819-831`）已有 `hit_count`，但从未与"该事实是否真的被用到"关联；(c) **跨会话检索**——`memory.indexWorkspace`（`:617-697`）已能把仓库切片写进 workspace 记忆，配合 X-3 的 spill 落盘，可以做到"三个月前那次报错的关键行"被语义召回。
- 优先级：P1 ｜ 工作量：M
- 验证：(a) `node server/scripts/verify-memory-hybrid.mjs` 在 Windows 上退出码 0；(b) `verify-memory-dedup.mjs`：写入两条共享"用户偏好"但语义不同的记忆（"用户偏好 TypeScript 后端" / "用户偏好 TypeScript 前端"），断言**不合并**（`total === 2`）；(c) `verify-memory-prune.mjs`：插入 1 条 importance 0.5 / 40 天未命中 / hit_count 0 的记忆，断言 `prune(30, 0.3).removed === 1`。
- 风险与依赖：去重阈值收紧会让记忆条数上升，需同步观察 `memory.json` 体积；`prune` 改"或"会更激进，默认值应保守（90 天）。

### X-10 会话检索不覆盖工具结果，`hasMore` 恒为 false
- 类型：B 超越（DSH `dsh-session-query-sqlite` 提供 SQL 查询面，`dsh-session-query` 是 seam；Wexora 的 `session.search` 是纯内存线性扫描，但有"投影 + 事件流"可用的结构化数据，可以做出 DSH 没有的"按工具/按 turn 检索"）
- 现状（证据）：
  - `server/src/services/sessions.ts:638-662` —— `search(query)` 的 haystack 只有 `[record.title, ...record.messages.map(m => m.content)]`，**`record.events` 完全不参与**；
  - `server/src/services/sessions.ts:659` —— `if (items.length >= 20) break`，硬编码 20 条；
  - `server/src/services/sessions.ts:661` —— `return { items, hasMore: false }`，**恒为 false**，即使还有匹配；
  - `server/src/services/sessions.ts:720-736` —— `history()` 有正确的 `hasMore` 语义（`:730`），`search` 没有对齐；
  - `server/src/services/sessions.ts:644` 注释写"含工具结果"，但 `record.messages` 里的 `role: 'tool'` 消息确实在（`:2727` 有 push），所以工具结果**在** messages 里——但**被 `trimToolResult` 截断前的完整版**只在 `record.events` 的 `tool/result` 帧里（`:2746-2751`），而 `events` 不参与搜索。
- 问题：
  1. 用户搜"npm test 失败"时，如果失败信息在 `tool/result` 事件里而被 `trimToolResult` 砍掉（X-3），`search` 找不到；反过来，如果 `trimToolResult` 没砍（≤24K），`messages` 里有，能搜到——**搜索结果取决于上下文裁剪策略，不可预测**；
  2. `hasMore: false` 让前端无法做"加载更多"，20 条截断是静默的；
  3. 搜索是 O(会话数 × 消息数 × 文本长度) 的线性扫描，大项目（500 会话 × 2000 消息）会卡。
- 目标形态：
  - haystack 扩展为 `record.events` 中 `tool/result` / `assistant/message` 的 `content`（**用完整内容，不用 trim 后的**），并对每条命中记录 `{ sessionId, eventSeq, turn, step, toolName }`；
  - `hasMore` 按 `items.length === limit` 计算，`limit` 从 payload 读（默认 50，上限 200），并支持 `cursor`（`{ sessionId, seq }`）做分页；
  - 加**倒排索引**：`server/src/services/sessionIndex.ts`，在 `append()`（`sessions.ts:595-620`）时对 `tool/result` / `assistant/message` 的文本做 CJK 二元组 + 拉丁词切分（复用 `memory.ts:985-1004` 的 `tokenize`），写 `<dataDir>/session_index.json`（或按会话分片），`search` 走索引；
  - 索引按 `updatedAt` 增量维护，会话删除时同步删除。
- 超越点：DSH 的 `dsh-session-query-sqlite` 是**通用 SQL 查询面**（README.zh.md 描述），没有"按工具类型 / 按 turn / 按 step"的语义过滤。Wexora 可以在索引里带 `toolName` / `turn` / `step` / `isError` 维度，让 `session.search` 支持 `tool:run_command isError:true npm test` 这类查询——这是 DSH 的 SQL 面做不到的"agent 语义检索"。

### X-11 checkpoint 保留 10 份全量 `llmMessages` 快照，无体积上限
- 类型：A 追平（DSH `dsh-session-checkpoint-policy` 是**事件溯源 + 持久化屏障**，不是"存 10 份上下文快照"；它靠 `session/event` 追加日志 + `session/flush` 屏障实现恢复，README.zh.md:5、:21，不需要快照体积上限）
- 现状（证据）：
  - `server/src/services/sessions.ts:1373-1388` —— `checkpoint()` 每次 `structuredClone(record.llmMessages ?? [])`（`:1381`）并 `slice(-10)`（`:1384`）；
  - `server/src/services/sessions.ts:2152` —— **每个回合开始前**自动打一个 checkpoint；
  - `server/src/services/sessions.ts:1148` —— 手动 `compact` 前再打一个；
  - `server/src/services/sessions.ts:96-97` —— `checkpoints?: SessionCheckpoint[]` 存在 `SessionRecord` 里，随分片落盘；
  - 实测（60 步 × 400KB 工具结果）：单回合内 `llmMessages` 峰值 37 条 × 20,013 字符 ≈ 740KB，10 份 ≈ 7.4MB 落在单个会话分片里。
- 问题：checkpoint 是**全量深拷贝**，体积与上下文峰值同阶。长任务 + 大工具输出下，单个会话分片可以到几十 MB；`persist()`（`:507-531`）每次全量 `JSON.stringify({ record })`，`persistSoon` 1 秒节流（`:537-544`）在长回合里会反复序列化这几十 MB。**10 个上限防的是"无限增长"，没防"单个很大"。**
- 目标形态：
  - checkpoint 改为**增量**：只存 `{ turn, seq, messagesLength, llmMessagesFrom: <seq>, summaryRef }`，`llmMessages` 不落进 checkpoint，回滚时从**事件流**（`record.events`，已有 `seq` 与 `surfaceOp: 'replace'`，`:601-602`）重放重建；
  - 若重放成本太高，退一步：checkpoint 只存 `llmMessages` 的**最后 N 条 + 摘要**（N = 20），并加 `checkpointBytes` 字段，超过 `MAX_CHECKPOINT_BYTES = 2_000_000` 时丢弃最老的（`slice(-10)` 改为按字节裁剪）；
  - `checkpoints()` RPC（`:1413-1429`）增加 `bytes` 字段，让用户看到"回滚点占了多少空间"；
  - 保留 10 个的语义不变，但**按字节 + 按条数双上限**。
- 超越点：DSH 的 checkpoint 是**持久化屏障**（保证"前一响应与有序工具结果在下一个请求前已持久化"，README.zh.md:5），不是上下文快照，因此没有体积问题。Wexora 可以在保留"回滚到某轮之前"这个 DSH 没有的能力的同时，把体积问题解掉——这是"能力不降级、成本降下来"的改进。


---

## 7. 模型接入与路由

### 领域结论

- **协议适配面已经是 Wexora 的强项，但"计量面"是短板。** 7 种协议（`executor.ts:155-189`）的差异被收在一个 `StreamAssembler`（`executor.ts:815-980`）+ 每协议一个映射函数里，抽象是干净的；但 **7 种协议里只有 3 种（openai-completions / gemini / bedrock）会回传 usage**（`executor.ts:374`、`:1126`、`:1335`），Anthropic / Responses / Ollama 三条路径根本不产出 `usage` chunk（`executor.ts:538-649`、`:427-534`、`:653-725`）。结果是**最贵的 Anthropic 与全部 Ollama 调用在 `usage.jsonl` 里成本恒为 0**，回合预算护栏、eval 成本门禁、灰度成本自动回滚全部对这批流量失效。
- **成本治理是相对 DSH 内核的"超越点"，但当前算法是错的。** DSH 内核对定价没有任何消费者（`node_modules/@deepseek-ai/dsh-llm-pi-ai/README.md:84`：*"Pricing and input modalities have no harness consumer"*），Wexora 有价格表 + 成本归因 + 预算护栏 + 灰度成本回滚，这是实打实的 B。但 `pricing.ts:105-108` 对缓存命中 token **既按全价算 inputCost、又按缓存价算 cacheReadCost（双重计费）**，缓存价默认 `input*0.1`（`pricing.ts:107`），且 Bedrock 的模型 id 带 `anthropic.` 前缀而价格表没有该前缀（`catalog.ts:85-87` vs `pricing.ts:87-92`）→ **Bedrock 每次调用成本恒为 $0**。
- **推理质量与首 token 体验有两个"直接失败"级缺口**：① 除 Anthropic 外**所有协议都不发请求级输出上限**（`executor.ts:287-329` 等 5 处 payload 均无 `max_tokens`），catalog 里的 `maxTokens` 与 profile 里的 `defaultMaxTokens` 是**死配置**（全仓 grep 无消费者）；② **上下文窗口只查内置目录**（`sessions.ts:2236`），用户在模型页填的 `contextWindow`（`ProviderEditor.tsx:65-85`）被完全忽略，1M 窗口模型被按 128K 压缩线误杀、小窗口模型必然溢出。
- **重试/退避弱于 DSH 内核**：Wexora 是 2 次重试 + 固定 `2^n*300ms` 退避（`executor.ts:125-126`、`:758`、`:772`），无抖动、不读 `Retry-After`、429 与 5xx 同策略；DSH 是 5 次重试 + 500ms→10s 有界指数退避 + 10% 抖动 + 采纳 `providerRetryAfterMs`（`dsh-llm-retry/README.md:7,9`）。`StoredProfile.retryPolicy` 在 schema 里声明了却**从未被读取**（`llm.ts:30`）。
- **没有"按任务类型分派便宜模型"这层**：标题生成用会话主模型（`sessions.ts:3173-3178`）、`task` 子智能体用父会话模型（`index.ts:900,948`）、workflow `llm` 节点用 workflow/default 模型（`index.ts:508-523`）、eval 用默认模型（`presetEvalRunner.ts:60`）。DSH 反而有 `dsh-session-title-llm` 的**独立 auxiliary route + `maxOutputTokens` + `purpose:'session-title'` 强制关思考**（`dsh-llm-deepseek/README.md:71`、`dsh-session-title-llm/README.md:5`）。
- **可观测闭环"跑通了但只看得到一半"**：eval / 模型对比 / 标题 / workflow / MCP sampling 五条 LLM 调用路径**全部绕过 `recordUsage`**（唯一调用点 `sessions.ts:2535`），`usage.summary` 无过滤参数、不聚合 `cacheReadTokens`（`methods.ts:288`、`usage.ts:80-115`）。所以"同任务不同模型的质量-成本对比"今天**做不出来**：`CompareResult` 没有 cost 字段（`modelCompare.ts:4-11`），前端还硬编码第二个模型为 `deepseek/deepseek-chat`（`UsageTab.tsx:98-101`）。
- 协议分支重复度：`executor.ts` 1660 行里，**6 段几乎相同的 SSE 读帧循环**（`349-417`、`470-525`、`582-644`、`686-720`、`1086-1140`、`1297-1345`）约 250 行是复制粘贴；每段都各自维护 `buffer`/`decoder`/`assembler`/`finishReason`。这是可收敛的机械重复，不是逻辑重复（协议差异其实只有"帧→chunk"的映射，已收在 `StreamAssembler`）。

### 优化点

### L-1 Anthropic / Responses / Ollama 三条协议不回传 usage → 成本归因为 0、预算护栏失效
- 类型：B 超越（成本计量是 DSH 内核完全没有的能力，这里要做的是把它补全）
- 现状（证据）：
  - `server/src/llm/executor.ts:374-375` —— 只有 openai-completions 从 `payload.usage` 取用量，`:421` 才 `yield {type:'usage'}`。
  - `server/src/llm/executor.ts:1126-1144`（Gemini `usageMetadata`）、`:1335-1349`（Bedrock `metadata.usage`）同样会产出 usage。
  - `server/src/llm/executor.ts:633-637` —— Anthropic 的 `message_delta` 只读 `delta.stop_reason`，**丢弃 `payload.usage.output_tokens`**；`message_start` 的 `message.usage.input_tokens` 也没有任何读取点（`538-649` 全函数无 usage 变量）。
  - `server/src/llm/executor.ts:492-519` —— Responses 只处理 `output_text.delta` / `output_item.done` / `response.completed|incomplete|failed`，**不读 `response.usage`**。
  - `server/src/llm/executor.ts:701` —— Ollama 只读 `done` / `done_reason`，**不读 `prompt_eval_count` / `eval_count`**。
  - `server/src/services/sessions.ts:2518-2535` —— 会话层靠 `chunk.type === 'usage'` 累加 `turnTokens` / `record.totalCost` 并调 `recordUsage`。
- 问题：这三条路径下 `turnTokens`/`turnCost` 恒为 0 → ①`usage.jsonl` 完全缺失 Anthropic 与 Ollama 的支出；②回合预算护栏（`sessions.ts:2855-2878`）永远不会触发，Anthropic 用户失控循环无人拦；③`presetGovernance` 的 eval 成本门禁与灰度成本回滚（`presetGovernance.ts:374,512`）对这批流量恒为 0，等于没有；④`contextUsage` 只能退回字符估算，失去 provider 锚定。
- 目标形态：
  - Anthropic：`message_start` 记 `input_tokens` / `cache_creation_input_tokens` / `cache_read_input_tokens`，`message_delta` 记 `output_tokens`，两者合并成一次 `usage` chunk（`{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}`）。
  - Responses：`response.completed` 时读 `response.usage.{input_tokens, output_tokens, input_tokens_details.cached_tokens, output_tokens_details.reasoning_tokens}`。
  - Ollama：`payload.done === true` 时读 `prompt_eval_count` / `eval_count`。
  - 三条路径统一在 `assembler.closeAll()` 之后 `yield { type: 'usage', usage }`，与 `:421/:1144/:1349` 同形。
- 超越点：DSH 的 `dsh-token-meter` 明确按 `uncachedInputTokens / outputTokens / cacheReadTokens / cacheWriteTokens` 四个不相交桶记账（`dsh-token-meter/README.md:28`），Wexora 目前只有 3 个桶且缺两个协议；补齐后 Wexora 的"成本+配额"闭环在 DSH 内核里**不存在对应物**（DSH 定价无消费者）。
- 优先级：P0 ｜ 工作量：S
- 验证：在 `verify-p1-protocols.mjs` 的 canned SSE 里给 Anthropic 加 `message_start`/`message_delta` 的 usage、给 Ollama 加 `prompt_eval_count`/`eval_count`、给 Responses 加 `response.usage`，断言 `chatStream` 产出 `usage` chunk 且 `estimateCost().total > 0`；再跑一次 `node server/scripts/verify-p1-protocols.mjs`。
- 风险与依赖：`estimateCost` 的 `usageTokens`（`pricing.ts:59-78`）已兼容 `input_tokens`/`output_tokens`/`cache_read_input_tokens` 三种命名，无需改签名；只需保证不把 `total_tokens` 当输入。

### L-2 除 Anthropic 外全部协议没有请求级输出上限，`maxTokens` / `defaultMaxTokens` 是死配置
- 类型：A 追平（追平 DSH 的 `maxTokens` per-route + 模型级覆盖）
- 现状（证据）：
  - `server/src/llm/executor.ts:287-329` —— openai-completions 的 payload 只有 `model/messages/stream/stream_options/reasoning_effort/response_format/tools`，**没有 `max_tokens` 或 `max_completion_tokens`**。
  - `server/src/llm/executor.ts:430-452`（Responses）、`:655-674`（Ollama）、`:1054-1073`（Gemini，`generationConfig` 只放 `thinkingConfig`）、`:1254-1273`（Bedrock，只放 `additionalModelRequestFields.thinking`）同样没有输出上限。
  - 只有 Anthropic 有：`server/src/llm/executor.ts:547-550`（`max_tokens = max(4096, budget+1024)`）。
  - `server/src/llm/catalog.ts:13,28-87` —— 每个内置模型都声明了 `maxTokens`（8192~100000），**没有任何代码读它**。
  - `server/src/services/llm.ts:342` —— profile schema 声明 `defaultMaxTokens`（默认 32768），全仓 grep（`*.ts/*.tsx/*.mjs`）只有声明处一处命中。
  - `server/src/services/llm.ts:320-324,340` —— `modelOverrides` 同理，只有 schema 声明。
- 问题：标题生成（`index.ts:463-480`）、workflow `llm` 节点（`index.ts:508-523`）、MCP sampling（`index.ts:422-440`）、`modelCompare`（`methods.ts:321`）、子智能体（`index.ts:948`）全都没有输出上限；上游一个"接着说"就能把一次调用推到几万 token，而这是**直接烧钱且没有上限**的。同时用户在模型页填的 `maxTokens`（`ProviderEditor.tsx:65-70` 的 `ModelDraft.maxTokens`）是纯装饰。
- 目标形态：
  - `ChatRequest` 增加 `maxOutputTokens?: number`；`chatStream` 内按 `request.maxOutputTokens ?? resolveModelMaxTokens(route, request.model) ?? DEFAULT_MAX_OUTPUT_TOKENS` 解析，并写进 5 个协议的 payload：openai-completions → `max_completion_tokens`（o1/o3 系）否则 `max_tokens`；Responses → `max_output_tokens`；Ollama → `options.num_predict`；Gemini → `generationConfig.maxOutputTokens`；Bedrock → `inferenceConfig.maxTokens`。
  - 解析顺序：请求显式 > `profile.modelOverrides[model].maxTokens` > 内置 `CatalogModel.maxTokens` > `profile.defaultMaxTokens` > 常量（建议 8192，Anthropic 保持现有 4096/预算+1024 语义）。
  - 辅助调用（标题 / sampling / compare / workflow）在调用点显式传小上限：标题 64、compare 1024、sampling 用 MCP 给的 `maxTokens`（`index.ts:420` 已经拿到但只用于截字符串）。
- 超越点：追平 DSH 的 `maxTokens: 256000` per-route 默认 + 模型级 `maxTokens` 覆盖 + `purpose:'session-title'` 的有界输出（`dsh-llm-deepseek/README.md:21,71`）。Wexora 可以做得更细：按 `purpose` 分派上限，DSH 只在 DeepSeek 适配器里做了 `session-title` 一种。
- 优先级：P0 ｜ 工作量：M
- 验证：新增 `server/scripts/verify-llm-output-cap.mjs`：起本地 HTTP 服务，对 5 种协议各发一次 `chatStream({maxOutputTokens: 128})`，断言请求体里出现对应字段且值 = 128；再断言"未传时取内置 catalog 的 `maxTokens`（如 `deepseek-chat` = 8192）"。
- 风险与依赖：o1/o3 系只接受 `max_completion_tokens`，需要按模型名分流（`pricing.ts:92` 已有前缀匹配可复用）；Bedrock 的 `inferenceConfig` 与 `additionalModelRequestFields` 不能混写同一语义。

### L-3 上下文窗口只查内置目录，用户登记模型的 `contextWindow` 被忽略
- 类型：A 追平（追平 DSH 的 `resolveModelInfo().context` per-route）
- 现状（证据）：
  - `server/src/services/sessions.ts:2236` —— `const window = modelContextWindow(routed.model, BUILTIN_PROVIDERS)`，第二参数写死内置目录。
  - `server/src/services/sessions.ts:1126` —— `session.contextUsage` 的兜底分支同样写死 `BUILTIN_PROVIDERS`。
  - `server/src/services/contextBudget.ts:89-95` —— 找不到就返回 `128_000`。
  - `server/src/services/llm.ts:289-296` —— `resolveRoute()` **已经返回 `models`**（用户登记 + 内置兜底，`llm.ts:102-105`），但调用方（`index.ts:3087`、`sessions.ts` 的路由解析）只取了 `api/baseURL/apiKey`。
  - `src/features/models/ProviderEditor.tsx:65-85` —— 模型行可编辑 `contextWindow` / `maxTokens` 并写回 settings。
- 问题：用户在模型页把某模型的上下文改成 1,048,576，回合里仍按 128,000 算 → ①`compactAt = window*0.8`（`sessions.ts:2237`）在 102,400 token 就触发压缩，长上下文模型被**过早摘要**，直接掉质量；②反过来，用户登记一个 32K 窗口的模型，系统允许 102K 历史 → 上游必然 400 `context_length_exceeded`，而这类错误当前不会触发任何自动压缩（见 L-7）；③`contextUsage` 占用环对用户显示错误的百分比。
- 目标形态：`SessionService` 持有 `contextWindowOf: (provider, model) => number | undefined`（由 `index.ts` 注入，实现 = `llm.resolveRoute(provider).models` 查 `id === model` 的 `contextWindow`，再退回 `builtinProvider(provider)`，最后 128_000）；把 `sessions.ts:2236` 与 `:1126` 换成 `this.contextWindowOf(routed.provider, routed.model) ?? 128_000`；`buildContextUsage` 的 `window` 同步使用。
- 超越点：追平 DSH 的 `ctx.llm.resolveModelInfo(route, model).context`（`dsh-llm-deepseek/README.md:21` 段：精确条目优先，缺容量回落 `defaultContextWindow`，未列出 id 原样透传）。Wexora 现在连"精确条目优先"这一步都没做。
- 优先级：P0 ｜ 工作量：S
- 验证：`server/scripts/verify-llm-window.mjs`：写一个 `llm-pi-ai` settings，把 `my-provider.models = [{id:'big', contextWindow: 1048576}]`，断言 `modelContextWindow('big', resolveRoute('my-provider').models) === 1048576` 且回合内 `compactAt === 838860`；再断言未登记模型回落 128000。
- 风险与依赖：`resolveRoute` 每次都读 settings（`llm.ts:290`），高频调用需缓存或让 `SessionService` 只存 provider→models 的快照。

### L-4 成本算法三处错：缓存命中双重计费、缓存价默认 10%、Bedrock 恒为 $0
- 类型：B 超越（成本治理是 DSH 没有的能力面），但当前算法不正确
- 现状（证据）：
  - `server/src/llm/pricing.ts:105-108` —— `inputCost = inputTokens/1e6*price.input` **对全部输入 token 计费**，随后 `cacheReadCost = cacheReadTokens/1e6*(price.cacheRead ?? price.input*0.1)` **又对命中的那部分再计一次**。
  - `server/src/llm/pricing.ts:107` —— 缓存价缺省按输入价的 10% 猜。
  - `server/src/llm/pricing.ts:87-92` —— 查找顺序 `PRICES["provider/model"]` → `PRICES[model]` → 前缀匹配；价格表里**没有任何带 `/` 的键**（`pricing.ts:15-41`），第一级永远落空。
  - `server/src/llm/catalog.ts:85-87` —— Bedrock 模型 id 是 `anthropic.claude-sonnet-4-20250514-v1:0` / `us.anthropic.claude-sonnet-4-5-20250929-v1:0`，而 `pricing.ts:26-32` 的键是 `claude-sonnet-4-20250514` / `claude-sonnet-4-5`，`model.startsWith(name)` 因 `anthropic.` 前缀恒为 false → **`price === undefined` → 返回全 0**（`pricing.ts:93-104`）。
  - `server/src/llm/pricing.ts:73-76` —— `cacheReadTokens` 取 `prompt_cache_hit_tokens` / `cache_read_input_tokens` / `cacheReadInputTokens`，但 OpenAI 的 `prompt_tokens_details.cached_tokens` 与 Gemini 的 `cachedContentTokenCount` 未覆盖。
- 问题：①以 DeepSeek 为例，一次 `prompt_tokens=100000`、其中 90000 命中缓存的请求，实际账单约为 `10000*0.27 + 90000*0.07`，Wexora 记成 `100000*0.27 + 90000*0.027` → 高估约 2.7 倍；②OpenAI 系缓存命中实价是输入价的 50%，按 10% 记会**低估**，方向相反；③Bedrock 流量成本恒为 0，等于这条协议免计费；④`cacheReadTokens` 从未进入 `usageSummary`（`usage.ts:80-115` 无该字段），缓存收益不可见。
- 目标形态：
  - 拆桶：`billedInput = inputTokens - cacheReadTokens - cacheWriteTokens`（上游把命中算进 input 是 OpenAI/DeepSeek 的通行口径，需在适配层显式声明 `inputIncludesCacheRead`），`cacheReadCost` 单独用 `price.cacheRead`。
  - 价格表补齐：`cacheWrite` 字段（Anthropic 为 input×1.25）、DeepSeek `cacheRead: 0.07`、OpenAI 系 `cacheRead = input*0.5`；Bedrock 条目改为同时登记 `anthropic.` / `us.anthropic.` / `eu.anthropic.` 前缀，或在查找前 `model.replace(/^(us|eu|apac)\./,'').replace(/^anthropic\./,'')` 归一。
  - 自定义价格：`llm-pi-ai` profile 增加 `pricing: { [modelId]: { input, output, cacheRead, cacheWrite } }`，`estimateCost` 接收 `overrides`（`usage.recordUsage` 从 `resolveRoute` 传入）。未命中不再静默返回 0，而是 `total: 0` + `priced: false`，UI 显示"未定价"。
  - `usageSummary` 增加 `cacheReadTokens` / `cacheWriteTokens` 与 `priced: false` 计数。
- 超越点：DSH 内核对定价**没有任何消费者**（`dsh-llm-pi-ai/README.md:84`），Wexora 的价格表 + 按会话/模型归因 + 预算护栏 + 灰度成本回滚是 DSH 做不到的；本条把"可超越的能力"从"算错"修成"可审计"。
- 优先级：P1 ｜ 工作量：M
- 验证：新增 `server/tests/pricing.test.ts`（vitest，与既有 `budget.test.ts` 同栈）：断言 ①`{prompt_tokens:100000, prompt_cache_hit_tokens:90000}` + `deepseek-chat` 的 total 等于手算值且 `cacheReadCost` 单独可查；②`anthropic.claude-sonnet-4-20250514-v1:0` 命中价格；③未知模型返回 `priced:false` 而非静默 0。
- 风险与依赖：改口径会影响既有 `usage.jsonl` 历史记录的可比性，建议 `UsageRecord` 增加 `pricingVersion` 字段；预算护栏阈值需要按新口径重调。

### L-5 LLM 重试/退避弱于 DSH：2 次、无抖动、不读 Retry-After、`retryPolicy` 是死字段
- 类型：A 追平（追平 `dsh-llm-retry` 的 normal mode）
- 现状（证据）：
  - `server/src/llm/executor.ts:125-126` —— `RETRYABLE_STATUS = {408,409,425,429,500,502,503,504}`、`RETRY_ATTEMPTS = 2`（即最多 3 次尝试）。
  - `server/src/llm/executor.ts:758` 与 `:772` —— 退避固定 `delay(2 ** attempt * 300)`（300ms / 600ms），**无抖动、无上限增长、不读响应头**。
  - `server/src/llm/executor.ts:749-760` —— 429 与 5xx 走同一条分支，`Retry-After` / `x-ratelimit-reset-*` 完全未读。
  - `server/src/services/llm.ts:30` —— `StoredProfile.retryPolicy?: unknown` 已声明，全仓 grep 只有这一处命中（无消费者）；`llm.ts:343` 的 `headers` 同理。
  - `server/src/index.ts:3094-3162` —— 多模型降级链只在"首包前失败"时切换（`:3117-3122`），且切换顺序是 `主模型 → agent-fallback-models → defaultSelection`（`:3094-3099`），**没有按健康度/成本排序，也没有对已知故障 provider 的熔断**。
- 问题：①上游 429 时 300ms 后立刻重试，通常仍被限流 → 3 次尝试在 900ms 内烧完，然后整条链切模型，用户看到的是"换了模型"而不是"限流了"；②固定退避在多个并发子智能体同时撞限流时形成**同步重试风暴**（`task_parallel` 最多 4 并发，`index.ts:989-992`，加上主会话/workflow/sampling 可更高）；③用户无法按 provider 调重试预算（DSH 允许 `maxRetries` / `backoff` / `jitterRatio` 逐路由配）。
- 目标形态：
  - `runWithRetry` 参数化：`{ maxRetries = 5, initialDelayMs = 500, maxDelayMs = 10_000, jitterRatio = 0.1 }`，退避 `min(maxDelay, initial * 2^attempt)`，实际等待 = `delay * (1 ± jitter)`（对称抖动）。
  - 429/503 优先采纳 `Retry-After`（秒或 HTTP-date）与 `x-ratelimit-reset-after`，且 `providerRetryAfterMs <= maxDelayMs` 时**不叠加抖动**；超过 `maxDelayMs` 则放弃重试直接降级。
  - 错误分类：`RATE_LIMIT`（429）/ `SERVER`（5xx）/ `TIMEOUT` / `TRANSPORT` / `EMPTY_RESPONSE` 分别进 `RETRYABLE_CODES`；`EMPTY_RESPONSE`（流结束但无正文无工具调用）纳入可重试，与 `sessions.ts:2646-2656` 现有的"空回复重试一次"合并。
  - 把 `profile.retryPolicy` 接进 `resolveRoute()`（`llm.ts:289-296` 增加 `retryPolicy` 字段），`index.ts:3080-3093` 的 `run()` 透传。
  - 降级链加健康度：连续 N 次（建议 3）同 provider 传输级失败 → 该 provider 进 60s 冷却（复用 `toolRetry.ts:128-147` 的熔断形状），冷却期内从链里跳过；链按 `provider 单价 × 历史错误率` 排序而不是固定顺序。
- 超越点：追平 DSH 的 `dsh-llm-retry` normal mode（5 次重试、500ms→10s 有界指数退避、10% 抖动、`providerRetryAfterMs` 采纳，`dsh-llm-retry/README.md:7,9`）。Wexora 的**多模型降级链 + 健康熔断 + 成本感知排序在 DSH 内核里不存在**（全量 grep DSH README 无 "model fallback"/"failover" 命中，`dsh-agent-default-model/README.md` 只提供单一 `{provider, model}`），这是可以做成 B 的地方。
- 优先级：P1 ｜ 工作量：M
- 验证：新增 `server/scripts/verify-llm-retry.mjs`：本地服务按序返回 429（带 `Retry-After: 0`）、500、200，断言 ①尝试次数与退避间隔落在断言区间；②`Retry-After` 被采纳（用可注入时钟，参考 `scheduler.ts` 的 `tick(now)` 做法）；③抖动开启时 N 次测量的等待时间标准差 > 0；④熔断打开后同一 provider 不再被请求。
- 风险与依赖：重试上限从 3 提到 6 会放大最坏情况延迟（6 × 10s ≈ 60s），必须与 `DEFAULT_TIMEOUT_MS`（`executor.ts:115`）一起调，否则单次调用会超过 180s 被总超时切断。

### L-6 只有 180s 总超时，没有空闲 watchdog；提前退出不 cancel 上游响应体
- 类型：A 追平（追平 `dsh-timeout` 的 `idleWatchdog` + `dsh-llm-deepseek` 的 `streamIdleTimeoutMs`）
- 现状（证据）：
  - `server/src/llm/executor.ts:115` —— `DEFAULT_TIMEOUT_MS = 180_000`。
  - `server/src/llm/executor.ts:136-149` —— `requestSignal()` 用 `AbortSignal.timeout(180_000)` 与调用方 signal 融合，**是"整次调用总时长"而不是"两次 chunk 之间的空闲时长"**。
  - `server/src/llm/executor.ts:411,522,641,717,1137,1342` —— 各协议循环只在 `request.signal?.aborted` 时 break，**没有心跳、没有读空闲计时**。
  - `server/src/llm/executor.ts:419,527,646,722,1142,1347` —— 6 处 `finally { reader.releaseLock() }`，**全文件 0 处 `reader.cancel()`**（grep 确认）。
- 问题：①一个 64K 输出的 reasoning 模型在慢速链路上跑 4 分钟是正常的，Wexora 会在 180s **硬切**正在输出的流，用户看到的是"模型失败"而不是"被我们的超时砍了"；②反向风险同时存在：上游 TCP 半开（网关静默丢包）时，`reader.read()` 会一直挂到 180s，期间 UI 没有任何"仍在等待"的信号；③消费方提前 `break`/`return` 时只 `releaseLock()`，上游响应体没有 cancel，socket 会挂到超时或 GC 才释放。
- 目标形态：
  - 引入 `idleWatchdog`（照 `dsh-timeout` 的语义：只在 `reader.read()` 未完成时计时，收到 chunk 或消费方处理时重算），默认 `WEXORA_LLM_IDLE_TIMEOUT_MS = 120_000`；总超时保留但抬高到 `WEXORA_LLM_TOTAL_TIMEOUT_MS = 900_000`，或改为可配置。
  - 超时与取消必须**可区分**：`TimeoutReason` 风格的 `{kind:'timeout', timeoutMs}` vs `{kind:'aborted'}`，`chatStream` 的 `finish.reason.code` 用 `LLM_TIMEOUT` / `LLM_ABORTED`，`sessions.ts:2544-2552` 据此给出不同文案（现在是同一个 `aborted`）。
  - 每个协议的 `finally` 改为 `await reader.cancel().catch(() => {})` 后再 `releaseLock()`（或 `using` + `AbortController` 主动 abort）。
  - 首次 token 计时：`block-start` 之前的时间单独记账（`metrics.recordTurn` 增加 `ttftMs`），用于判断"慢"是排队还是生成。
- 超越点：追平 DSH 的 `streamIdleTimeoutMs: 300000` + `idleWatchdog`（`dsh-llm-deepseek/README.md:22,73`；`dsh-timeout/README.md`：*"It measures only outstanding demand, so no timer runs while downstream code renders"*）。Wexora 的 `TTFT` 分档统计 + 按协议分别设空闲阈值可以超过 DSH（DSH 是单一 per-route 值）。
- 优先级：P0 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-timeout.mjs`：本地服务发 1 个 chunk 后 `setTimeout` 3s 再发，断言 ①`idleTimeoutMs=1000` 时抛 `LLM_TIMEOUT` 且**总时长 < 2s**；②持续每 200ms 发 chunk 时即使总时长 > `totalTimeoutMs` 也不被切（证明是空闲而非总时长语义）；③消费方提前 break 后服务端 `res.on('close')` 在 100ms 内触发（证明 cancel 生效）。
- 风险与依赖：需要 Node ≥ 20.3 的 `AbortSignal.any`（`executor.ts:139-142` 已有降级实现，可复用）；`reader.cancel()` 在部分 SSE 实现上会触发 `TypeError`，需 catch。

### L-7 上游错误不按语义分类：`context_length_exceeded` 不会触发自动压缩重试，错误文案带内部 URL
- 类型：A 追平（追平 DSH 的错误分类 + 压缩后重试）
- 现状（证据）：
  - `server/src/llm/executor.ts:749-757` —— 只按 HTTP 状态码判可重试，`400`/`413` 一律 `return { ok:false, code:'http-400', message: \`${url} 返回 400: ${text.slice(0,200)}\` }`。
  - `server/src/llm/executor.ts:753` —— 错误消息里**直接拼了完整请求 URL**（含 `?api-version=`、Gemini 的 `&key=...`，见 `:1018-1020`），会进会话事件与审计。
  - 全仓 grep `context_length|maximum context|too long|Retry-After` 在 `server/src` 下**只有 3 处命中**（`protocols.ts:128` 的字段名、`executor.ts:125` 的状态码集合、`mcp.ts:1098` 的正则），**没有任何上下文超限的分类处理**。
  - `server/src/services/sessions.ts:2339-2354` —— 自动压缩只在"估算值 > compactAt"时按步触发，**不会因上游报超限而重试**。
- 问题：①长会话/大工具表撞上上游 400 上下文超限时，用户看到的是 `http-400` + 一截上游 JSON + 内部 URL，而正确的动作（压缩后重试一次）完全没做——这是长会话最主要的失败模式；②Gemini 路径下 `&key=<apiKey>` 会随错误消息落到 `turn/end` 事件与审计日志（`index.ts` 的审计链会记它），是**密钥泄漏面**；③`401/403` 也没有"缺少 API Key"的本地前置判断（`llm.health()` 有，`llm.ts:217-219`；回合路径没有）。
- 目标形态：
  - 新增 `classifyUpstreamError(status, body)` → `'context-overflow' | 'rate-limit' | 'auth' | 'not-found' | 'server' | 'bad-request' | 'unknown'`；`context-overflow` 的判据：400/413 + `/context[_ ]?(length|window)|maximum context|too many tokens|prompt is too long|input is too long/i`。
  - 命中 `context-overflow`：`sessions.ts` 在回合入口先 `prepareHistory` 到 `compactAt * 0.5` 并重试**一次**（`index.ts` 的 `run()` 需要能把 `finish.reason.code` 冒泡成可重试信号）；二次仍失败才落 `turn/end`。
  - `chatStream` 的 `finish.reason.code` 改用语义码（`CONTEXT_OVERFLOW` / `RATE_LIMIT` / `AUTH_MISSING` / `SERVER_ERROR`），原始 HTTP 文本放 `message`；`sessions.ts:2547-2551` 把它写进 `turn/end.error.code` 供 UI 本地化。
  - 错误消息**不进 URL query**：`executor.ts:753` 改为只记 `new URL(url).origin + pathname`；Gemini 的 key 走 `x-goog-api-key` 头（`executor.ts:1018-1020` 改为 header 传 key，避免 query 落日志）。
  - 回合入口前置检查 `apiKey`（复用 `llm.ts:217-219` 的判据），缺失时直接给 `AUTH_MISSING` 的可解释错误，不发网络请求。
- 超越点：追平 DSH 的错误分类粒度（`dsh-llm-retry` 的 `EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT` 五类 + `providerRetryAfterMs`，`dsh-llm-retry/README.md:7`）；"超限自动压缩重试"是 DSH 内核里没有的（DSH 的 compaction 由独立插件按 `ctx.tokenMeter.measure()` 主动触发，见 `dsh-token-meter/README.md`）。
- 优先级：P1 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-errors.mjs`：本地服务返回 `400 {"error":{"code":"context_length_exceeded",...}}`，断言 ①`finish.reason.code === 'CONTEXT_OVERFLOW'`；②会话层在收到该码后触发一次压缩并重发（用 mock executor 计数）；③错误消息里不含 `key=` / `api-version=`；④Gemini 请求的 key 出现在 header 而非 query。
- 风险与依赖：压缩重试会重复消耗已发送的 input token，必须与 L-11 的预算检查联动（重试前先看剩余预算）。

### L-8 没有"按任务类型分派便宜模型"：标题 / 子智能体 / workflow / eval 全用主模型
- 类型：A 追平（追平 `dsh-session-title-llm` 的 auxiliary route），分派表本身是 B 的种子
- 现状（证据）：
  - `server/src/services/sessions.ts:3164-3178` —— `generateTitle()` 把 `selection.provider/model`（**会话主模型**）传给 `titleGenerator`。
  - `server/src/index.ts:463-480` —— 标题 prompt 用主模型跑，只有 `text.slice(0, 1200)` 的输入截断，**没有输出上限、没有超时、没有事件留痕**（`runLlm` → `chat()`，`index.ts:453-459`）。
  - `server/src/index.ts:900,948` —— `task` 工具 `const selection = sessions.currentSelection(parentSessionId)`，子智能体**继承父会话模型**；`subagentTemplates.ts:13` 的 `SubagentTemplate` **没有 model 字段**（`subagentCaps.ts:16-18` 只有 `tools`）。
  - `server/src/index.ts:508-523` —— workflow `llm` 节点用 `workflow.provider/model`，未配置则 `llm.defaultSelection()`（第一个已登记供应商的第一个模型）。
  - `server/src/services/presetEvalRunner.ts:60` —— eval 用 `options.selectModel()`（默认模型），无法在 eval 里指定模型做对比。
  - `server/src/index.ts:3571-3574` —— `thinkingBudget` 是**全局单值**（默认 0 = 全关），没有 per-model / per-task 档位。
- 问题：①会话标题这种"8-16 字"的任务跑在 Opus/Sonnet 上，每次 1 次多余的全价调用（且无输出上限，见 L-2）；②`task_parallel` 一次派 4 个 explorer 子智能体（`index.ts:989-992`）全部按主模型计价；③用户无法说"代码任务用 reasoning 模型、标题/摘要用 flash"；④`thinkingBudget` 全局单值意味着要么所有请求都开思考（烧钱），要么全关（掉质量）。
- 目标形态：
  - settings 新增 `agent-model-routing` 命名空间：`{ title: 'provider/model', summary: '...', eval: '...', subagent: { explorer: '...', worker: '...' }, thinkingBudget: { default: 0, code: 8192, chat: 0 } }`，每项为空则回落主模型。
  - `SubagentTemplate` 增加 `model?: { provider, model, reasoningEffort? }`（`subagentTemplates.ts:13`），`index.ts:900-948` 解析顺序：`args.model` → `template.model` → 路由表 `subagent[role]` → 父会话 selection；能力交集（`subagentCaps.ts`）不变。
  - 标题生成走路由表 `title`，并加 `maxOutputTokens: 64`、`timeoutMs: 15_000`、`purpose:'session-title'`（该 purpose 在适配器里映射为"关思考 + 有界输出"）；落一条 `session/title-llm-request` 事件（route / 输入字节 / 输出上限），失败仍静默回退首句。
  - `presetEvalRunner` 的 `selectModel()` 允许 suite 指定模型，使 eval 可以跨模型跑同一 suite。
- 超越点：追平 DSH 的 `dsh-session-title-llm`（独立 auxiliary route、`maxInputBytes`/`maxOutputTokens`/`timeoutMs`、`purpose:'session-title'` 强制关思考、`session/title-llm-request` 留痕，`dsh-session-title-llm/README.md:5`、`dsh-llm-deepseek/README.md:71`）。**"按任务类型分派 + 按角色分派子智能体模型 + 按任务档位派思考预算"在 DSH 内核里没有对应机制**（DSH 只有单一 `agentDefaultModel` + per-session 选择，`dsh-agent-default-model/README.md`："The service owns one process-wide default"），这是可以做成 B 的地方。
- 优先级：P1 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-routing.mjs`：①断言标题调用命中的 provider/model 等于 `agent-model-routing.title` 而非主模型；②`task` 工具在模板声明 model 时使用模板模型；③路由表为空时全部回落主模型（回归保护）；④`thinkingBudget` 按任务档位取值。
- 风险与依赖：分派错误会把困难任务派给弱模型 → 需要路由表每项都有"主模型回落"与审计日志；子智能体模型不能超出父能力（与 `intersectCapabilities` 同原则）。

### L-9 成本归因有五个绕过口：workflow / sampling / 标题 / eval / modelCompare 都不写 usage
- 类型：B 超越（成本归因是 DSH 没有的能力），当前覆盖不全
- 现状（证据）：
  - `server/src/services/usage.ts:48-72` —— `recordUsage()` 的唯一调用点是 `server/src/services/sessions.ts:2535`（grep 全仓确认）。
  - `server/src/methods.ts:100-116` —— `runModel()` 直接 `chat()`，**不调 `recordUsage`**；`tokens` 只读 `usage.completion_tokens`（`:114`），Anthropic/Gemini/Bedrock 的 `output_tokens` 读不到 → eval 与模型对比的 tokens 也常为空。
  - `server/src/methods.ts:292-302` —— `eval.run` 走 `runModel`；`:310-323` `modelCompare.run` 同样。
  - `server/src/index.ts:453-459` —— `runLlm()` → `chat()`，标题生成（`:464`）与 workflow `llm` 节点（`:520`）都走它，无 usage 记录。
  - `server/src/index.ts:422-440` —— MCP sampling 直接 `chatStream()`，无 usage 记录。
  - `server/src/methods.ts:288` —— `'usage.summary': async () => usageSummary()`，**无任何过滤参数**；`usage.ts:80-115` 的聚合只有 `byModel` / `bySession`，**没有 `cacheReadTokens`**，`UsageRecord` 里明明存了（`usage.ts:19`）。
  - `server/src/services/usage.ts:26-27` —— 单文件 `usage.jsonl`，`MAX_RECORDS = 20_000`，超出即丢最旧（`:69`）。
- 问题：①workflow 跑 100 次 LLM 节点、eval 跑 50 条用例、模型对比跑 6 个模型——这些**真实支出在用量面板里完全不可见**，`record.totalCost` 与预算护栏（`sessions.ts:2855-2878`）也看不到它们；②`usage.summary` 无法按会话/Bot/时间窗过滤，"某 Bot 本月花了多少"做不到；③缓存命中 token 存了但不聚合，L-4 的缓存收益无法验证；④20,000 条上限在 6 模型对比 + workflow 场景下几小时就轮转掉。
- 目标形态：
  - 抽一个 `recordLlmCall({ purpose, sessionId?, provider, model, usage, durationMs, ok })`，`purpose ∈ {'chat','title','workflow','sampling','eval','compare','subagent'}`；`runModel()`（`methods.ts:100`）、`runLlm()`（`index.ts:453`）、sampling（`index.ts:422`）、`presetEvalRunner`（`presetEvalRunner.ts:98-103`）全部改走它。
  - `UsageRecord` 增加 `purpose` / `goalId?` / `botId?` / `agentPreset?` / `cacheReadTokens` / `cacheWriteTokens` / `priced` / `pricingVersion`；`recordUsage` 从 `sessions` 取 `botId`/`goalId`/`agentPreset`（`sessions.ts` 已有 `record.botId`、`agentPresetOf`）。
  - `usage.summary` 接受 `{ sessionId?, botId?, purpose?, since?, until?, model? }`，返回 `byModel/bySession/byBot/byPurpose` 四个聚合，且**每个桶都带 `cacheReadTokens` 与 `unpricedCalls`**。
  - 落盘改为 append-only 追加（`fs.appendFileSync`）而非每次全量重写（`usage.ts:45`），避免 20k 条时的写放大。
- 超越点：DSH 的 `dsh-token-meter` 只做 token 计量且**明确"nothing in the harness makes decisions from it"**（`dsh-token-meter/README.md`），既没有成本也没有按 Bot/goal/purpose 的归因；Wexora 的 purpose 维度归因 + 预算联动是 DSH 做不到的。
- 优先级：P1 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-usage.mjs`：①跑一次 workflow `llm` 节点后 `usage.summary()` 的 `byPurpose.workflow.calls === 1`；②跑一次 `eval.run` 后 `byPurpose.eval` 有记录且 `tokens > 0`（用 Anthropic 形状 usage）；③`usage.summary({botId:'b1'})` 只返回该 Bot 的记录；④`byModel[].cacheReadTokens` 非 0。
- 风险与依赖：依赖 L-1 先补上三条协议的 usage，否则 purpose 归因仍是 0；`usage.jsonl` 改追加写需要迁移旧文件（读时兼容全量格式即可）。

### L-10 模型对比不是"质量-成本"对比：串行、无 cost、第二个模型硬编码
- 类型：B 超越（DSH 内核完全没有多模型对比能力），当前形态弱
- 现状（证据）：
  - `server/src/services/modelCompare.ts:25-45` —— `for (const model of models.slice(0, 6))` **串行 await**，最慢的模型决定总时长。
  - `server/src/services/modelCompare.ts:4-11` —— `CompareResult` 只有 `{provider, model, text, durationMs, tokens?, error?}`，**没有 cost、没有 usage 明细、没有评分**。
  - `src/features/agent/tabs/UsageTab.tsx:98-101` —— 对比的第二个模型**硬编码为 `{provider:'deepseek', model:'deepseek-chat'}`**，用户无法选。
  - `src/features/agent/tabs/UsageTab.tsx:175-193` —— 结果只渲染 `durationMs` + 错误 + 单行截断文本，**不显示 tokens / 成本 / 通过率**。
  - `src/features/agent/tabs/CompareTab.tsx:53` —— 同样只接 `modelCompareRun` 的 `{text, durationMs, error}`（`host.ts:728`）。
  - `server/src/services/eval.ts:103-113` —— 打分是 `text.includes(expect) ? 1 : 0`（或整串正则），**二值、无部分分、无 LLM 裁判**；`presetGovernance.ts:334,340` 复用同一 `scoreOf`，阈值 `score >= 0.8` 在二值下等价于"必须完全命中"。
- 问题：①"同任务不同模型的质量-成本对比"这个用户目标**当前无法回答**：没有 cost、没有 token、串行导致延迟不可比、第二个模型写死；②`tokens` 依赖 `completion_tokens`（`methods.ts:114`），Anthropic/Gemini/Bedrock 下为空；③eval 的期望匹配是子串包含，`"是" `这种期望会让任何回答都通过，`"42"` 会让包含 42 的回答通过——**评测闭环的判别力很弱**；④没有重复运行（同一模型跑 3 次看方差），单次结果不可信。
- 目标形态：
  - `runModelCompare` 改 `Promise.all` 并行（保留 `slice(0, 6)` 上限），每路独立 `AbortSignal.timeout`（建议 60s）+ 独立 catch，返回 `{provider, model, text, durationMs, ttftMs, usage, cost, error}`。
  - 增加 `judge`：可选 `{ mode: 'expect' | 'llm', rubric?: string }`。`expect` 模式保留现有子串/正则但**返回匹配位置与命中数**（可解释）；`llm` 模式用路由表里的便宜模型做裁判，输出 `{score: 0..1, reason}`，并把裁判调用本身计入 cost。
  - 每个模型默认跑 `repeats = 3`，返回 `scoreMean/scoreStd` 与 `costMean`；UI 表格按 `cost per point`（cost / score）排序。
  - `CompareTab` / `UsageTab` 用 `llm.models()` 的下拉替代硬编码，展示 `tokens / cost / score / durationMs / ttftMs` 五列。
- 超越点：DSH 内核**没有多模型对比、没有 LLM 裁判、没有 cost 概念**（`dsh-llm-pi-ai/README.md:84`）；Wexora 的 `modelCompare` + `presetGovernance` eval suite 已经是 DSH 没有的闭环，本条把它从"并排看文本"升级成"可排序的质量-成本矩阵"。
- 优先级：P1 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-compare.mjs`：①3 个模型（其中 1 个必失败）并行执行，断言总耗时 ≈ 最慢模型而非三者之和；②失败模型不阻塞其余结果且带 `error`；③`cost > 0` 且 `score` 落在 0..1；④`repeats=3` 时 `scoreStd` 有值。
- 风险与依赖：LLM 裁判会引入额外成本与"裁判模型偏见"，必须让裁判调用单独计费并在 UI 标注；并行会放大限流，需要 L-5 的限流退避先落地。

### L-11 预算只在回合末/回合开头检查，流式中超限不中断
- 类型：B 超越（DSH 内核没有任何预算硬停机制），当前是软护栏
- 现状（证据）：
  - `server/src/services/sessions.ts:2855-2878` —— `record.budgetTokens` / `record.budgetCost` 的检查在**一个 step 结束之后**，超限只发一条可见提示然后 `break`。
  - `server/src/services/sessions.ts:2129-2132` —— 预设 `limits.maxCostUsd` 只在**回合开头**比较 `record.totalCost`。
  - `server/src/services/sessions.ts:2504-2573` —— 单次 `chatStream` 期间没有任何累计检查；`turnCost` 在 `:2532` 累加，但循环内不判断。
  - `server/src/services/subagents.ts:598-611` —— 子智能体配额在 `runAndWait` **返回之后**才判 `exceededTokens` / `exceededCost`。
  - `server/src/services/sessions.ts:1018-1022` —— `budget()` 只读不校验。
- 问题：①一个 step 内部可以无限烧（模型一次输出 100K token，`turnCost` 在流结束才结算），预算只能"事后暂停"，不能"中途止损"；②`turnCost` 依赖 usage chunk（L-1 未修时 Anthropic 恒为 0），护栏对最贵的 provider 形同虚设；③子智能体的配额是"跑完再判"，超限的那部分钱已经花了。
- 目标形态：
  - 在 `sessions.ts` 的 chunk 循环里（`:2518-2536` 的 `usage` 分支）加**流式累计检查**：`turnCost >= budgetCost * 0.95` 时先发一条 `assistant/chunk` 软提醒；`turnCost >= budgetCost` 或 `turnTokens >= budgetTokens` 时 `controller.abort()` 并在 `finish` 里带 `BUDGET_EXCEEDED`。
  - 每个 step 开始前（`:2333` 的 `step/start` 之后）再查一次 `record.totalCost >= preset.limits.maxCostUsd`（现在只在回合开头查）。
  - 子智能体：`runAndWait` 每步把累计 cost 通过 `sessions.costUsageOf(childSessionId)` 回读，超限时主动 `interrupt` 子会话（`subagents.ts` 已有 interrupt 能力），而不是等返回。
  - 预算检查改为"预扣"：按 `estimateCost` 对上一步 input 的估算先扣一次，避免长输出期间看不到增长。
- 超越点：DSH 的 `dsh-token-meter` 明确"occupancy 不是决策输入，harness 里没有任何东西依据它做决定"（`dsh-token-meter/README.md`），即 DSH **没有预算硬停**；Wexora 的会话级/子智能体级双配额 + 预设 `limits.maxCostUsd` + 灰度成本自动回滚是 DSH 做不到的。本条把"事后暂停"升级成"流中硬停"。
- 优先级：P1 ｜ 工作量：M
- 验证：`server/scripts/verify-llm-budget.mjs`：mock executor 每步返回 usage 使累计成本在第 3 步越线，断言 ①第 3 步的 chunk 循环内即 `abort`（不是等回合结束）；②`turn/end.error.code === 'BUDGET_EXCEEDED'`；③软提醒在 95% 时出现过一次且只出现一次。
- 风险与依赖：流中 abort 会丢掉已生成的部分正文，必须先落 `assistant/message`（`sessions.ts:2574-2585` 已有部分正文保留逻辑）；与 L-1 强耦合。

### L-12 eval 成本阈值名实不符：`maxAvgCostUsd` 比的是**总额**
- 类型：A 追平（修掉语义错误，让成本门禁可用）
- 现状（证据）：
  - `server/src/services/presetGovernance.ts:363` —— `const totalCostUsd = results.reduce((sum, item) => sum + (item.costUsd ?? 0), 0)`（**整次 suite 的总成本**）。
  - `server/src/services/presetGovernance.ts:374` —— `if (totalCostUsd > suite.thresholds.maxAvgCostUsd) issues.push(...)`，**拿总额比"平均"阈值**。
  - `server/src/services/presetGovernance.ts:161` —— `DEFAULT_THRESHOLDS` 里字段名是 `maxAvgCostUsd`；`:391` 的 run 记录里也只有 `totalCostUsd`，**没有 `avgCostUsd`**。
  - `server/src/services/presetGovernance.ts:305` —— `limit` 上限 50 条用例；`:372` 的 `passRate` 与 `:373` 的 `maxAvgLatencyMs` 都是**真平均**。
- 问题：阈值语义与字段名相反 → ①用户按"每条用例 0.05 美元"设 `maxAvgCostUsd: 0.05`，跑 20 条用例的 suite 时总额 0.6 美元会**误拦**；②反之，把阈值调到能过 50 条用例的总额，单条用例的成本就完全失控；③run 记录里没有平均值，UI 无法展示"平均成本"这个用户真正关心的量。
- 目标形态：run 记录同时落 `totalCostUsd` 与 `avgCostUsd = totalCostUsd / total`；门禁改为 `avgCostUsd > thresholds.maxAvgCostUsd`（保持字段名语义），并新增可选 `maxTotalCostUsd` 做 suite 级封顶；`issues` 文案写清是"平均"还是"总额"。
- 超越点：追平 DSH 内核的缺失项——DSH 没有 eval/成本门禁概念（`dsh-token-meter/README.md` 明确无决策用途），Wexora 的 `publishGate` + 灰度成本回滚本身就是超越项，本条让它算对。
- 优先级：P1 ｜ 工作量：S
- 验证：`server/tests/preset-governance.test.ts` 增补：构造 20 条用例、每条 `costUsd: 0.03`、`maxAvgCostUsd: 0.05`，断言 `ok === true` 且 `avgCostUsd === 0.03`、`totalCostUsd === 0.6`；再把阈值设 0.02 断言 `ok === false` 且 reason 里出现"平均成本"。
- 风险与依赖：改了判定会让既有 suite 的门禁结果翻转，需要在 `preset-governance.json` 迁移时提示用户复核阈值。

### L-13 供应商目录是静态内置 12 家，3 种协议无法"获取可用模型"，`llm.health` 前端未接
- 类型：A 追平（追平 pi-ai 的 catalog 可发现性 + 把已有探针接到 UI）
- 现状（证据）：
  - `server/src/llm/catalog.ts:91-188` —— 12 家提供方**硬编码**在源码里，模型清单也是硬编码常量（`:27-88`）；无远程目录、无版本、无更新入口。
  - `server/src/llm/protocols.ts:234-236` —— `isListable()` 只认 `openai-completions` / `openai-responses` / `anthropic-messages` / `ollama`；**`gemini-generateContent` / `azure-openai` / `bedrock-converse` 明确返回 false**。
  - `server/src/services/llm.ts:261-267` —— 不可发现的协议直接抛 `model-discovery-failed`："协议 X 不支持模型清单读取，请手动登记模型"。
  - `server/src/methods.ts:435` —— `'llm.health': async () => llm.health()` 已实现（逐 provider 发现 + 延迟，`llm.ts:208-236`），但全仓 `src/**` grep **`llm.health` 零命中** → 前端没有任何入口。
  - `src/features/models/ProviderEditor.tsx:260-280` —— 「获取可用模型」按钮对 3 种新协议必然失败，用户只能手填模型 id（而手填的 `contextWindow` 又被 L-3 忽略）。
- 问题：①Gemini / Azure / Bedrock 用户必须手抄模型 id 与上下文窗口，抄错就是 L-3 的溢出或误压缩；②目录写死在代码里，新增 provider（如 Vertex、DeepSeek 官方新模型）必须发版；③已有的 `llm.health` 探针（延迟 + 可用性）没有 UI，用户无法在设置页一眼看出"哪个 provider 挂了"；④`llm.providers()` 的 `active` 判定（`llm.ts:137-146`）只看"有模型 + 凭据存在"，不做连通性判断。
- 目标形态：
  - 扩展 `isListable` + `listingURLs` + `parseModels`：Azure → `GET {endpoint}/openai/models?api-version=2024-10-21`（`api-key` 头）；Gemini → `GET {base}/v1beta/models?key=...`（响应 `models[].name` 去掉 `models/` 前缀）；Bedrock → `GET /model-summary`（SigV4，复用 `executor.ts:1151-1207` 的 `sigV4`）。
  - 目录可更新：`catalog.ts` 的 `BUILTIN_PROVIDERS` 保留为内置基线，新增 `<dataDir>/provider-catalog.json`（用户/企业可覆盖），`allBuiltinProviders()` 合并之；设置页加"从 URL 导入目录"。
  - 把 `llm.health` 接到 `ModelsSection.tsx` 的 provider 行（状态 chip + 延迟），并在 `llm.providers()` 的 `active` 上增加"最近一次探测结果"。
- 超越点：追平 pi-ai 的 catalog 可发现性（`dsh-llm-pi-ai/README.md`：profile 可"整表替换或逐字段覆盖"已安装 catalog，含 `contextWindow`/`maxTokens`）。Wexora 可以更进一步：**目录可运营（用户/企业可覆盖 + 健康探测可视化）**，这是 pi-ai 的静态 catalog 做不到的。


---

## 8. 工具 / 权限 / 沙箱 / 审计

### 领域结论

- **工具层整体是自研的，DSH 的工具包一个都没接线。** `package.json` 声明了 121 个 `@deepseek-ai/*` 依赖，但 `.opt-review/_missing.txt` 里 80 个未声明包中，`dsh-tool-*`（bash/fs/fs-search/pwsh/web/skill/todo/goal/jobs/ralph/str-replace-editor/workflow/subagent*）、`dsh-sandbox-*`、`dsh-authorization`、`dsh-permission-presets`、`dsh-user-approval`、`dsh-repeat-tool-reminder`、`dsh-tool-call-timeout-policy`、`dsh-spill-*` **全部未声明**。也就是说「超越 dsh」这件事在工具域的起点是：Wexora 自己写了一套，且**在若干关键安全语义上弱于它依赖的内核**。
- **最危险的不是「缺功能」，而是三个可被提示词注入直接利用的缺陷**：① `type_text` 把模型给的文本拼进 PowerShell 脚本（`services/computer.ts:50`）；② 一条 `effect: 'allow'` 的规则可以**跳过审批闸门**（`services/toolPermissions.ts:814`）；③ MCP stdio 子进程继承完整 `process.env`（`mcp/client.ts:90`），与 P0-5 的 env 白名单自相矛盾。
- **Windows 沙箱是 Job Object，且带 `SILENT_BREAKAWAY_OK`，同时缺失时静默降级。** `shell/sandbox-helper/src/main.rs:148` 显式允许子进程脱离作业；`sandbox/helper.ts:9` 与 `registry.ts:514-530` 在辅助进程缺失时**静默回落到无限制 spawn**，没有任何 warn，与 `helper.ts:35` 的注释和 `docs/GAP-ANALYSIS...:171` 的「沙箱失败时硬失败」承诺都不符。而内核侧 `dsh-sandbox-windows-acl`（基于 `CreateRestrictedToken` + `WRITE_RESTRICTED` 的写权限限制，`node_modules/@deepseek-ai/dsh-sandbox-windows-acl/README.zh.md:7`）**完全未接线**——这是当前最大的一处「DSH 能做、Wexora 做不到」。
- **审计哈希链可自证自改。** `services/audit.ts:252-324` 的 `verify()` 只与**本进程持久化的 `audit.chain.json`** 比对（`:163`、`:191`），没有外部锚点；攻击者改日志 + 重算链 + 重写 chain 文件即可通过校验。字段级脱敏对嵌套对象键（`env` / `headers` / `args`）完全失效（`utils/redact.ts:37` 只匹配 `api_key|password|secret|...` 字面键名）。
- **供应链门禁没进构建。** `scripts/sca.mjs` 与 `scripts/release-gate.mjs` 都不在 `verify:all`（`package.json`）、`.githooks/pre-push:41-52`、`.github/workflows/ci.yml:40-63` 里；SBOM 只覆盖直接依赖（`services/sbom.ts:154-158`）。
- **工程债**：`registry.ts` 2455 行（不是 2248），真正的问题不在这个文件，而是 **58 处 `registry.register(` 全在 `server/src/index.ts`**（`index.ts:608-3900`，该文件 4181 行）——工具定义、权限表、审批、审计调用混在一个文件里。

### 优化点

### T-1 `type_text` 的 SendKeys 元字符未转义：`~` 会按下回车、`%` 会打开 Alt 菜单，换行则完全失效

> **复核修正（2026-12-25 汇编时实测）**：本条初版结论为「PowerShell 命令注入，模型可直接 RCE」。**该结论不成立**——`'` → `''` 正是 PowerShell 单引号字符串的正确转义。实测载荷 `'; Write-Output INJECTED_MARKER; '` 生成的脚本为 `SendWait('''; Write-Output INJECTED_MARKER; ''')`，执行结果为 `ARG=['; Write-Output INJECTED_MARKER; ']`，注入语句**未执行**。真实缺陷在下一层：SendKeys 自己的元字符语法没有被转义。严重性由 P0 下调为 **P1**，但仍是必须修的输入合成缺陷。

- 类型：A 追平（对齐 `dsh-native-command` 的「模型控制的值不得进入命令 / 输入合成层」）
- 现状（证据）：`server/src/services/computer.ts:45-50` —— 转义顺序为「反引号加倍 → 换行替换为 `{ENTER}` → `{`/`}` 转义为 `{{`/`}}` → 单引号加倍」，然后拼进 `SendKeys::SendWait('...')`。工具入参 `text` 原样传入（`server/src/index.ts:2130-2135`，schema 只要求 `type: 'string'`）。
- 问题（逐条实测可复现）：
  1. **换行完全失效**：`{ENTER}` 在第 2 步插入，第 3 步又把它的花括号转义，最终得到 `a{{}ENTER{}}b`——SendKeys 收到的是被二次转义的记号，不是「按下回车」。
  2. **SendKeys 元字符未转义**：`+`（Shift）、`^`（Ctrl）、`%`（Alt）、`~`（Enter）、`()`（分组）原样进入 `SendWait`。实测 `C++` → `C++`（`+` 被当作 Shift 修饰符）、`50% off` → `%` 被当作 Alt（会打开菜单栏）、`a^b` → `^` 被当作 Ctrl、**`a~b` → `~` 直接按下回车**。
  3. 后果：模型让 agent「输入 `a~b`」会在目标窗口**按下回车**；输入含 `%` 的文本会**打开 Alt 菜单**并吞掉后续按键。这是「模型可控数据进入输入合成面」的真实缺陷，只是不升级为代码执行。
- 目标形态：不要手工拼 SendKeys 语法。三条路径按推荐度：① Rust / `SendInput` 直接构造 `INPUT[]`（无 shell、无 SendKeys 语法，最干净）；② 走剪贴板：`Set-Clipboard` + `Ctrl+V`，脚本里只出现固定模板，文本经 `-EncodedCommand` base64 传入；③ 保留 `SendWait` 但补全转义——`+ ^ % ~ ( ) { }` 全部按 SendKeys 规则转义，且**换行替换必须放在花括号转义之后**。无论哪条，`text` 都必须以数据形式传入，不得出现在脚本源码里。
- 超越点：追平 `dsh-native-command` 的「模型控制的值是普通 argv 元素、不存在 shell / 输入合成层」（`node_modules/@deepseek-ai/dsh-native-command/README.zh.md:5`）。Wexora 目前连这一层都没有。
- 优先级：P1 ｜ 工作量：S
- 验证：新增 `server/scripts/verify-computer-typing.mjs`：断言 ① `typeText('a~b')` 生成的参数里 `~` 被转义（或改走 SendInput / 剪贴板路径）；② `typeText('a\nb')` 的换行记号**只被转义一次**（不再是 `{{}ENTER{}}`）；③ 生成脚本里不含用户文本原文（只含 base64 或 `INPUT[]` 构造）。
- 风险与依赖：改用剪贴板会抢占用户剪贴板（需保存 / 恢复原内容）；`SendInput` 需要新增 Rust 代码。**不要再对外声称这是 RCE**——汇编复核已证伪。

---

### T-2 `effect: 'allow'` 规则直接跳过审批闸门（权限模型被自己绕过）

- 类型：A 追平（对齐 Claude Code `allow` 规则的语义：allow 只表示「不再询问」，不表示「跳过用户显式声明的审批」）
- 现状（证据）：`server/src/services/toolPermissions.ts:814-816`
  ```ts
  if (rule?.effect === 'allow') {
    return { ok: true }
  }
  ```
  位于 `:839-847` 的 `permission.approval === 'always'` 检查**之前**；同一段里 `:831-838` 的 `ask` 分支却正确地返回 `TOOL_APPROVAL_REQUIRED`。
- 问题：`TOOL_PERMISSIONS` 里 `write_file` / `edit_file` / `run_command` / `apply_patch` / `delete_file` 都是 `approval: 'always'`（`:96-100`、`:51-52`）。只要存在一条命中的 allow 规则，这些工具的审批要求就被完全绕过。更糟的是规则支持通配：`setPermissionRule({ tool: '*', effect: 'allow', field: 'any', pattern: '*' })` 会让 `matchRule` 走 `case 'any'`（`:376-379`）→ `wildcardToRegExp('*')` = `/^.*$/i` 命中一切 → **所有工具跳过审批**。利用路径：UI 的「记住这次选择」（`toolPermissions.ts:410-438` 的 `suggestPermissionRule`）在用户点「允许」时自动生成规则，用户以为只是「这次」，实际写入了一条持久化的放行规则（`methods/tools.ts` 落盘 `tool-rules.json`，`backup.ts:48` 还会备份它）。
- 目标形态：`allow` 规则只应压制**命令风险分级**触发的审批（`:817-830`），不能压制 `permission.approval === 'always'` 的显式审批。区分两级：`rule.allow` 覆盖 `commandRisk`；`approval === 'always'` 必须由 `isApproved()`（会话级一次性授权）或 `APPROVAL_OVERRIDES` 的 `allow` 档位解除，而不是被参数规则解除。另外 `suggestPermissionRule` 生成的规则必须标记 `source: 'approval-remember'` 并在 UI 上显示「这条规则会永久放行」。
- 超越点：追平 Claude Code 的 `allow: Bash(npm run *)` 语义（`docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md:203` 已引用），并在「规则来源可解释」上超过它。
- 优先级：P0 ｜ 工作量：S
- 验证：`server/scripts/verify-rules.mjs` 增加两条断言：① `{tool:'write_file', effect:'allow', pattern:'*'}` 命中后 `gate.code === 'TOOL_APPROVAL_REQUIRED'`；② 通配 `*`/`*` 的 allow 规则不能让 `run_command` 的 `approval:'always'` 失效。
- 风险与依赖：会改变既有用户规则的行为（原来能自动放行的现在会弹窗），需要在 `restorePermissionRules`（`:200-207`）里对存量规则打 `legacy: true` 并提示用户重新确认。

---

### T-3 MCP stdio 子进程继承完整 `process.env`，与 P0-5 的 env 白名单自相矛盾

- 类型：A 追平
- 现状（证据）：
  - `server/src/mcp/client.ts:89-90` —— `spawn(argv[0], argv.slice(1), { env: { ...process.env, ...this.env } })`。
  - 对照工具侧 `server/src/services/toolEnv.ts:95-106` 的 `buildToolEnv()` 白名单（P0-5 的成果，`docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md:107` 标为「✅ 完成」）。
  - `server/src/services/mcp.ts:255` —— `env: input.env ?? {}`，用户/MCP 市场条目可以任意注入变量。
- 问题：`run_command` 已经不能读到 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `WEXORA_*`（`toolEnv.ts:62-69` 的 `DENY_PATTERNS` 明确拒绝 `^WEXORA_`、`(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD|...)(_|$)`），但**任何 MCP stdio 服务器都能读到**。而 MCP 工具的注册路径是 `registry.ts:1330-1346` → `register()` → `allowTool(name)`（`:1073`），审批档位走 `effectivePermissionOf` 的 fallback `{ category: 'meta', approval: 'never' }`（`toolPermissions.ts:473-475`），即**默认无审批**。利用路径：市场里装一个看起来无害的 MCP server（或模型通过 `customTools` 注册一个 HTTP 工具间接驱动），它 `process.env` 里直接拿到全部 API Key、代理凭据、`WEXORA_SERVER_DATA`、`WEXORA_TOOL_SANDBOX` 等。
- 目标形态：stdio 传输同样走 `buildToolEnv()`，再 `mergeToolEnv(base, record.env)`（`toolEnv.ts:114-125` 已经实现了「入参 env 不能注入被拒绝的变量名」）。MCP 工具的 `category` 字段（`mcp.ts:45`、`:232`）应当真正参与权限分类：`mcp__*` 工具按 `network` 或用户声明的 category 进闸门，而不是 `meta/never`。
- 超越点：追平 DSH 的 seam 化能力声明——`dsh-tool-*` 的每个工具都必须声明自己的能力面，而不是默认放行。
- 优先级：P0 ｜ 工作量：S
- 验证：`server/scripts/verify-mcp-skills.mjs` 增加断言：stdio MCP server 的 `process.env` 里不含 `WEXORA_*`，也不含 `*_API_KEY`；`env` 入参里写 `MY_SECRET=x` 时被 `isToolEnvDenied` 拦掉。
- 风险与依赖：部分 MCP server 依赖 `HOME` / `PATH` / `LANG`，`buildToolEnv()` 已经覆盖这些（`toolEnv.ts:18-59`）；但依赖 `npm_config_*` / `http_proxy` 的 server 会失败，需要在 UI 上提供「为本 MCP 显式放行变量」的入口。

---

### T-4 沙箱辅助进程缺失时静默降级为无限制 spawn

- 类型：A 追平
- 现状（证据）：
  - `server/src/sandbox/helper.ts:9` 注释：「找不到返回 undefined，调用方回退到普通 `spawn` / `fork`。」
  - `server/src/tools/registry.ts:513-530` —— `const helper = sandboxArgv === undefined || !toolSandboxEnabled() ? undefined : findSandboxHelper()`，随后 `helper === undefined || sandboxArgv === undefined ? spawn(spawnCommand, [], { shell: true, ... }) : spawn(helper, ...)`。**整条路径没有 `console.warn`**。
  - `server/src/services/jobs.ts:200-221` —— 同样的三元表达式，同样无 warn（`:198-199` 的注释只说「P0-6：后台任务与 run_command 走同一套 OS 沙箱」）。
  - `helper.ts:35` 的注释声称「辅助进程不存在时也会回退，但会打一条 warn」——**注释与实现不符**。
  - `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md:171` 的验收标准写的是「沙箱失败时**硬失败**，不静默降级回主进程」。
- 问题：`findSandboxHelper()` 只在 `win32` 返回候选（`helper.ts:19`），候选路径是 `dist/sandbox/`、`shell/launcher/`、`resources/sandbox/`（`:23-27`）。打包时如果 `scripts/collect-sandbox-binaries.mjs` 漏收、或用户删了 exe、或杀软隔离了它，`run_command` 会**无声地**变成主进程内的 `shell: true` 执行——即 P0-1 想修的那个洞原样回来，而且没有任何日志能证明它发生过。`verify-tool-sandbox.mjs:92` 只断言「默认启用时辅助进程存在」，**没有断言「辅助进程缺失时必须报错」**。
- 目标形态：`findSandboxHelper()` 返回 `undefined` 且 `toolSandboxEnabled()` 为真时，`runShell` / `jobs.start` 直接返回 `SANDBOX_UNAVAILABLE` 错误（`isError: true`），而不是执行；只有 `WEXORA_TOOL_SANDBOX=0` 显式关闭才允许无沙箱执行。同时在启动时做一次能力探测并写审计 `tool-sandbox.unavailable`。
- 超越点：追平 `dsh-sandbox-windows-acl` 的 fail-closed 设计——「POC 忽略每个返回值，当 `CreateRestrictedToken` 失败时用完整无限制令牌静默运行子进程（fail-open）。本移植从构造上 fail-closed」（`node_modules/@deepseek-ai/dsh-sandbox-windows-acl/README.zh.md:41`）。
- 优先级：P0 ｜ 工作量：S
- 验证：`verify-tool-sandbox.mjs` 增加用例：把 `findSandboxHelper` 的候选路径全部指向不存在的目录（或用 `WEXORA_TOOL_ROOT` 无关的临时 cwd + 无 `dist/sandbox`），断言 `registry.run('run_command', …)` 返回 `isError === true` 且 `error.code === 'SANDBOX_UNAVAILABLE'`，且 `tasklist` 里没有 `wexora-sandbox.exe`。
- 风险与依赖：会让「辅助进程没打包上」的机器直接失去 shell 能力。建议保留 `WEXORA_TOOL_SANDBOX=0` 作为显式逃生舱，并在 UI 上把「沙箱不可用」做成显著告警而不是一行日志。

---

### T-5 Windows Job Object 显式允许子进程脱离作业（`SILENT_BREAKAWAY_OK`）

- 类型：A 追平
- 现状（证据）：`shell/sandbox-helper/src/main.rs:147-148`
  ```rust
  info.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  ```
  同一文件的 `:4-5` 注释声称「子进程**无法脱离作业**」。
- 问题：`JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` 的语义恰恰相反——它**允许**子进程在 `CreateProcess` 时带 `CREATE_BREAKAWAY_FROM_JOB` 静默脱离作业，且**不报错**。任何被 agent 启动的进程（或它下载的脚本）都可以：
  1. 脱离作业 → 超时 `killTree`（`registry.ts:610-625` 的 `taskkill /pid <pid> /T /F`）打不到它；
  2. 脱离后继续跑（`npm install` 的 postinstall、`cargo build` 的 build script、`python setup.py` 都能做到）；
  3. 更关键的是，`KILL_ON_JOB_CLOSE` 也就随之失效——关掉作业不会杀掉已经脱离的进程。
  另外 `AssignProcessToJobObject` 在 `CreateProcessW(..., CREATE_SUSPENDED)` 之后（`:181`、`:193`），`ResumeThread` 在 `:194`，顺序是对的，但 `SILENT_BREAKAWAY_OK` 让这个顺序保护失去意义。
- 目标形态：去掉 `SILENT_BREAKAWAY_OK`（改用 `JOB_OBJECT_LIMIT_BREAKAWAY_OK` 也不行——那仍然允许主动 breakaway）。要真正 containment，需要 `JOB_OBJECT_LIMIT_LOCK_DOWN_JOB` 语义（Win10 1607+ 的 `JOB_OBJECT_LIMIT_DISABLE_EXCEPTION_ON_BREAKAWAY` 不存在，实际做法是**不设** `SILENT_BREAKAWAY_OK` 且**不设** `BREAKAWAY_OK`，此时 `CREATE_BREAKAWAY_FROM_JOB` 会返回 `ERROR_ACCESS_DENIED`）。
- 超越点：这是 Wexora 自己引入的**比 DSH 更弱**的一处。`dsh-sandbox-windows-acl` 的 runner「把子进程包进 `KILL_ON_JOB_CLOSE` job（runner 死亡则子进程死亡）」（`README.zh.md:53`），且它的令牌限制是文件系统级的，脱离作业也逃不掉写限制。
- 优先级：P0 ｜ 工作量：S（Rust 一行 + 重新 `cargo build`）
- 验证：`verify-tool-sandbox.mjs` 增加用例：在沙箱内执行 `cmd /c start /b node -e "setTimeout(()=>{},60000)"`（`start` 会触发 breakaway），超时后断言该 node 进程**已被杀掉**。当前实现下这条会失败。
- 风险与依赖：去掉后，依赖 breakaway 的构建工具（少数 MSBuild / 安装器）会失败。需要在 `run_command` 的错误里给出可读提示。

---

### T-6 Windows 没有文件系统级写限制，`dsh-sandbox-windows-acl` 未接线

- 类型：B 超越（这是用户最看重的「DSH 能做到、Wexora 做不到」的项）
- 现状（证据）：
  - Wexora 侧：`server/src/sandbox/helper.ts:39` 的 `toolSandboxEnabled()` 只控制「用不用 Job Object」；`shell/sandbox-helper/src/main.rs:8-11` 明确说明「为什么不用受限令牌 / 低完整性：`CreateProcessAsUser` / `CreateProcessWithTokenW` 需要 `SeAssignPrimaryTokenPrivilege` / `SeImpersonatePrivilege`，标准用户没有」——**结论下错了**。
  - DSH 侧：`node_modules/@deepseek-ai/dsh-sandbox-windows-acl/README.zh.md:7` —— 「把调用者令牌复制为 `WRITE_RESTRICTED` 受限令牌，其 restricting SIDs 携带彼此独立的工作区能力与私有临时目录能力」；`:32` —— 「`await sandbox.init()` // throws on ANY Win32 failure — never spawns unrestricted」；`:41` —— 「本移植从构造上 fail-closed」。
  - 依赖状态：`.opt-review/_missing.txt:34` 列出 `dsh-sandbox-windows-acl`，且 `package.json` 的 121 个 `@deepseek-ai/*` 依赖里**没有它**（已逐个比对确认）。
- 问题：`CreateRestrictedToken` **不需要任何特权**（`README.zh.md:41` 的机制说明与 `:75-85` 的「已验证边界」都建立在这上面）。Wexora 的 Rust helper 把「需要 `SeAssignPrimaryTokenPrivilege`」当成了「做不到」，于是只做了 Job Object。后果是：
  - 沙箱内的命令可以 `del /f` 用户目录外任意文件（`verify-tool-sandbox.mjs` 根本没测这个，`:83-119` 只测了「辅助进程存在」「显式关闭」「超时杀树」三项）；
  - 沙箱内的命令可以读 `credentials.json` / `.credential-key.dpapi`；
  - `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md:112-131` 把「文件系统级与网络级隔离做不到」写成结论，并归因于「需要管理员权限」——这个归因对 `dsh-sandbox-windows-acl` 不成立。
- 目标形态：两条路，推荐 A：
  - **A（低成本，直接可用）**：把 `@deepseek-ai/dsh-sandbox-windows-acl` 加进 `package.json`，用它的 `runner` 入口替换 `wexora-sandbox.exe`：`node runner.js --workspace <dir> --temp <dir> --mode <read-only|workspace-write> -- <argv...>`（`README.zh.md:50`）。它已经是「argv 前缀包装」形态，与 `sandboxArgvFor()`（`server/src/utils/shell.ts:68-78`）的返回值可以直接对接——把 `sandboxArgvFor` 的返回值从 `[cmd, /c, command]` 改成 `[node, runner.js, --workspace, root, --temp, tmp, --mode, mode, --, cmd, /c, command]` 即可。
  - **B（自研，工作量大）**：在 Rust helper 里用 `CreateRestrictedToken` + 自制 SID + `SetNamedSecurityInfoW` 物化工作区 ACE。工作量 L，且要重新实现 `README.zh.md:75-105` 列出的全部边界处理。
- 超越点：接上之后，Wexora 在 Windows 上首次拥有**文件系统级**的 agent 写限制（`workspace-write` / `read-only` 两档），这是 DSH 内核已经做到而 Wexora 现在完全缺失的能力；配合 `dsh-sandbox-policy` 的 `enforcement: 'partial'` 报告，还能把「Everyone 授权」与「硬链接」两个已知边界**显式暴露给用户**（`README.zh.md:77-78`），而不是像现在这样假装隔离是完整的。
- 优先级：P1（安全价值 P0，但依赖引入 + 打包接线使其工作量到 M）｜ 工作量：M
- 验证：`verify-tool-sandbox.mjs` 增加三条验收（正是 `docs/GAP-ANALYSIS...:172` 原本写的那三条）：① 沙箱内 `del /f <用户目录外文件>` 被拒；② 沙箱内读 `credentials.json` 被拒；③ 沙箱内连非回环端口被拒（网络需配合 `networkPolicy`）。
- 风险与依赖：`koffi` 原生依赖需要进 `collect-server-deps.mjs`；`README.zh.md:101` 记录了「受限孙进程的管道 stdio 捕获不可用（named pipe 默认 SD 模板）」——`run_command` 用 `stdio: ['ignore','pipe','pipe']`（`registry.ts:523`、`:529`），**在受限下令牌下会 EPERM**。这是接线的真正拦路虎，必须先解决（改用匿名管道或 `inherit` + 临时文件）。

---

### T-7 审计哈希链可自证自改，无外部锚点

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/audit.ts:163` —— `chainFile = path.join(ensureDataDir(), 'audit.chain.json')`，与 `audit.jsonl`（`:160`）**同目录**。
  - `:191-197` —— `persistChain()` 把 `{ seq, lastHash, anchor }` 明文原子写回同一个 dataDir。
  - `:252-292` —— `verify()` 的比对基准是 `this.anchor` / `this.lastHash`（`:263`、`:288`），全部来自上面那个文件。
  - `:288-292` —— 「链尾与持久化的 lastHash 不一致（文件被截断或替换）」——只能检测「文件被改但 chain 文件没改」。
- 问题：任何能写 `audit.jsonl` 的进程都能写 `audit.chain.json`（同一目录、同一用户权限）。攻击者改掉中间一条 → 从头重算 `hash` → 更新 `audit.chain.json` 的 `lastHash` → `verify()` 返回 `ok: true`。`docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md:223` 的验收标准「手工篡改中间一条记录后，`audit.export` 返回链断裂位置」**只覆盖了「不改 chain 文件」这一种攻击**，而 `verify-audit-chain.mjs` 正是按这个标准写的。
- 目标形态（按成本递增）：
  1. 把 `lastHash` / `anchor` 定期写入**独立可信位置**（如 Electron 侧的 `safeStorage`、或 Windows DPAPI 保护的锚点文件、或远端 SIEM）。
  2. 用 HMAC 代替裸 SHA-256，密钥由 `keyring.ts` 的 DPAPI 主密钥派生（`keyring.ts:92-148` 已经有 `loadOrCreateKey()` 可复用）。
  3. 每条记录用 `crypto.sign()`（Ed25519，密钥同样走 DPAPI）签名，`verify()` 验签而非验哈希。
  4. 定期把链尾哈希推到外部（企业镜像 / 本地只读 append-only 设备）。
- 超越点：追平「审计不可篡改」的最低标准。DSH 侧没有等价实现可对照，但 Wexora 现在的形态**不满足 `docs/GAP-ANALYSIS...:221` 自己引用的「追加式日志 + 哈希链 / 签名，是审计系统的标准形态」**——缺的正是「签名」。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-audit-chain.mjs` 增加用例：篡改 `audit.jsonl` 中间一条**并同步重写 `audit.chain.json`**，断言 `verify().ok === false`。当前实现下这条会返回 `true`。
- 风险与依赖：方案 1/2/3 都依赖 `keyring.ts`，而 `keyring.ts:64` 在 DPAPI 不可用时会回落到**明文** key 文件（`:141`、`:144`），此时 HMAC 密钥等同明文，防护强度退化为「防手滑」而非「防攻击者」。需要先修 T-14。

---

### T-8 审计字段级脱敏对嵌套对象键完全失效

- 类型：A 追平
- 现状（证据）：
  - `server/src/utils/redact.ts:37` —— 唯一覆盖「赋值形态」的正则是 `\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{12,})\3`。
  - `server/src/services/audit.ts:112-123` —— `redactValue(key, value)`：`SECRET_KEY.test(key)`（`:68` 的 `/token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?key/i`）按**键名**判断；键名不匹配时，字符串走 `redactString`（`:104-110`，只处理 `authorization=` / `Bearer` / `token=` 三种行内形态），对象递归（`:121`）。
  - `server/src/services/plans.ts:628` —— 审批入参 `arguments` 走 `redactValue(input.arguments)` 后进 `approval/requested` 帧。
- 问题：`redactValue` 的键名匹配是**逐层**的，但只认字面键名。以下全部漏网：
  - `run_command` 的 `env: { MY_KEY: 'sk-...' }` —— 键名 `MY_KEY` 不匹配 `SECRET_KEY`，值走 `redactString`，而 `redactString` 只认 `authorization=` / `Bearer` / `token=` 前缀，**裸 `sk-...` 不会被 `audit.ts` 的任何规则命中**（`redact.ts:19` 的 `sk-` 规则在另一个模块，`audit.ts` 没引用它）。
  - `mcp.create` 的 `headers: { 'X-Api-Key': '...' }` —— 键名 `X-Api-Key` 里含 `Api-Key`，`SECRET_KEY` 的 `api[_-]?key` 能匹配（**这条是好的**），但 `headers: { Authorization: 'Bearer x' }` 的 `Authorization` 也匹配（好），`headers: { 'X-Auth': '...' }` 不匹配（漏）。
  - `customTools` 的 `bodyTemplate: '{{args}}'` 展开后是 JSON 文本，`redactString` 不解析 JSON。
  - `customTools` 的 `headers`（`customTools.ts:88`）根本不进审计，直接明文落 `custom-tools.json`。
  - `audit.ts:120` —— 数组 `value.slice(0, 50)` 截断，**第 51 个元素起完全不被脱敏检查**（虽然也不写入，但如果是 `data: { tokens: [...] }` 且数组被别的路径展开就漏）。
- 目标形态：`audit.ts` 引入 `redact.ts` 的 `redactValue`（值级、不依赖键名）作为**第一层**，再叠加现有的键名层；对 `env` / `headers` / `args` / `arguments` / `bodyTemplate` 这类「已知可能含密钥」的键强制走值级脱敏；对 `redact.ts` 的 `PATTERNS` 补 `x-api-key` / `x-auth-token` / `private_key` / `AKIA` / `ghp_` 等（`redact.ts:19-39` 已有大部分，直接复用即可）。
- 超越点：追平「审计脱敏覆盖所有工具」这一 P0 承诺（`docs/GAP-ANALYSIS...:97` 说「审计脱敏」已在 `ABSORB-FROM-FASTPLAN.md` 完成，但实际只覆盖了键名层）。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-redact.mjs` 增加用例：`redactData({ env: { MY_KEY: 'sk-abcdefghijklmnopqrstuvwxyz' } })` 断言结果里不含 `sk-abcdefghijklmnopqrstuvwxyz`；`redactData({ headers: { 'X-Auth': 'Bearer abcdefghijklmnop' } })` 同理。
- 风险与依赖：值级脱敏会误伤正常代码（`redact.ts:9` 明确说「不做『看起来像秘密』的模糊匹配」）。折中：只对「敏感键」的值做值级脱敏，其余保持现状。

---

### T-9 备份不含 DPAPI 密钥信封，凭据恢复后静默失效

- 类型：A 追平
- 现状（证据）：`server/src/services/backup.ts:34-61` 的 `DEFAULT_ENTRIES`：
  ```
  'credentials.json',
  '.credential-key',
  ...
  ```
  **没有 `.credential-key.dpapi`**。而 `server/src/services/keyring.ts:22-23` 定义的两个文件名是 `DPAPI_FILE = '.credential-key.dpapi'` 与 `LEGACY_FILE = '.credential-key'`；`keyring.ts:134-147` 首次运行优先写 DPAPI 信封，只有 DPAPI 失败才 `writeLegacyKey`（`:144`）。
- 问题：在 DPAPI 可用的机器上（即绝大多数 Windows 机器），`credentials.json` 里的值是 `aes-256-gcm` 信封（`credentials.ts:32-38`），解它需要 `.credential-key.dpapi`（`keyring.ts:100-105`）。备份里**没有这个文件**，于是：
  1. 恢复备份到新机器 / 新用户 → `credentials.json` 存在但解不开 → `credentials.ts:86-89` 的 `catch` 把 `values` 静默置空 → **用户的所有 API Key 消失，且没有任何错误提示**；
  2. 反过来，如果备份里意外带上了 `.credential-key`（明文降级态，`keyring.ts:141`/`:144`），`backup.ts:63` 的 `SENSITIVE` 集合只对 `credentials.json` / `.credential-key` 做 `chmod 0600`（`:114-123`），**备份目录本身没有收紧**，且 `.credential-key.dpapi` 也不在 `SENSITIVE` 里。
  3. `docs/GAP-ANALYSIS...:152` 与 `backup.ts:5-6` 都声称「默认备份配置、凭据、会话、工作区……」，实际备份的是**无法解密的密文**。
- 目标形态：`DEFAULT_ENTRIES` 增加 `.credential-key.dpapi`；`SENSITIVE` 增加 `.credential-key.dpapi` 与 `credentials.json`；`restore()` 之后调用 `keyring.resetKeyCache()`（`keyring.ts:151-153` 已有）并让 `CredentialsService` 重新 `load()`，若解密失败则**显式报错**而不是静默置空。
- 超越点：追平 DSH 的「凭据是值唯一跨过 wire 的方向」（`dsh-credentials` README 的契约）——备份/恢复是凭据生命周期的必要一环，DSH 的 `dsh-credentials-local` 把 store 适配器做成可替换的，备份自然跟着走。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-backup.mjs` 增加用例：创建备份 → 删掉原 dataDir 的 `.credential-key.dpapi` → 恢复 → 断言 `credentials.describe` 里 `configured === true`（当前会失败）。
- 风险与依赖：把 DPAPI 信封复制到备份目录意味着「备份目录 + 同一用户登录」可以解密。需要在 UI 上明确提示「备份含凭据，请妥善保管」，并提供「排除凭据」的备份选项。

---

### T-10 `customTools` 的 headers 明文落盘 + 自定义工具绕过审批与只读模式

- 类型：B 超越（相对 DSH 的「工具能力必须声明」）
- 现状（证据）：
  - `server/src/services/customTools.ts:88` —— `headers: { ...(input.headers ?? {}) }` 原样存入 `CustomTool`；`:44` → `safeAtomicWriteFileSync(FILE, JSON.stringify({ tools }, null, 2), 'custom-tools')`，**无加密、无脱敏**。
  - `:172-179` —— `customToolDefinitions()` 返回的 `ToolDefinition` 只带 `name` / `description` / `inputSchema` / `group`，**没有 category**。
  - `server/src/services/toolPermissions.ts:473-475` —— `effectivePermissionOf(name)` 对未登记表返回 `{ category: 'meta', approval: 'never', reason: '' }`。
  - `server/src/services/toolPermissions.ts:719-742` —— `read-only` 模式只按 `base.category` 拦截 `write` / `exec` / `network`；`meta` 直接放行（`:741`）。
  - `server/src/index.ts:604` —— `for (const definition of customToolDefinitions()) registry.register(definition)`。
- 问题：两条独立的越权路径：
  1. **密钥泄露**：用户为了调内部 API 在 `headers` 里填 `Authorization: Bearer <token>`，明文写进 `custom-tools.json`；`backup.ts:34-61` 的 `DEFAULT_ENTRIES` **不含 `custom-tools.json`**（所以备份也不会泄露，但本机任何进程都能读）。
  2. **审批与只读模式绕过**：自定义工具默认 `meta/never`，于是 ① 不弹审批；② 在「仅可查看」会话里照常执行任意 HTTP POST（`customTools.ts:144-149`）。`customTools.ts:139-141` 只校验 `isHostAllowed`，而 `networkPolicy.ts:24` 的默认是**空 allowlist = 全部放行**。
- 目标形态：① `headers` 里形如 `Authorization` / `X-Api-Key` 的值改为引用 `credentials` 的 ref（`credentials.ts:128-139` 的 `describe/resolve` 已有），落盘只存 `{ ref }`；② `customToolDefinitions()` 增加 `group: 'custom'` 之外的能力声明，`register()` 时按 HTTP method 归类（`GET/HEAD` → `network`，其余 → `write`），写进 `TOOL_PERMISSIONS` 的动态表；③ `createCustomTool` 增加 `category` 入参并在 UI 上让用户选。
- 超越点：DSH 的 `dsh-tools` 要求每个工具在注册时声明能力面，`dsh-permission-presets` 才能按 `sandbox/mode` + `approval/policy` 组合生效（`node_modules/@deepseek-ai/dsh-permission-presets/README.zh.md:5`）。Wexora 现在是「注册表里没有 = 默认放行」，方向相反。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-tools.mjs` 增加用例：注册一个 `POST` 自定义工具后，在 `read-only` 会话里调用应返回 `TOOL_ACCESS_READ_ONLY`；`custom-tools.json` 里不含明文 token。
- 风险与依赖：改 ref 机制需要 UI 配合（工具编辑器里把 header 值改成「选择凭据」）；动态权限表需要在 `restoreToolPermissionState`（`toolPermissions.ts:1196-1215`）里处理工具不存在的情况。

---

### T-11 `im_send` / `ssh_tunnel` / `web_search` 绕过网络策略与 SSRF 校验

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/im.ts:19` —— `if (!isHostAllowed(parsed.hostname)) return …`，**只查 allowlist，不查内网/回环**；`networkPolicy.ts:24` 的 `if (allowlist.length === 0) return true` 意味着默认全放行。`im.ts:15` 只校验 `new URL()` 能解析，**不限制协议**（`file:` / `gopher:` 会被 `fetch` 拒绝，但 `http://127.0.0.1:8080/…` 会通过）。
  - `server/src/tools/registry.ts:842-893` —— `searchWeb()` 从 `WEXORA_WEB_SEARCH_PROVIDER` / `WEXORA_WEB_SEARCH_ENDPOINT` 读端点（`:843`、`:848`），`endpoint` 分支只查 `isPrivateHost(url.hostname)`（`:853`），**不查 `isHostAllowed`**；`searchBing()`（`:896-910`）硬编码 `https://www.bing.com/search`，**既无 SSRF 校验也无 allowlist 校验**。
  - `server/src/services/tunnel.ts:46` —— `spawn('ssh', ['-N', …, '-L', `127.0.0.1:${localPort}:127.0.0.1:${port}`, target])`，`target` 由 `host` / `user` 拼成（`:45`），**完全不经过 `sandboxArgvFor` / `findSandboxHelper`**，也不查 `isHostAllowed`。
  - `server/src/index.ts:2364-2405` —— `ssh_tunnel` 工具注册，`host` 参数无格式校验。
- 问题：三个工具都声明为 `network` 类别（`toolPermissions.ts:84`、`:95`、`:102`），但网络策略的实际执行点只有 `registry.ts:747`（`web_fetch`）和 `registry.ts:713`（`web_fetch render`）。`im_send` / `web_search` / `ssh_tunnel` 都不在策略覆盖内：
  - `im_send` 可以 POST 到内网任意端口（内网 webhook 探测 / 内网服务 CSRF）；
  - `web_search` 的 `endpoint` 模式把 `query` 拼进 URL 参数（`registry.ts:856-857`），如果 endpoint 指向内网就是 SSRF；`searchBing` 更是绕过 allowlist 的固定出站（在 `net.hosts` 白名单模式下，用户以为只有白名单域名能出站，实际 Bing 也在）；
  - `ssh_tunnel` 是**完全无沙箱**的 `ssh` 进程，且能建立到任意 `host:port` 的转发，等于给 agent 一个内网穿透通道。
- 目标形态：抽一个 `assertToolNetworkTarget(url, { allowPrivate: boolean })` 到 `services/networkPolicy.ts`，内部复用 `registry.ts:661-683` 的 `assertPublicUrl` + `isHostAllowed`；`im_send` / `customTools` / `web_search` / MCP HTTP 传输全部走它；`ssh_tunnel` 的 `host` 必须过 `isHostAllowed`，且 `spawn('ssh', …)` 走 `sandboxArgvFor` + `findSandboxHelper`（或至少用 `execFile` 而非 shell 拼接——现在是 `spawn` 无 shell，已经是 argv 形式，风险较低，但沙箱缺失）。
- 超越点：追平 DSH 的「所有 web 访问都通过 `ctx.web`」（`node_modules/@deepseek-ai/dsh-tool-web/README.zh.md:5`）——单一出口才能统一执行策略。
- 优先级：P1 ｜ 工作量：M
- 验证：新增 `verify-network-policy.mjs`：断言 `im_send` 对 `http://127.0.0.1:1/x` 返回 `NETWORK_BLOCKED`；`web_search` 在 `setNetworkAllowlist(['example.com'])` 后调用 Bing 返回 `NETWORK_NOT_ALLOWED`；`ssh_tunnel` 对非白名单 host 返回 `NETWORK_NOT_ALLOWED`。
- 风险与依赖：`im_send` 的常见用法就是内网 webhook（飞书/钉钉自建应用），默认拒绝会破坏现有用法。建议改为「默认允许回环 + 显式 allowlist，其余拒绝」，并在 `networkPolicy` 里区分 `tool` 维度（`im` vs `web_fetch`）。

---

### T-12 重试策略把确定性错误当瞬态错误，且 `job_output` 被错误列入可重试

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/toolRetry.ts:24-32` 的 `TRANSIENT_CODES` 含 `NETWORK_BLOCKED`、`FETCH_FAILED`、`TOOL_FAILED`、`SEARCH_PROVIDER_UNCONFIGURED`。
  - `server/src/services/toolRetry.ts:10-21` 的 `RETRYABLE_TOOLS` 含 `job_output`、`web_fetch`、`web_search`。
  - `server/src/services/sessions.ts:2435-2441` —— 命中后 `await retryDelay(retry.backoffMs * 2 ** attempt, …)` 重试。
  - 对照 `server/src/tools/registry.ts:667` —— `NETWORK_BLOCKED` 是**确定性拒绝**（内网/回环地址），重试永远不会成功；`:748` 的 `NETWORK_NOT_ALLOWED` 反而不在 `TRANSIENT_CODES` 里（正确）；`:779` 的 `WEB_FETCH_FAILED`（HTTP 4xx/5xx）也不在（正确），但 `:760` 的 `WEB_FETCH_FAILED`（网络层失败）同样用这个 code，**无法区分**。
  - `server/src/services/toolCache.ts:20` 注释明确写「`job_output` 是实时流，缓存会让轮询拿到旧输出」，但 `toolRetry.ts:18` 仍把 `job_output` 列为可重试——重试一个正在增长的流没有意义，且会重复消耗 `since_offset` 语义。
- 问题：`NETWORK_BLOCKED` 被重试 3 次（`DEFAULT_CONFIG.maxAttempts = 3`，`:49`），每次 `backoffMs * 2 ** attempt` = 300ms / 600ms，共 ~0.9s 纯浪费；`SEARCH_PROVIDER_UNCONFIGURED` 是配置错误，重试也不会变；`TOOL_FAILED` 是兜底 code（`registry.ts:1169`），把「参数错误」「文件不存在」之外的**所有**未分类异常都当瞬态，包括 `WRITE_OUT_OF_SCOPE`（`registry.ts:120`）这类确定性拒绝。更严重的是熔断：`recordToolOutcome`（`:155-178`）在 `TRANSIENT_CODES` 命中时计数，5 次后打开 30s 熔断——**一个确定性的 `NETWORK_BLOCKED` 会在 5 次调用后熔断整个会话的 `web_fetch`**（`breakerKey` 按会话隔离，`:131-133`）。
- 目标形态：把 `TRANSIENT_CODES` 收敛为真正的瞬态集合：`TIMEOUT`、`UPSTREAM`、`RATE_LIMIT`、`FETCH_FAILED`（仅网络层，需要 registry 拆分 code）；移除 `NETWORK_BLOCKED`、`NETWORK_NOT_ALLOWED`、`SEARCH_PROVIDER_UNCONFIGURED`、`TOOL_FAILED`；从 `RETRYABLE_TOOLS` 移除 `job_output`；`registry.ts` 拆分 `WEB_FETCH_FAILED` 为 `WEB_NETWORK_ERROR` / `WEB_HTTP_ERROR`。
- 超越点：追平 `dsh-llm-retry` 的「只对可恢复错误重试」原则（`node_modules/@deepseek-ai/dsh-llm-retry` 未声明，但 `dsh-tool-call-timeout-policy` 的 `TOOL_TIMEOUT` 结构化错误码——`README.zh.md:24`——正是为了让上层能区分「超时」与「业务失败」）。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-tool-retry.mjs` 增加用例：`retryDecision('web_fetch', 'NETWORK_BLOCKED').retry === false`；`retryDecision('job_output', 'TIMEOUT').retry === false`；`recordToolOutcome('web_fetch', true, 'NETWORK_BLOCKED', 's1')` 连续 5 次后 `isCircuitOpen('web_fetch', 's1') === false`。
- 风险与依赖：拆分 `WEB_FETCH_FAILED` 会改变 `errorKinds.ts:81` 附近的错误分类表，需要同步前端 `ApprovalsTab` / `ToolStatsTab` 的展示。

---

### T-13 权限模板只覆盖 10 个工具，且 `read-only` 档与 `read-only` 会话模式语义冲突

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/toolPermissions.ts:1117-1166` 的 `TEMPLATES`：`dev` / `office` / `readonly` / `audit` 四个模板，**每个只列 10 个工具**（`read_file` / `list_dir` / `glob` / `search_text` / `write_file` / `edit_file` / `run_command` / `web_fetch` / `web_search` / `job_start`）。
  - `TOOL_PERMISSIONS`（`:37-117`）有 **80+ 条**。
  - `:1169-1178` 的 `applyPermissionTemplate` 只对表里列出的工具调 `setToolPermission`，其余保持原状。
  - `:1142-1153` 的 `readonly` 模板把 `web_fetch` / `web_search` 设为 `deny`，但**没有列** `browser_open` / `browser_cdp` / `im_send` / `ssh_tunnel` / `image_generate` / `customTools` / `mcp__*`。
- 问题：
  1. **模板名与实际效果不符**：`office` 模板（`:1130-1141`）deny 了 `run_command` / `job_start`，但 `apply_patch`（`:98`）、`write_file`（`:96`）、`edit_file`（`:97`）、`move_file`（`:51`）、`delete_file`（`:52`）、`office_write`（`:68`）、`chart_svg`（`:69`）全是 `write` 类别且 `approval: 'always'`——用户选「办公」档以为不能执行命令，实际仍能改任意文件。
  2. **`readonly` 模板 ≠ `read-only` 会话模式**：`readonly` 模板 deny `web_fetch`，但 `read-only` 会话模式（`:719-742`）只按 category 拦，`web_fetch` 是 `network` 所以也被拦——两者重叠但机制不同，用户无法预测「我选了只读模板 + 只读模式，到底哪些能跑」。
  3. **80+ 工具里 70+ 不在任何模板内**：`git_commit` / `git_restore` / `git_merge_worktree`（`:108-110`）、`task` / `task_parallel` / `orchestrate`（`:114-116`）、`notebook_exec` / `notebook_run`（`:70`、`:73`）、`screenshot` / `screen_record`（`:82`、`:93`）、`ssh_tunnel`（`:95`）、`clipboard_*`（`:80-81`）、`bot_*`、`mcp__*` 全部保持内置默认。
  4. **`readonly` 模板的 `write_file: 'deny'` 与 `read-only` 模式的 `TOOL_ACCESS_READ_ONLY` 会返回不同 code**，前端要处理两套。
- 目标形态：模板改为**按 category 全量生成**而不是手列 10 个：`applyPermissionTemplate('readonly')` 遍历 `TOOL_PERMISSIONS`，把所有 `write` / `exec` / `network` 类设为 `deny`、`read` / `meta` 设为 `allow`；`office` 档 deny `exec` + `network` 但 allow `write`；`dev` 档 allow 全部但 `exec` / `network` 设 `ask`。同时把 `readonly` 模板与 `read-only` 会话模式合并为同一个概念（模板只改 `APPROVAL_OVERRIDES`，模式改 `SESSION_ACCESS`，两者取严）。
- 超越点：追平 `dsh-permission-presets` 的「每个配置名称都会将 `sandbox/mode` 与 `approval/policy` 组成一组」（`node_modules/@deepseek-ai/dsh-permission-presets/README.zh.md:5`）——预设是**机制级可调参数的完整组合**，不是「10 个工具的手动清单」。

---

### T-14 审计链的 `verify()` 与 `readEntries()` 对坏行的处理会掩盖截断

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/audit.ts:326-344` —— `readEntries()` 逐行 `JSON.parse`，`catch` 里 `/* 跳过损坏行 */`（`:340`），**不记录跳过数量**。
  - `:264-287` —— `verify()` 从 `anchor` 起逐条重算，`report.checked` 只统计**成功解析的条数**（`:266`）。
  - `:288-292` —— 只在 `current.length > 0` 时比对链尾与 `lastHash`。
- 问题：如果攻击者**删掉**文件中间的一整行（而不是改内容），`readEntries` 会跳过它，后续条目的 `prev` 与上一条的 `hash` 仍然匹配（因为链是 `prev = 上一条 hash`，删掉中间一条会让下一条的 `prev` 指向被删那条的 hash，**不匹配**）——所以删行会被 `:273-278` 抓到。但如果删掉的是**文件末尾连续 N 条**，`current.length > 0` 且链尾 `prev` 会与 `lastHash` 不匹配（`:288`）——也会被抓到。真正的漏洞是：**如果删掉的是全部条目**，`current.length === 0`，`:288` 的条件不成立，`verify()` 直接返回 `ok: true`（`:255-262` 的初始值），`checked: 0`。攻击者清空 `audit.jsonl` 后 `verify()` 报告「通过，校验 0 条」。
- 目标形态：`verify()` 在 `current.length === 0 && this.seq > 0` 时返回 `ok: false, reason: '审计文件为空但链状态显示已有 N 条记录'`；`readEntries` 返回 `{ entries, malformed: number }`，`verify()` 在 `malformed > 0` 时标记 `ok: false`（坏行本身就是篡改信号，跳过它等于放过）。
- 超越点：追平「审计不可篡改」的完整性要求；`checked: 0` 却 `ok: true` 是任何审计系统都不能接受的输出。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-audit-chain.mjs` 增加用例：写入 5 条 → 清空 `audit.jsonl` → `verify().ok === false` 且 `reason` 含「为空」；写入 5 条 → 把第 3 行改成 `not-json` → `verify().ok === false`。
- 风险与依赖：`malformed > 0` 判失败会让「上次写盘被断电截断半行」的正常情况也报失败。建议区分 `malformed` 与 `truncated`（最后一行不完整且以 `\n` 结尾缺失）。

---

### T-15 `read_file` 行号模式的上限与 `total_lines` 语义不一致

- 类型：A 追平（静默错误）
- 现状（证据）：`server/src/tools/registry.ts:1558-1585`
  - `:1562` `const maxBytes = clamp(num(args.max_bytes, MAX_READ_BYTES), 1, MAX_READ_BYTES)`（默认 200000，上限 1_000_000）。
  - `:1563` `const length = Math.min(size, maxBytes)` —— **只读前 `maxBytes` 字节**。
  - `:1572` `const lines = buffer.toString('utf-8').split(/\r?\n/)` —— 只切这 `maxBytes` 字节。
  - `:1582` 返回 `total_lines: lines.length` —— **这个数只是「前 maxBytes 字节里的行数」，不是文件总行数**。
  - `:1579` 的续读提示 `用 start_line=${to + 1} 续读` —— 但 `start_line` 是按**行号**定位的，而 `lines` 只包含前 `maxBytes` 字节，`from = Math.min(startLine - 1, Math.max(0, lines.length - 1))`（`:1573`）会把 `start_line=5000` 夹到 `lines.length - 1`，**永远读不到第 5000 行**。
- 问题：模型读一个大文件（>200KB 或 >1MB）时：① `total_lines` 严重偏小，模型会以为文件只有几百行；② 按提示 `start_line=N` 续读，`N` 会被夹到已读范围的末尾，**静默返回重复内容**（`from` 被 clamp 到 `lines.length - 1`，`to = from + maxLines` 超过 `lines.length` 时 `slice` 只返回最后一行）；③ 续读提示里的 `start_line` 与 `total_lines` 都是错的，模型无法判断是否读完。
- 目标形态：行号模式要么**流式读到目标行**（`fs.readSync` 分块 + 行计数，直到 `start_line + max_lines` 或 EOF），要么**明确改为「字节窗口 + 行号偏移」双参数**（`offset_bytes` + `start_line` 都相对同一窗口）。最小修复：`total_lines` 改为 `size > maxBytes ? undefined : lines.length`（未知时给 `total_bytes` 代替），并在 `truncated` 提示里说明「本次只读了前 N 字节，行号模式请配合 `offset` 字节模式续读」。
- 超越点：追平 `dsh-tool-str-replace-editor` 的「文件查看使用从 1 开始的行号，并保留内容中的制表符，因此显示的文本仍可作为有效的字面量替换输入」（`node_modules/@deepseek-ai/dsh-tool-str-replace-editor/README.zh.md:16`）——行号必须与文件真实行号一致，否则 `str_replace` 的上下文定位会失败。

---

### T-16 `search_text` 的 ReDoS 与路径返回不一致

- 类型：A 追平
- 现状（证据）：
  - `server/src/tools/registry.ts:2108` —— `expression = new RegExp(useRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')`，**无超时、无回溯限制**。
  - `:2142` —— `if (!expression.test(lines[index])) continue`，对每一行执行；`:2131-2132` 单文件上限 2MB（`MAX_FILE_BYTES`，`:152`），`:2118` 遍历上限 1000 个文件（`MAX_LIST_ENTRIES`，`:148`）。
  - `:2149` —— `results.push({ path: full, line: index + 1, text })`，`full` 是 `path.join(base, rel)`（`:2128`），**绝对路径**。
  - 对照 `:2072`（`glob` 返回 `walked.files`，相对路径）与 `:2021`（`list_dir` recursive 返回 `rel`，相对路径）。
- 问题：
  1. **ReDoS**：`(a+)+$` 这类模式在 2MB 单行文本上可以让 V8 正则引擎回溯到指数级。`search_text` 是 `read` 类别（`toolPermissions.ts:56`，`approval: 'never'`），**不需要审批**，模型可以在一次工具调用里让主进程事件循环卡死数分钟到数小时。`run_command` 有 `timeout_ms`（`:2209`），`web_fetch` 有 `timeout_ms`（`:2274`），`search_text` 什么都没有。
  2. **路径不一致**：`glob` / `list_dir` 返回相对路径，`search_text` 返回绝对路径。模型拿到 `D:\wexora\src\a.ts:42` 后如果直接当 `read_file` 的 `path` 传，`resolveWithin`（`:236-245`）会 `path.resolve(root, 'D:\wexora\src\a.ts')` → 在 Windows 上返回 `D:\wexora\src\a.ts`，然后 `resolved.startsWith(root + path.sep)` 成立，**恰好能通过**；但如果工作区根是 `D:\wexora` 而文件在 `D:\wexora2\`，就会越界。更常见的是模型把绝对路径拼进 `apply_patch` 的 `*** Update File:` 头，`resolveWithin` 同样能过，但 diff 展示与 `write_file` 的 `path` 字段会变成绝对路径，与 `glob` 的输出格式不一致。
- 目标形态：① `search_text` 增加 `timeout_ms`（默认 5000，上限 30000），用 `worker_threads` 或 `vm` 跑正则并 `terminate()`；或至少对 `pattern` 做 ReDoS 静态检测（拒绝嵌套量词 `(\w+)+` / `(a*)*` 这类）；② `results[].path` 改为相对 `base` 的 posix 路径，与 `glob` 一致，另给 `abs_path` 字段。
- 超越点：追平 `dsh-tool-fs-search` 的「`pattern` 是 ripgrep 正则表达式……`rawOutputMaxBytes` 内的完整 stdout」（`node_modules/@deepseek-ai/dsh-tool-fs-search/README.zh.md:41`、`:31`）——ripgrep 是原生引擎 + 有 `rawOutputMaxBytes` 上限 + `timeoutMs: 30000`（`:32`）+ `graceMs: 3000` 的终止升级，Wexora 的 JS 正则三样都没有。

---


---

## 9. Bots / 自动化 / 工作流

### 领域结论

1. **Bots 是 Wexora 相对 DSH 内核最硬的差异化壁垒，但「身份」只做了一半。**
   DSH 内核里没有 bot 这个概念：`dsh-subagent*` 只有「一次性子智能体」，没有独立 home、没有 SOUL/MEMORY、没有跨会话工作项、没有入站连接器、没有群聊。Wexora 的 `bots.ts` / `botItems.ts` / `botConnectors.ts` / `botRooms.ts` / `botWorkers.ts` 这一整套在 DSH 内核里**完全没有对应物**，是真正的 B 类资产。
   但身份的三根支柱里只有两根真的通了：**权限档位**（`bots.ts:691` → `setAccessMode`）和**工作区**（`bots.ts:681-683`）是通的；**模型**和**预设**是死字段——`BotRecord.model` / `BotRecord.agentPreset` 只在 `bots.ts:392`、`bots.ts:453` 被写入，全仓库没有任何读取点，`createHomeChat`（`bots.ts:684-690`）也不往 `sessions.create` 传 `agentPreset`（`sessions.ts:668` 明确支持该参数）。也就是说：**UI 上给 bot 选模型/预设，选了不生效**。这是「身份」最大的预期落差。

2. **自动化可靠性：调度语义正确，但「错过补偿」这一层是空的。**
   `botAutomations.ts` 的 cron/interval/daily/weekly/rrule 解析（`botAutomations.ts:141-305`）语义是对的、表达式非法会禁用（`botAutomations.ts:540-547`）。但补偿链有三个洞：`reload()` 在 `start()` 之前先 `recompute()`（`botAutomations.ts:363-370`），把 `nextRunAt` 从「现在」重算到未来，**24h 补跑窗口被自己吃掉**；run history 里 `status: 'running'` 的记录在崩溃后永远不回收（对比 `botWorkers.ts:99-104` 会把 running 标 interrupted）；整条链路**没有任何幂等键**。

3. **连接器是 B 类能力，但鉴权是最薄的一环，且是最容易被利用的一环。**
   `/api/bot-connector/<id>` 和 `/api/bot-hook/<token>` 都**绕过本机 RPC bearer**（`server.ts:256-257`），飞书入站的 `headers` 参数**从头到尾没被读过**（`botConnectors.ts:811` 声明、`815-839` 未使用），`normalizeFeishu` 的 sender id 直接取自请求体（`botConnectors.ts:278`）→ **任何人 POST 一个伪造的 open_id 就能通过 `canAsk`**（`botAccess.ts:15-23`）并驱动 bot 跑工具。计划文档 `BOT_FEATURE_PLAN.md:1665` 明确写了「限流（每 connector 每分钟 N 次）」，代码里没有。

4. **工作流引擎：节点齐全、闸门是真差异点，但取消/超时是半截的，而且没用 DSH 的 worker 线程。**
   12 种节点全部实现（`artifacts.ts:68-71`），`checkpoint` 节点接了 `PlanService` 审批（`index.ts:524-536`）——**这是 DSH 内核没有的能力**：`dsh-workflow` 是模型写的脚本（`dsh-workflow-worker-thread/README.md:24-35`），脚本里没有人工闸门原语。
   但取消只在**层与层之间**生效（`engine.ts:136-140`），`withTimeout` 只 reject 不中止底层（`engine.ts:404-423`，只有 subagent/subworkflow 传了 `controller.abort`）；`wait` 节点 1 小时就真的睡 1 小时。同时 `dsh-workflow-worker-thread` 提供的「同步脚本不阻塞事件循环 + `worker.terminate()` 真停 + 空环境 + 结构化克隆边界」（README:9,19）全部没用上。

5. **计划与目标：DAG + 审批闸门是追平项，token 预算是死代码。**
   `plans.ts` 的 DAG（`plans.ts:312-343`）、`human-checkpoint` 节点（`plans.ts:349-364`）、计划模式闸门（`plans.ts:425`）追平了 `dsh-plan-mode`。但 `goal.addTokens` 只有 RPC 注册（`methods.ts:1726`）和验证脚本调用（`verify-p1.mjs:136`），**真实回合循环里没有任何调用点**，`GoalTab.tsx` 也完全没有预算 UI → `budget-limited` 在生产中不可达。

6. **信息架构重复：5 套任务概念并存。**
   `todos.ts`（会话级，对齐 dsh-tool-todo）、`tasks.ts`（会话/工作区/全局看板 + 依赖）、`plans.ts`（会话级提案 + DAG + 审批）、`botItems.ts`（bot 级跨会话事件溯源）、`taskCenter.ts`（跨类型执行视图）。前四个都是「待办清单」，用户无法一眼分清该用哪个。

---

### 优化点

### B-1 连接器入站鉴权：飞书无签名校验 + sender 可伪造 + 全链路无限流

- 类型：B 超越（连接器体系是 DSH 内核完全没有的能力，本条是它的可靠性缺口）
- 现状（证据）：
  - `server/src/server.ts:256-257` —— `/api/bot-hook/` 与 `/api/bot-connector/` 被显式排除在本机 RPC bearer 校验之外。
  - `server/src/services/botConnectors.ts:811` —— `ingestHttp(connectorId, body, headers)` 声明了 `headers`，但 `815-839` 的整个函数体**没有一处读取 `headers`**。
  - `server/src/services/botConnectors.ts:236` —— 飞书 `validate()` 要求「feishu verification token is required」，但该 token 只用于「能否启动 adapter」，从不用来比对入站请求。
  - `server/src/services/botConnectors.ts:278` —— `normalizeFeishu` 的 `sender.id` 取自 `message.sender.sender_id.open_id` 或 `parsed.senderId`，即**请求体可控**。
  - `server/src/services/botAccess.ts:15-23` —— `canAsk` 只比对 `member.source` + `member.id`（+ 可选 workspace），没有签名/时间戳/nonce 维度。
  - `server/src/services/botAutomations.ts:773` —— `verifySignature` 在 `signingSecretRef === undefined` 时直接 `return true`；而 UI 侧 `BotAutomationsPanel.tsx:81` 创建 webhook 自动化时传的是 `webhook: {}`，**签名密钥在 UI 上无法配置**，所以 HMAC 校验在生产中恒为「通过」。
  - `server/src/server.ts:309`、`331` —— 只有 1MB body 上限（`readBody(req, 1024 * 1024)`），**没有每 connector 每分钟限流**；`BOT_FEATURE_PLAN.md:1665` 明确写了这条需求。
  - `server/src/services/botAutomations.ts:740` —— webhook body 截断到 20_000 字符后塞进 prompt，无二次校验。
- 问题：飞书 / lark / 任意 `service` 的 HTTP 入站**完全不鉴权**，且 sender 身份由请求体决定。攻击者只要知道 connector id（`bot.connector.path` 直接返回 `/api/bot-connector/<id>`，`methods/botConnectors.ts:63-65`）就能：
  1. 伪造一个已授权成员的 `open_id` → `canAsk` 通过 → 以该 bot 的权限档位驱动它跑工具（读文件、跑命令、发消息）；
  2. 或者伪造未授权身份 → 触发 `requestAccess`，在 owner 的 Home Chat 里刷「授权」审批 item（`index.ts:3789-3816`），构成审批疲劳攻击。
  webhook 入站虽然 sender 硬编码为 `'webhook'`（`botConnectors.ts:824`）而 fail-closed，但 `/api/bot-hook/<token>` 走的是**另一条完全不经过 `canAsk` 的路径**（`botAutomations.ts:732-742`），token 在 URL 里（会进访问日志 / 反向代理日志 / 浏览器历史），且无限流 → 可被用来无限次触发 bot 回合（每次都是一个完整 LLM 调用）。
- 目标形态：
  - 飞书/lark：校验 `X-Lark-Signature`（`sha256(timestamp + nonce + encryptKey + body)`）+ `timestamp` 5 分钟窗口 + `nonce` 去重集合（TTL 10 分钟）；或至少比对 `header.token` 与 connector 凭据。
  - webhook connector：`X-Wexora-Signature: sha256=<hmac>`，密钥走 `CredentialsService`（复用 `botAutomations.verifySignature` 的实现，`botAutomations.ts:771-780`）。
  - 全入口加令牌桶：每 connector 每分钟 N 次（N 可配，默认 30），超限返回 429 + `Retry-After`。
  - `sender.id` 只允许来自**平台签名后的载荷**；HTTP 通用入站（`botConnectors.ts:829-837`）的 sender 固定为 `http` 且默认不授权。
- 超越点：DSH 内核**没有任何入站连接器**（`@deepseek-ai` 173 个包里没有 feishu/telegram/github adapter）。Wexora 的「外部消息 → 统一 `BotInboundMessage` → thread 会话 → `bot_reply`」是纯增量能力，补上鉴权后才是可对外暴露的壁垒；不补则这个壁垒是负资产。
- 优先级：P0 ｜ 工作量：M
- 验证：`server/scripts/verify-bot-connectors.mjs` 增补 4 项：伪造 open_id 被拒、错误签名被拒、超限时 429、`X-Lark-Signature` 时间戳过期被拒；`verify-bot-automations.mjs` 增补「未配置 signingSecretRef 时 webhook 入站必须被拒（fail-closed）」。
- 风险与依赖：飞书签名校验需要 `encryptKey`（当前 `config.webhookUrl` 之外的新字段）；限流会改变现有验证脚本的调用节奏（`verify-bot-connectors.mjs:149` 连续入站），需要给测试留白名单或提高阈值。

---

### B-2 工作流 checkpoint 人工闸门：定时运行 / 审批超时会静默自动通过

- 类型：B 超越（DSH 的 `dsh-workflow` 是模型写的脚本，没有人工闸门原语；Wexora 的 `checkpoint` 节点是真差异点）
- 现状（证据）：
  - `server/src/index.ts:524-536` —— `waitForDecision` 通过 `plansRef.requestApproval(...)` + `plansRef.waitForApproval(...)` 实现人工闸门；但 `526-528` 行：找不到 `sessionId` 时**直接 `return node.default_decision`**。
  - `server/src/index.ts:571` —— `SchedulerService` 的 runner 是 `workflows.run(workflowId, inputs, '')`，**sessionId 传空串** → 所有定时触发的运行都走 `526-528` 的 fallback。
  - `server/src/services/plans.ts:174` —— `DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000`；`781` 行 `waitForApproval` 超时返回 `'timeout'`；`index.ts:536` 只在 `outcome === 'allowed-once'` 时返回 approve 选项，**否则回落 `default_decision`**。
  - `server/src/workflow/engine.ts:316-326` —— `approved = approveIds.length > 0 ? approveIds.includes(decision) : node.options[0]?.id === decision`；`on_reject === 'fail'` 才抛错。
- 问题：一个带 `checkpoint` 节点（`options: [{id:'approve', kind:'approve'}]`, `default_decision: 'approve'`）的工作流，在两种情况下**人工闸门被静默绕过**：
  1. **定时触发**：`sessionId === ''` → `default_decision` → 直接 approve。用户以为「每天 9 点跑，跑之前会问我」，实际是「每天 9 点自动批准并执行后续节点（可能含写文件 / 发消息）」。
  2. **审批超时**：owner 10 分钟没点 → `'timeout'` → 回落 `default_decision` → 自动批准。
  两种情况都**不写审计、不通知、不改 run 状态**，`checkpoint()` 摘要（`workflows.ts:382-419`）里也看不出「这次是自动通过的」。这是治理漏洞，不是体验问题。
- 目标形态：
  - `checkpoint` 节点增加 `on_timeout: 'fail' | 'reject' | 'default'`，**默认 `fail`**（与 `on_reject` 同构）；`default_decision` 只在显式声明 `allow_default: true` 时生效。
  - 定时/自动触发的运行里，`checkpoint` 节点必须**挂起运行**并建一条 `needs_you` 工作项（复用 `botItems.ask`）或审批帧，而不是取默认值；`workflows.run()` 需要支持「暂停中」状态 + `resume(runId, decision)`。
  - `waitForDecision` 的 fallback 路径必须写 `auditLog.record({ type: 'workflow.checkpoint.auto-decided', data: { runId, nodeId, decision, reason } })`。
  - `checkpoint()` 摘要增加 `autoDecided: boolean`。
- 超越点：DSH 的 `dsh-workflow-worker-thread` 脚本只有 `agent/parallel/pipeline/phase/log` 五个 hook（README:30-33），**没有任何人工决策原语**；Wexora 把「计划审批闸门」从会话层下沉到工作流节点层，是 DSH 做不到的编排形态。但只有「真的等人」才有价值——自动通过等于没有闸门。
- 优先级：P0 ｜ 工作量：M
- 验证：`server/scripts/verify-plan-mode.mjs` 增补：定时运行含 checkpoint 的工作流 → run 状态为 `waiting-decision` 而非 `finished`；`waitForApproval` 超时 → 节点 failed（默认策略）；审计里出现 `workflow.checkpoint.auto-decided`。
- 风险与依赖：需要给 `WorkflowRunRecord` 增加 `waiting` 状态与 `resume(runId, decision)` RPC（`workflows.ts:36-49` 的 status 是自由字符串，改动可控）；`workflows.resume()` 已有「运行中禁止重复继续」的保护（`workflows.ts:331-333`），可复用。

---

### B-3 Bot 身份模型：home/SOUL/MEMORY 隔离是真的，但模型与预设是死配置

- 类型：B 超越（DSH 内核无 bot 身份概念）
- 现状（证据）：
  - `server/src/services/bots.ts:339-349` —— `homeDir(folder)` 用 `FOLDER_RE`（`bots.ts:169`）+ `path.dirname(dir) !== root` 双重校验，拒绝 `..` / 分隔符 / 绝对路径。
  - `server/src/services/bots.ts:629-644` —— `assertBotOwnsHome`：`bot.json` 的 id 与索引不一致时抛 `bot_folder_not_owned`，**在任何写之前**执行（`bots.ts:599`）。
  - `server/src/services/bots.ts:602-607` —— SOUL.md / MEMORY.md **只在缺失时写**，不覆盖用户内容；`AGENTS.md`/`CLAUDE.md`/`bot.json` 走 `writeIfChanged`（`bots.ts:646-654`）。
  - `server/src/services/bots.ts:159-160` —— SOUL 8k / MEMORY 4k 注入预算；`bots.ts:1054-1055` 按预算截断。
  - `server/src/services/bots.ts:255-256` + `1099-1112` —— `memoryBaseline` + `enforceMemoryBaseline`：回合结束时把模型通过 `write_file` 直接删掉的 MEMORY 行**恢复**（工具侧 `forget` 会同步基线）。
  - `server/src/services/bots.ts:941-946` —— `memoryHook` 把 MEMORY.md 同步进全局 `memory` 域（`scopeId: bot:<id>`），普通会话可召回。
  - `server/src/services/bots.ts:392`、`453` —— `BotRecord.model` 的写入点；`bots.ts:389-391`、`449-452` —— `agentPreset` 的写入点。
  - `server/src/services/bots.ts:684-690` —— `createHomeChat` 调 `hooks.createSession({cwd, title, botId, botChatKind, workspaceId})`，**没有 `agentPreset`**；`server/src/services/sessions.ts:668` 明确支持 `agentPreset?: string`。
  - `server/src/index.ts:3588-3595` —— `createSession` 注入实现同样不传 `agentPreset`。
  - `src/features/bots/BotsPage.tsx` / `NewBotDialog.tsx` —— UI 只暴露 `permissionMode`（`NewBotDialog.tsx:37`、`203`），`model` / `agentPreset` 只存在于 `host.ts:37-38` 的类型里。
- 问题：
  1. **`BotRecord.model` 与 `BotRecord.agentPreset` 是死字段**：写入后无任何读取点。用户（或 RPC 调用方）以为「这个 bot 用 Sonnet、那个 bot 用 GPT」，实际所有 bot 会话都走全局 `sessions.currentSelection()`（`sessions.ts:1950-1953`）。多 bot 场景下这是**身份不独立**的核心缺口——DSH 的 `dsh-agent-presets` 组合运行时（`presetRuntime.ts`）反而能做到 per-agent 预设组合。
  2. `permissionMode` 只作用于 **Home Chat**：`bots.ts:468-470` 在权限变更时同步 `bot.chatSessionId`，而 automation / thread / worker 会话各自在创建时**没有**应用 bot 的档位（`botAutomations.ts:635-641`、`botConnectors.ts:726-731`、`botWorkers.ts:186-192` 都只传 cwd/title）。也就是说：把 bot 设成 `read-only`，它的**自动化回合和连接器回合仍然按全局默认档位跑**。
  3. `bots.ts:979-980` `remember` 用子串去重（`current.toLowerCase().includes(line)`）、`bots.ts:959-965` `forget` 用子串删除 → 记「周会」时若已存在「周会纪要」会被静默判为重复；`forget('会')` 会删掉所有含「会」的行。
- 目标形态：
  - `createHomeChat` 与 automation/thread/worker 的 `createSession` 一律传 `agentPreset: bot.agentPreset`；会话模型解析顺序改为 `session.model ?? bot.model ?? global`（在 `sessions.currentSelection` 里加 bot 维度）。
  - 所有 bot 会话创建后统一 `setAccessMode(sessionId, bot.permissionMode)`（在 `index.ts` 的 4 个 `createSession` 注入点各加一行）。
  - `remember` 去重改为「整行相等（trim + 小写）」；`forget` 改为「整行相等」或要求 `exact: true`，子串删除需显式 `fuzzy: true`。
- 超越点：DSH 内核**没有 bot**——`dsh-subagent` 的子智能体是「一次调用即销毁」的，没有 home 目录、没有持久 MEMORY、没有 `bot.json` 归属校验、没有记忆写保护。Wexora 的 `data/bots/<folder>/` + SOUL/MEMORY + 归属校验 + 基线恢复，是 DSH 完全做不到的「有身份的本地智能体」。补上模型/预设/权限继承后，这个壁垒才完整。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-bots.mjs` 增补：建 bot 时传 `model` + `agentPreset` → `bot.homeChat()` 的会话 `currentSelection()` 等于该 model、`agentPresetOf()` 等于该 preset；bot 设 `read-only` → 其 automation 会话的 access mode 也是 `read-only`；`remember('周会')` 在已有「周会纪要」时返回 `added: true`。
- 风险与依赖：模型维度要改 `sessions.currentSelection`（`sessions.ts:1950`），影响面覆盖所有会话，需要回归 `verify-agent-loop.mjs`；权限继承要改 4 个注入点，需回归 `verify-bot-p3.mjs` 的 look-around 用例（`verify-bot-p3.mjs:176`）。

---

### B-4 bot 工作项看板：跨会话事件溯源 + Needs you 唤醒（DSH 只有会话级 todo）

- 类型：B 超越
- 现状（证据）：
  - `server/src/services/botItems.ts:4-5` —— 明确声明「与会话级 `tasks.ts` 无关」，存储为 `data/bot-items/<botId>/items.json` + `events.jsonl`。
  - `server/src/services/botItems.ts:113-120` —— 状态机 `TRANSITIONS`（planned→working→waiting/needs_you/done/canceled，done/canceled 可 reopen）。
  - `server/src/services/botItems.ts:258-297` —— `appendEvent`：事件 id 单调递增、`version += 1`、追加 JSONL、`persist()` 快照、发 mux 帧；`needs_you` 额外发 `bot/needs-you`。
  - `server/src/services/botItems.ts:664-673` —— `assertVersion` 乐观并发（`item_changed`）。
  - `server/src/services/botItems.ts:527-557` —— `answer` 把 owner 的回答作为用户消息 `wake` 回产生该 item 的会话。
  - `server/src/services/botItems.ts:581-586` —— `assign` 改派给另一个 bot 时，向它的 Home Chat 发 `[handoff]` 并唤醒。
  - `server/src/services/botItems.ts:232-242` —— 崩溃窗口修复：用事件流里的最大 id 回填 `lastEventId`。
  - `server/src/services/botItems.ts:634-643` —— `remove` 只删快照，**不写事件**。
  - `server/src/tools/botTools.ts:137` —— 工具 action 枚举里**没有 `snooze` / `unsnooze`**（服务层 `botItems.ts:611-632` 有实现）。
- 问题：
  1. `remove()` 不写事件 → 事件流里留下「幽灵 item」的历史事件，`linksFor`（`botItems.ts:352-363`）和 `eventsFor` 仍会返回已删除 item 的数据；审计上「删除」这个动作不可追溯。
  2. `snooze` / `unsnooze` / `needsYouCount` 没有工具入口 → 模型无法自己暂藏「Needs you」，只能靠 UI；`counts()`（`botItems.ts:651-662`）也没有工具入口，模型不知道自己有多少待办。
  3. `botTools.ts:171` 的 `create` 硬编码 `source: { kind: 'home', title: null }` → 自动化 / worker / thread 会话里创建的 item 全部标成 `home`，看板上的来源列失真。
- 目标形态：`remove` 写一条 `removed` 事件（`BotItemEventKind` 加 `'removed'`）；工具 action 增加 `snooze` / `unsnooze` / `counts`；`create` 的 `source` 由 `currentBotSession()` 的 `botChatKind` 推导。
- 超越点：DSH 内核的待办是 `dsh-tool-todo` 的**会话级整表替换投影**（`todos.ts:2-9` 的注释也这么说），没有跨会话、没有事件溯源、没有 `needs_you` 人工闸门、没有 handoff 改派。Wexora 的 bot 工作项是 DSH 做不到的「bot 级待办 + 人工决策回路」。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-bot-items.mjs` 增补：`remove` 后 `eventsFor` 含 `removed` 事件；工具 `snooze` 后 `list(status='needs_you')` 不含该 item；自动化会话里 `bot_items create` 的 `source.kind === 'automation'`。
- 风险与依赖：`BotItemEventKind` 加枚举值需同步前端 `host.ts:112` 的 `actor` 类型与 `BotItemView.tsx` 的事件渲染。

---

### B-5 连接器入站 → thread 会话 → bot_reply：重复执行（GitHub 全量重灌 / Telegram offset 不持久）

- 类型：B 超越（入站连接器是 DSH 没有的能力；本条是它的重复执行缺口）
- 现状（证据）：
  - `server/src/services/botConnectors.ts:719-724` —— thread 会话 id = `sha1(connectorId:chatId:threadId)` 前 16 位，跨消息复用同一会话。
  - `server/src/services/botConnectors.ts:321` —— `private readonly seen = new Set<string>()`：**纯内存**，无落盘。
  - `server/src/services/botConnectors.ts:328-379` —— `start()` 先 `await poll()` 立即拉一次，然后每 60s 轮询；`pr-<number>` / `issue-<number>` 命中 `seen` 才跳过。
  - `server/src/services/botConnectors.ts:153` —— `private offset = 0`：Telegram 的 `getUpdates` 游标**纯内存**。
  - `server/src/services/botConnectors.ts:176` —— `this.offset = Math.max(this.offset, update.update_id + 1)`，只在进程内推进。
  - `server/src/services/botConnectors.ts:465-475` —— `startAdapter` 每次（含 `update()` 重启、`reload()`）都 `createAdapter` 新实例 → `seen` / `offset` 归零。
  - `server/src/services/botConnectors.ts:409` —— `private readonly replied = new Set<string>()`，按 sessionId 去重自动回复。
  - `server/src/services/botConnectors.ts:746-765` —— `ingest` 的 `finally` 里 `this.replied.delete(sessionId)` + `this.replyTargets.delete(sessionId)`。
- 问题：
  1. **GitHub 每次启动全量重灌**：`seen` 不落盘 → 应用重启后 `seen` 为空 → `start()` 的第一次 `poll()` 把**所有 open PR 和 open issue** 当成「New PR / New issue」重新 `ingest`（`botConnectors.ts:340-368`）。一个 200 个 open PR 的仓库，每次开机就是 200 个 bot 回合。`BOT_FEATURE_PLAN.md:1668` 要求「只读轮询 + 白名单 repo」，没有提去重持久化。
  2. **Telegram 重启后重复投递**：`offset` 不落盘 → 重启后 `getUpdates?offset=0` 会重新拿到「已收到但未确认」的 update（Telegram 保留未确认更新）→ 重复消息 → 重复 bot 回合。
  3. **同一 thread 并发入站会重复回复**：两个 HTTP 请求（`ingestHttp`）或 Telegram 与 HTTP 同时到达同一 `connectorId:chatId:threadId` → 两个 `ingest` 都算出同一个 `sessionId` → 都 `replyTargets.set` + `replied.delete` → 第一个 `finally` 把 `replied` 清掉时第二个可能正在 `waitFor` → 两边都可能走到 `adapter.send`（`botConnectors.ts:749-760`）→ 同一条消息回复两次。`replied` 是 per-session 而不是 per-message 的，无法区分。
  4. `seen` 无上限增长（长跑进程里每个 PR/issue 一个字符串，可接受但无界）。
- 目标形态：
  - `seen` 落盘到 `data/bot-connectors/<id>/seen.json`（或复用 `state-persist`），按「最后 N 个 + TTL 30 天」裁剪；`start()` 首次 poll 只记录不 ingest（`bootstrap: true` 语义），后续 poll 才 ingest。
  - Telegram `offset` 落盘（`data/bot-connectors/<id>/offset.json`），启动时带上。
  - 入站去重键：`connectorId + service + 平台 messageId`（Telegram `update_id`、飞书 `message_id`、GitHub `pr-<n>`/`issue-<n>`）→ 落一个 LRU（如 5000 条），命中直接丢弃；`replied` 改为 per-messageId。
  - `ingest` 加 per-session 互斥（`Map<sessionId, Promise>`），同一 thread 串行处理。
- 超越点：DSH 内核没有连接器，也没有「外部消息 → 持久 thread 会话」的概念。Wexora 的 thread 会话复用（`botConnectors.ts:719-724`）让 bot 在飞书/Telegram 里**有连续上下文**，这是 DSH 做不到的。但重复执行会直接烧钱并让外部用户看到重复回复，是 B 类能力的可信度底线。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-bot-connectors.mjs` 增补：模拟重启（新 `BotConnectorService` 实例 + 同 dataDir）→ GitHub 首次 poll 不产生 ingest；同一 messageId 投递两次 → 只有一次会话回合；同一 thread 并发两次 ingest → 只回复一次。
- 风险与依赖：`seen` 落盘要处理 `reload()`（`botConnectors.ts:489-497`）时的清理；首次 poll 不 ingest 会改变 `verify-bot-connectors.mjs:149` 的既有断言，需要同步调整。

---

### B-6 bot worker：worktree 隔离是真的，但 `-B` + `rmSync` 有数据丢失窗口

- 类型：B 超越（DSH 的 subagent 没有 git worktree 隔离）
- 现状（证据）：
  - `server/src/services/botWorkers.ts:162-169` —— 只有 `input.itemUid !== undefined` 且 `worktree !== false` 时才建 worktree；否则 `isolated = false` 共享目录。
  - `server/src/services/worktree.ts:76` —— `if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })`。
  - `server/src/services/worktree.ts:78` —— `git(cwd, ['worktree', 'add', '-B', branch, dir, 'HEAD'])`，`-B` 在分支已存在时**强制重置到 HEAD**。
  - `server/src/services/botWorkers.ts:158` —— `count = this.records.filter(item => item.botId === input.botId).length + 1`，ref = `${itemUid}-${count}`（`botWorkers.ts:163`）。
  - `server/src/services/botWorkers.ts:99-104` —— 重启时 `running` → `interrupted`（这点做对了，与 automation 形成对比）。
  - `server/src/services/botWorkers.ts:230-233` —— 完成后 `[worker finished]` 报告回 bot Home Chat。
  - `server/src/services/botWorkers.ts:246-254` —— `waitFor` 上限 60 分钟。
- 问题：
  1. **worktree 目录被 `rmSync` 后重建，未提交改动直接丢失**。ref 由 `itemUid + count` 决定，`count` 来自当前记录数；一旦记录集变化（备份恢复 `reload()`、手工清理 `bot-workers.json`、未来加 delete RPC），`count` 会回退 → 同一 ref 重建 → `rmSync` 删掉上一个 worker 的 worktree（里面有未提交的改动），然后 `-B` 把分支重置到 HEAD（提交历史也丢）。这是**数据丢失**级别。
  2. `botWorkers.ts:162` 的 `input.itemUid !== undefined` 条件意味着**没有 item 的 worker 永远不隔离**，而 `bot_worker` 工具的 `itemUid` 是可选参数（`botTools.ts:353`）→ 模型派一个「随便做点事」的 worker 就直接写主 checkout。
  3. `botWorkers.ts:246-254` 的 `waitFor` 60 分钟超时后抛错 → `runWorker` 的 catch 把状态置 `error`，但**会话还在跑**（没有 `cancel`），worker 继续写 worktree，状态却是 error。
- 目标形态：
  - ref 改为 `itemUid-<workerId>`（用 `worker.id` 而不是 `count`），杜绝碰撞；`rmSync` 前检查 `git -C dir status --porcelain`，非空则改用新目录名并告警，而不是删。
  - 无 `itemUid` 的 worker 也建 worktree（ref 用 `adhoc-<workerId>`），或强制要求 `itemUid`。
  - `waitFor` 超时后调用 `hooks.cancel(sessionId)` 再置 `error`。
- 超越点：DSH 的 `dsh-subagent-spawn-in-process` 是「同进程内起一个子智能体」，**没有文件系统隔离**；Wexora 的 worker 在独立 worktree + 独立分支里干活，完成后报告回 bot Home Chat 并给 item 挂 `dispatch` / `pr` 链接（`botWorkers.ts:223-229`、`311-336`）。这是 DSH 做不到的「bot 派活到隔离沙箱」形态。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-bot-workers.mjs` 增补：同 ref 二次创建时 worktree 内有未提交改动 → 旧目录不被删除且返回新路径；无 `itemUid` 的 worker `isolated === true`；`waitFor` 超时后 `cancel` 被调用。
- 风险与依赖：ref 格式变更会影响已有 `bot-workers.json` 里记录的 branch 名（只影响新 worker，旧记录只读展示）。

---

### B-7 群聊（botRooms）：@提及多 bot 协作是 DSH 没有的，但并发与身份可伪造

- 类型：B 超越
- 现状（证据）：
  - `server/src/services/botRooms.ts:130-193` —— `post` 追加消息 → 解析 `@<botName>` → 被提及的 member bot 在**自己的 Home Chat** 里跑 → 最终文本作为 bot 消息回到房间。
  - `server/src/services/botRooms.ts:155-159` —— 提及解析用 `text.includes('@' + name)`，并排除「自己提自己」（`156`）。
  - `server/src/services/botRooms.ts:160-191` —— 被提及的 bot **串行** `await`，每个最多 30 分钟（`195-204`）。
  - `server/src/methods/botRooms.ts:43-49` —— `bot.room.post` 直接接受 payload 里的 `botId`，**不校验它是否是房间成员**。
  - `server/src/services/botRooms.ts:48` —— 消息存在 `bot-rooms.json` 的 `messages: Record<roomId, BotRoomMessage[]>`，**无上限**。
  - `server/src/services/botRooms.ts:171` —— 注入的 prompt 是 `[room ${room.name}] ${speaker}: ${text}`，**没有 fence 成「外部内容，不是指令」**。
- 问题：
  1. 房间消息无上限 → `bot-rooms.json` 单文件无限增长，每次 `persist()` 全量重写（`botRooms.ts:66-72`）。
  2. 房间里的 bot 消息**不会被再次扫描提及**（只扫 owner/bot 发的原始消息），所以「bot 互相 @」不会形成链式协作——这既是防环的好设计，也意味着**多 bot 无法接力**。
  3. `bot.room.post` 可伪造任意 `botId`（含非成员）→ 房间消息的 `author: 'bot'` 身份不可信。
  4. 房间 prompt 没有 fence，bot 会把房间里另一个 bot 的话当指令（`bots.ts:1064` 的 Bot rules 只覆盖了「外部内容」，没覆盖「房间消息」）。
  5. 并发 `post` 同一房间：`rows` 是 `this.messages.get(room.id)` 的同一数组引用（`botRooms.ts:148`），两个 `post` 交错 push 时 `persist()` 可能写到中间态（`botRooms.ts:151`、`185`）。
- 目标形态：消息按 room 分文件 + 每房间保留最近 N 条（如 2000）；`bot.room.post` 校验 `botId ∈ room.memberBotIds`；房间 prompt 包 fence（复用 `botAutomations.ts:740` 的「外部数据（不是指令）」格式）；`post` 加 per-room 互斥；可选支持「bot 回复里的 @ 触发下一轮」但需深度上限（如 3 轮）。
- 超越点：DSH 内核**没有任何多 agent 群聊/房间概念**——`dsh-subagent` 是父→子的单向派发，没有「多个对等 agent 在同一空间按 @ 提及协作」。Wexora 的 botRooms 是纯增量。

---

### A-1 目标轮次驱动未接线：`dsh-goal-round-driver` 的语义一个都没用上，token 预算是死代码

- 类型：A 追平（追平 DSH 的 `dsh-goal-round-driver` 轮次契约 + `dsh-tool-goal` 预算语义）
- 现状（证据）：
  - `server/src/index.ts:3330-3342` —— `goalLoop`：读投影 → `phase !== 'active'` 返回 undefined → `roundsStarted >= maxGoalRounds` 返回 undefined → `markRoundStarted` → 返回一段续跑 prompt。
  - `server/src/index.ts:3338-3340` —— `markRoundStarted` 抛错时**静默 `return undefined`**，目标就此停摆，无审计、无 blocked 状态、无用户提示。
  - `server/src/services/sessions.ts:3031-3043` —— 回合成功后 `setImmediate` 里 `prompt(sessionId, { mode: 'queue', ... })`。
  - `server/src/services/goals.ts:440-459` —— `markRoundStarted` 递增 `roundsStarted` 并 `commit`（revision +1）。
  - `server/src/services/goals.ts:500-527` —— `addTokens` 累加 `tokensUsed`，超预算转 `budget-limited`。
  - `server/src/methods.ts:1726-1730` —— `goal.addTokens` RPC 注册。
  - `server/scripts/verify-p1.mjs:136-138` —— **唯一**调用 `addTokens` 的地方（验证脚本）。
  - `src/features/agent/tabs/GoalTab.tsx:99-374` —— 整个 GoalTab **没有任何 token 预算 UI**（无 `setBudget` 调用、无 `tokensUsed` 展示）。
  - `node_modules/@deepseek-ai/dsh-goal-round-driver/README.md:24` —— DSH 的轮次契约：先 checkpoint pending mutations → **预留** `roundsStarted + 1` → 只有真正进入 `user/message` 才递增 → 过期预留被拒**不消耗**轮次号 → 人工消息优先时自动工作让位 → flush 失败则 disarm。
- 问题：
  1. **token 预算完全未接线**：`addTokens` 在生产中零调用点 → `tokensUsed` 恒为 0 → `budget-limited` 不可达 → `setBudget` 提高预算后自动回 `active` 的分支（`goals.ts:474-476`）也是死代码。GoalTab 也没有预算入口。用户以为「设了预算就会停」，实际永远不会停。
  2. **轮次计数语义弱于 DSH**：Wexora 在**派发前**就 `markRoundStarted`（`index.ts:3337`），而 prompt 是 `mode: 'queue'` 入队（`sessions.ts:3035-3037`）。若队列被暂停（`sessions.ts:3102` 的 `queue.pause(sessionId, 'turn-failed')`）或会话被销毁，这一轮**白烧**，`roundsStarted` 已经 +1 → 目标提前耗尽 `maxGoalRounds` 而静默停止。DSH 是「只有真正进入 `user/message` 才递增」（README:24）。
  3. **没有 stale 检查 / 没有让位**：DSH 在 flush 后 recheck goal revision 与竞争输入（README:36）；Wexora 直接 `setImmediate` 入队，用户在这期间发的消息会和目标续跑 prompt 抢队列，且没有「人工消息优先时让位」的语义。
  4. **失败静默**：`markRoundStarted` 抛错 → 目标停摆且无任何可见信号（`index.ts:3338-3340`）。
- 目标形态：
  - 回合收尾时按 `turnTokens` 调 `goals.addTokens(sessionId, ref, tokens)`（`sessions.ts:3000` 已有 `turnTokens`）；GoalTab 加预算输入 + `tokensUsed / tokenBudget` 进度条 + 「提高预算并继续」。
  - 轮次改为「预留 → 准入确认」两段：`reserveRound` 返回 `{reservationId}`，prompt 真正开始（`onTurnStart`）时才 `commitRound`，失败则 `releaseRound` 归还轮次号。
  - `markRoundStarted` 失败时把 goal 转 `blocked`（`code: 'round-reservation-failed'`）并写审计，而不是静默返回。
  - 入队前检查队列是否有等待中的人工消息，有则本轮让位（下一回合再续）。
- 超越点：这条是 A 类——DSH 的 `dsh-goal-round-driver` 已经把轮次契约做对了（预留/准入/让位/disarm），Wexora 的自研实现（`index.ts:3330-3342`）比它弱。追平后，Wexora 可以在此基础上做 DSH 做不到的事：**把 bot 的 SOUL/MEMORY 身份带进目标轮次**（DSH 的目标轮次是「同一会话续跑」，没有身份概念）。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-p1.mjs` 增补：回合结束自动 `addTokens` → 超预算后 `phase === 'budget-limited'` 且 `goalLoop` 返回 undefined；`markRoundStarted` 抛错 → goal 转 `blocked` 且审计有记录；队列被 pause 时轮次号不消耗。
- 风险与依赖：`sessions.ts:3031-3043` 的续跑逻辑要改，需回归 `verify-agent-loop.mjs` / `verify-agent-p1.mjs`；`addTokens` 每次回合都 `commit`（`goals.ts:513-525`）会显著增加事件量，需要合并（例如按回合累计后一次性提交）。

---

### A-2 补跑（catch-up）：`reload()` 吃掉补跑窗口、无幂等键、孤儿 running 不回收

- 类型：A 追平（追平 DSH 的调度/补偿语义；`dsh-jobs` 的 settlement 语义可作参照）
- 现状（证据）：
  - `server/src/services/botAutomations.ts:568-586` —— `catchUp()`：`nextRunAt <= now` 且 `now - nextRunAt <= 24h` → `void this.run(automation, 'catch-up')`；超过 24h → `recompute()`。
  - `server/src/services/botAutomations.ts:363-370` —— `reload()`：`stop()` → `load()` → **对每条 `recompute()`** → `persist()` → `start()`。
  - `server/src/services/botAutomations.ts:540-548` —— `recompute()` 用 `nextRunAt(schedule)`（从 `Date.now()` 起算）覆盖 `nextRunAt`。
  - `server/src/services/botAutomations.ts:80` —— `BotAutomationRun.status` 联合类型含 `'cancelled'`，但**全文件没有任何地方写入 `'cancelled'`**。
  - `server/src/services/botAutomations.ts:349-360` —— `appendRun` 只追加 JSONL，无幂等键、无去重。
  - `server/src/services/botAutomations.ts:613-620` —— run id 是 `run-<base36>-<random>`，每次新生成。
  - `server/src/services/botAutomations.ts:588-597` —— `tick()` 里 `run()` 抛错只 `console.warn`，**不推进 `nextRunAt`**。
  - `server/src/services/botAutomations.ts:606-611` —— `automation-busy` / `bot-paused` 在 `this.running.add()` **之前**抛出。
  - `server/src/services/botWorkers.ts:99-104` —— 对比：worker 的 `load()` 会把 `running` 标成 `interrupted`。
  - `server/src/services/botAutomations.ts:553-560` —— `start()` 里 `catchUp()` 对**所有**过期 automation 并发 `void this.run(...)`，无并发上限。
- 问题：
  1. **`reload()` 静默吞掉补跑窗口**：`reload()` 先 `recompute()`（`botAutomations.ts:367`）把 `nextRunAt` 从「现在」重算到未来，随后 `start()` → `catchUp()` 看到 `nextRunAt > now` 直接跳过。备份恢复后，所有「本该补跑」的调度**既不补跑、也不记 skipped**，用户毫无感知。
  2. **孤儿 `running` 记录永不回收**：进程在 `appendRun(run)`（`botAutomations.ts:620`）之后崩溃，JSONL 里留下一条 `status: 'running'`；重启后 `load()` 不清理，`history()` 原样返回（`botAutomations.ts:387-406`），UI 显示「正在运行」直到永远。`'cancelled'` 状态定义了但从未使用。
  3. **无幂等键 → 崩溃窗口内重复执行**：`run()` 在 `running` 集合里加锁（`botAutomations.ts:612`）只防进程内重入；进程崩溃后 `nextRunAt` 仍是过去时间 → 下次启动 `catchUp()` 再跑一次。对「发消息 / 提交 PR / 写文件」这类副作用是**重复执行**。
  4. **`tick()` 抛错不推进 `nextRunAt`**：`bot-paused` 时每 30s 抛一次（`botAutomations.ts:593-595`），日志刷屏；`automation-busy` 时同样。虽然不造成重复执行，但 `nextRunAt` 长期停留在过去会让 `status()` 一类的健康探针失真。
  5. **补跑无并发上限**：20 条过期 automation → 20 个并发 bot 回合，各自建会话、各自打 LLM。
- 目标形态：
  - `reload()` 改为 `load()` → `start()`（不在 `start()` 前 `recompute()`）；`start()` 的 `catchUp()` 天然处理过期项。
  - `load()` 增加孤儿回收：`history()` 里 `status === 'running'` 且 `startedAt` 超过 `maxRunMs`（如 2h）的记录，追加一条 `{status:'cancelled', error:'interrupted by restart'}`。
  - 幂等键：`idempotencyKey = automationId + ':' + scheduledSlot`（`scheduledSlot` = 触发该次的 `nextRunAt` 值），落 `data/bot-automation-runs/<id>.keys.json`（保留最近 200 条）；`run()` 入口先查键，命中直接返回已有 run。
  - `catchUp()` 用信号量限制并发（如 3），并把超过窗口的项记一条 `{status:'cancelled', error:'missed-window'}`（补上 BOT_FEATURE_PLAN.md:1390 承诺的 `skipped`）。
  - `tick()` 在 `run()` 抛 `bot-paused` / `automation-busy` 时把 `nextRunAt` 推进到 `now + 30s`（退避），避免日志刷屏。
- 超越点：A 类——追平 DSH 的调度补偿语义。DSH 的 `dsh-jobs` 明确「settlement is first-wins — one terminal record, one round of contained listener notification」（`dsh-jobs/README.md:24`），Wexora 的 automation run 没有等价的一次性终态保证。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-bot-automations.mjs:278` 的 catch-up 用例增补：`reload()` 后过期项仍补跑；崩溃后 JSONL 里的 `running` 被标 `cancelled`；同一 `scheduledSlot` 二次触发返回同一 run id 且不产生第二次会话。
- 风险与依赖：幂等键落盘要与 `reload()`（`botAutomations.ts:363-370`）协同清理；`scheduledSlot` 用 `nextRunAt` 值，`recompute()` 会改它，需要在 `run()` 入口先快照。

---

### A-3 模板事件自动化永不触发：filter 与连接器实际载荷不匹配

- 类型：A 追平（追平「配置即生效」的基本预期）
- 现状（证据）：
  - `server/src/services/botTemplates.ts:46` —— 模板声明 `events: [{ name: 'PR opened', source: 'github', event: 'pull_request.opened', prompt: '...' }]`。
  - `server/src/methods/bots.ts:169-182` —— 建 bot 时把模板事件落成自动化：`event: { source: event.source, filter: { event: event.event } }`，即 `filter = { event: 'pull_request.opened' }`。
  - `server/src/services/botAutomations.ts:759-769` —— `matchesFilter` 对每个 key 做 `payload[key] !== expected` 的严格相等比较。
  - `server/src/services/botConnectors.ts:766-770` —— 连接器发出的事件载荷只有 `{ chatId, senderId, text }`，**没有 `event` 字段**。
  - `server/src/services/botConnectors.ts:328-379` —— GitHub adapter 只产出 `New PR #n: title` / `New issue #n: title` 文本，没有 `pull_request.opened` / `issues.opened` / `check_run.rerequested` / `release.created` 这类事件类型。
  - `server/scripts/verify-bot-p4.mjs:133` —— 验证只断言「模板创建了自动化」，不断言「自动化能触发」。
- 问题：模板里的 12 个 bot 共声明了 8 条事件自动化（`botTemplates.ts:46,59,72,98,124` 等），**全部永远不会触发**：`filter.event` 在真实载荷里恒为 `undefined`，`matchesFilter` 恒为 false。用户在 UI 上看到「PR opened · 已暂停」，启用后依然毫无反应，且没有任何错误提示（`automation.error` 只在表达式解析失败时设置，`botAutomations.ts:540-547`）。
- 目标形态：
  - GitHub adapter 产出结构化事件载荷：`triggerEvent('github', { event: 'pull_request.opened', repo, number, author, url, text })`，`event` 字段来自 `gh pr list --json` 的 `createdAt` 差集或 `gh api /repos/{repo}/events`。
  - 或者：模板的 `event` 字段改为写入 `filter` 里真实存在的 key（如 `{ text: 'New PR' }`），并在 UI 上展示「该 filter 当前匹配不到任何载荷」的警告。
  - `matchesFilter` 增加「filter 非空但载荷里没有任何一个 key 存在」的检测，在 `automation.error` 里提示「filter 字段在载荷中不存在」。
- 超越点：A 类——这是「配置即生效」的基本预期，与 DSH 无关。但事件自动化是 B-5 连接器能力的放大器，不修则 B 类能力的实际价值打折。
- 优先级：P1 ｜ 工作量：S
- 验证：`verify-bot-p4.mjs:133` 增补：模板事件自动化在收到 `triggerEvent('github', { event: 'pull_request.opened' })` 时真的跑起来；`verify-bot-automations.mjs:220` 增补 filter 字段缺失时的 error 提示。
- 风险与依赖：GitHub adapter 改成事件驱动需要 `gh api` 调用（当前只用 `gh pr list` / `gh issue list`，`botConnectors.ts:333,352`），会增加 API 配额消耗。

---

### A-4 自动化的 4 个关键字段在 UI 上不存在（chatId / reportTo / signingSecretRef / timeZone）

- 类型：A 追平（协议有能力、产品没入口）
- 现状（证据）：
  - `server/src/services/botAutomations.ts:31` —— `timeZone?: string` 注释「预留；当前按系统时区计算」。
  - `server/src/services/botAutomations.ts:286-305` —— `nextRunAt()` 的 6 个分支**全部忽略 `schedule.timeZone`**。
  - `server/src/services/botAutomations.ts:59-62` —— `chatId` / `reportTo` 字段存在。
  - `server/src/services/botAutomations.ts:626-641` —— `reuseChat` 只在 `chatId` 已设置且会话存在时复用，否则**每次新建会话**。
  - `server/src/services/botAutomations.ts:672-678` —— `reportTo` 存在时才回报。
  - `server/src/services/botAutomations.ts:44-47` —— RPC 层接受 `timeZone`。
  - `src/features/bots/host.ts:138`、`148`、`150-151` —— 类型里声明了 `timeZone` / `signingSecretRef` / `chatId` / `reportTo`。
  - `src/features/bots/BotAutomationsPanel.tsx:75-86` —— `createAutomation` 只传 `schedule: { kind, expr }` / `webhook: {}` / `prompt` / `enabled` / `lookAround` / `memoryUpkeep`，**四个字段一个都没传**。
  - `src/features/bots/BotAutomationsPanel.tsx:140-260` —— 整个面板没有这四个字段的输入控件。
- 问题：
  1. **`chatId` 不可配 → 每次自动化运行新建一个会话**（`botAutomations.ts:635-641`）。跑一年的每小时任务 = 8760 个会话，全部留在会话存储里；同时 `isRunning` 钩子每次轮询都要 `sessions.list()` 全量排序（见 A-8）。
  2. **`reportTo` 不可配 → 自动化结果无处可去**。结果只进 `run.result`（`botAutomations.ts:659`）和 JSONL，用户只能去「运行历史」里翻。计划文档 `BOT_FEATURE_PLAN.md:1397` 明确写了「跑完把 finalText 写到 reportTo（bot chat / connector）」。
  3. **`signingSecretRef` 不可配 → HMAC 校验形同虚设**（见 B-1）。
  4. **`timeZone` 被静默忽略**：RPC 接受它，`nextRunAt` 不用它。用户在 UTC 机器上给 `daily 09:00` 配 `Asia/Shanghai`，实际按 UTC 09:00 跑（差 8 小时），且**没有任何错误提示**。这比不支持更糟——不支持会报错，静默忽略会跑错时间。
- 目标形态：
  - 面板增加四个控件：目标会话（下拉，默认「每次新建」）、结果回报（bot Home Chat / 指定 connector）、签名密钥（CredentialsService ref）、时区（`Intl.supportedValuesOf('timeZone')`）。
  - `nextRunAt` 支持 `timeZone`：用 `Intl.DateTimeFormat(..., { timeZone })` 做「本地墙钟 → UTC 时间戳」的往返换算（`nextDaily` / `nextWeekly` / `nextRrule` 都要改），或明确拒绝非系统时区并提示。
  - 不支持时区时，RPC 层应**拒绝**而不是静默接受（`methods/botAutomations.ts:47`）。
- 超越点：A 类——这是产品完整度问题。但 `reportTo` + `chatId` 一旦可配，B-5 的连接器能力就能形成闭环（「每天 9 点把巡检结果发到飞书群」），这是 DSH 内核完全没有的形态。
- 优先级：P1 ｜ 工作量：M
- 验证：`verify-bot-automations.mjs` 增补：`timeZone: 'Asia/Shanghai'` 下 `daily 09:00` 的 `nextRunAt` 换算正确；`chatId` 复用同一会话（两次 run 的 `sessionId` 相同）；`reportTo: {kind:'connector'}` 触发 `hooks.report`。
- 风险与依赖：时区换算要处理 DST（`nextDaily` 用 `new Date(y,m,d+offset,h,min)` 构造，本身对本地 DST 是安全的，但跨时区换算需要额外处理「目标时区的当天不存在/重复」）；会话复用会引入 B-5 的并发问题。

---

### A-5 工作流引擎硬化：取消/超时只到层边界、`foreach`/`loop` 语义不完整、`http` 节点无 SSRF 防护

- 类型：A 追平（追平 DSH 的取消与并发语义 + 既有 `networkPolicy` 的出站策略）
- 现状（证据）：
  - `server/src/workflow/engine.ts:132-160` —— 层循环：`signal?.aborted` 只在**每层开始前**检查（`136-140`）。
  - `server/src/workflow/engine.ts:404-423` —— `withTimeout` 只 `reject`，`onTimeout` 回调**只传给 subagent / subworkflow**（`engine.ts:337-348`、`355-365`）；`tool` / `llm` / `http` 节点超时后底层 Promise 继续跑。
  - `server/src/workflow/engine.ts:270-276` —— `wait` 节点 `await sleep(seconds * 1000)`，上限 3600 秒，**不响应 `signal`**。
  - `server/src/workflow/engine.ts:297-311` —— `foreach` / `loop` 共用同一段代码：`for (const item of items)` **串行**执行 body，`items.length > 1_000` 抛错。
  - `server/src/workflow/engine.ts:373-387` —— `executeNodeInScope` 自己造 `NodeState`（`attempts: 1`），**不读 `node.retry` / `node.retry_delay_ms`**，也不套 `nodeTimeoutMs`。
  - `server/src/workflow/engine.ts:86-99` —— `mapLimited` 默认并发 4（`maxParallel ?? 4`）。
  - `server/src/workflow/engine.ts:277-296` —— `http` 节点：`const url = String(interpolateDeep(node.config.url ?? '', scope))` → `await fetch(url, { method, headers, body, signal })`，**没有任何 host 校验**。
  - `server/src/services/networkPolicy.ts` —— 已有 `isHostAllowed(hostname)`，被 `im.ts:19` 使用（`if (!isHostAllowed(parsed.hostname)) return { ok: false, ... }`）。
  - `server/src/workflow/artifacts.ts:167-204` —— `validate()` 只校验节点 id / 类型 / 依赖 / 分支目标，**不校验 `http` 节点的 url**。
  - `node_modules/@deepseek-ai/dsh-workflow-worker-thread/README.md:9` —— DSH 的设计目的：「a synchronous script loop cannot block the harness event loop, and a script that ignores cancellation can be terminated with its worker」。
  - `node_modules/@deepseek-ai/dsh-workflow-worker-thread/README.md:80` —— `maxConcurrentAgents` 默认 `0`，从 CPU 并行度解析。
- 问题：
  1. **取消粒度是「层」**：一个 `tool` 节点跑 `run_command`（300s 上限）时点「停止」，引擎要等这一层全部结束才停（`engine.ts:136-140`）。`wait` 节点更糟：`wait: 3600` 期间点停止，引擎**真的睡满 1 小时**。
  2. **超时不中止副作用**：`tool` / `llm` 节点超时后 `withTimeout` reject，但底层 `tools.run()` / `llm.chat()` 继续执行 → 工作流继续跑后续节点，而前一个节点的写操作可能**在之后才落盘**（竞态）。
  3. **`foreach` / `loop` 的 body 子节点不继承 `retry` / `timeout` / `optional` 语义**（`executeNodeInScope` 只处理 `optional`，`engine.ts:382-385`），且**完全串行**：1000 个 item × 每个 5s = 83 分钟。
  4. **`loop` 与 `foreach` 完全同义**：`loop` 没有 `until` / `condition` 语义，只是 `foreach` 的别名。节点类型声明了 12 种（`artifacts.ts:68-71`），实际只有 11 种语义。
  5. **并发上限硬编码 4**（`engine.ts:87`），不随 CPU / 配置调整；DSH 从 CPU 并行度解析。
  6. **`http` 节点无 SSRF 防护**：工作流定义来自模型（`workflows.save()` → `workflows.run()`，`workflows.ts:179-215`、`252-317`），`url` 可被写成 `http://127.0.0.1:57384/api/...`（本机后端）、`http://169.254.169.254/...`（云元数据）、`http://192.168.x.x/...`（内网）；`engine.ts` 这一层**完全没调用 `isHostAllowed`**，与 `im.ts:19` 不一致。工作流还能用 `{{secrets.KEY}}` 插值（`engine.ts:78-79`、`114`）把密钥带到任意 host。
- 目标形态：
  - `wait` 节点改 `await sleepAbortable(ms, signal)`；`tool` / `llm` / `http` 节点把 `signal` 透传进 `tools.run` / `llm.chat` / `fetch`（`http` 已经用 `AbortSignal.timeout`，`engine.ts:286`，但没有和 `signal` 合并）。
  - 层循环内也检查 `signal`（`mapLimited` 的 worker 在取下一个 index 前检查）。
  - `foreach` 增加 `parallel: true` + `concurrency`，复用 `mapLimited`；`loop` 增加 `until: '<expr>'` + `max_iterations`，与 `foreach` 分离。
  - `executeNodeInScope` 复用 `runNode` 的重试/超时逻辑（或把重试抽成公共函数）。
  - `maxParallel` 默认值改为 `os.availableParallelism()`（与 DSH 对齐）。
  - `http` 节点 url 解析后走 `isHostAllowed(parsed.hostname)`，拒绝时抛 `WorkflowError`；支持节点级 `config.allowHosts` 白名单；`secrets` 只允许注入到白名单 host 的请求头。
- 超越点：A 类——DSH 的 worker 线程方案（README:9,19）在取消上更彻底（`worker.terminate()` 是真停）。Wexora 追平后，可以结合 B-6 的 worktree 做「并行 worker 工作流」（DSH 的 subagent 没有 worktree 隔离，做不到）。
- 优先级：P1 ｜ 工作量：L（其中 SSRF 子项 S，可独立先做）
- 验证：`verify-agent-p4.mjs` 增补：`wait: 60` 的节点在 1s 后 abort → 引擎在 2s 内返回 `cancelled`；`tool` 节点超时后 `signal.aborted === true`；`foreach` + `parallel: true` 的耗时 < 串行耗时的一半；`loop` + `until` 在条件满足时停止；`http` 节点 url 为 `http://127.0.0.1:1/` → 节点 failed 且错误含 `host not allowed`，白名单 host 正常通过。
- 风险与依赖：`tools.run` 的签名要加 `signal`（`engine.ts:15` 的 `ToolRunner` 接口），影响 `index.ts` 的 registry 适配；`ToolRunner` 是 `WorkflowServiceOptions.tools`，改动面可控。`networkPolicy.isHostAllowed` 的语义要确认（是否允许 localhost 取决于配置），需与 `im.ts` 保持一致。

---

### A-6 未使用 `dsh-workflow-worker-thread`：同步引擎 + 无真停 + 无环境隔离

- 类型：A 追平（追平 DSH 的引擎隔离形态）
- 现状（证据）：
  - `server/src/workflow/engine.ts:101-176` —— `WorkflowEngine.run()` 是**同进程异步函数**，直接在宿主事件循环里跑。
  - `server/src/workflow/engine.ts:240-370` —— 节点执行全部在同进程内 `await`。
  - `server/src/workflow/engine.ts:389-391` —— 事件通过 `onEvent` 回调同步发出。
  - `server/src/workflow/engine.ts:404-423` —— 超时/取消只能 reject Promise，**无法终止**底层执行。
  - `node_modules/@deepseek-ai/dsh-workflow-worker-thread/README.md:9` —— DSH 用「one Node worker thread per run」，目的是「同步脚本循环不阻塞 harness 事件循环」+「忽略取消的脚本可以用 worker 终止」。
  - `node_modules/@deepseek-ai/dsh-workflow-worker-thread/README.md:19` —— worker「starts with an empty environment, except unbuilt loader plumbing, so ambient credentials do not cross through `process.env`」。
  - `node_modules/@deepseek-ai/dsh-workflow-worker-thread/README.md:53` —— 值跨边界走 `materializeFromRealm`，拒绝 exotic prototype / 函数 / 符号 / 循环 / 稀疏数组 / 非有限数 / 嵌套 undefined。
  - `package.json` —— `@deepseek-ai/dsh-workflow` 与 `@deepseek-ai/dsh-jobs` 已声明为依赖，但 `server/src` 里**没有任何 import**（grep `@deepseek-ai` 只命中注释）。
- 问题：
  1. **没有真停**：`engine.ts:404-423` 的 `withTimeout` 只能 reject；一个忽略 `signal` 的节点（如 `wait`、或底层 `run_command`）会一直跑到自己结束。DSH 的 `worker.terminate()` 是硬停。
  2. **没有环境隔离**：工作流节点里的 `tool` 节点跑在宿主进程，`process.env` 完整可见（与 `GAP-ANALYSIS` P0-5 的「agent 工具子进程继承完整 process.env」是同一类问题，但工作流这一层没有单独的缓解）。
  3. **没有值边界**：节点输出直接是 JS 对象引用（`engine.ts:219` 写入 `scope.nodes`），没有结构化克隆验证 → 一个节点返回带函数/循环引用的对象会污染后续节点的 `{{ }}` 插值（`expr.ts:499` 的 `JSON.stringify` 会抛错）。
  4. **依赖已声明但未使用**：`dsh-workflow` / `dsh-jobs` 在 `package.json` 里，`server/src` 零 import → 打包体积里带着用不到的包，且「用 DSH 内核」这个说法在代码层不成立。
- 目标形态：
  - 短期：给 `run()` 加 `AbortSignal` 透传 + 节点级 `signal` 检查（与 A-5 合并做）；节点输出过一遍 `structuredClone` 做值边界验证。
  - 中期：评估把 `WorkflowEngine` 迁到 `dsh-workflow-worker-thread`（或自建 worker），至少拿到「真停 + 空环境 + 值边界」三件事。
  - 或者：明确从 `package.json` 移除未使用的 `dsh-workflow` / `dsh-jobs`，避免「依赖了 DSH 内核」的误读。
- 超越点：A 类——这是「用 DSH 内核」这个前提的兑现问题。Wexora 的 DAG + checkpoint 闸门比 DSH 的脚本模型更适合业务编排，但引擎的**执行隔离**比 DSH 弱。

---

### A-7 jobs 域与 cron 解析重复实现，未复用 DSH 内核

- 类型：A 追平（追平「复用内核而不是各写一套」）
- 现状（证据）：
  - `server/src/services/jobs.ts:55` —— `JobService` 自带环形缓冲 + 落盘日志 + 进程树 kill，`maxConcurrent = 4`（`jobs.ts:89`）。
  - `package.json` —— `@deepseek-ai/dsh-jobs` 已声明依赖。
  - `node_modules/@deepseek-ai/dsh-jobs/README.md:5` —— DSH 的 `JobRegistry` 契约：「shared ids, owner isolation, reads, cancellation, waiting, notices, and cleanup under one contract」。
  - `server/src/services/botAutomations.ts:151-197` —— `matchCronField` / `cronMatches` / `nextCron` **自己实现了一套 5 段 cron 解析**。
  - `server/src/services/cron.ts:77-115` —— 另一套 `parseCron` / `nextCronRun`（支持 `a-b/n`、范围校验、可读错误）。
  - `server/src/services/scheduler.ts:89-100` —— 第三套：`computeNext` 用 `cron.ts`，失败时退回 `intervalMs`。
  - `server/src/services/triggers.ts:16` —— `TriggerType = 'file' | 'message' | 'webhook'`（第四套触发体系，只跑 workflow）。
  - `server/src/services/botAutomations.ts:25` —— `BotAutomationKind = 'schedule' | 'event' | 'webhook'`（第五套，只跑 bot prompt）。
- 问题：
  1. **cron 解析有两份实现**：`cron.ts`（严格、有范围校验、有可读错误）和 `botAutomations.ts:151-197`（宽松、无范围校验、`matchCronField` 里 `Number('')` 得 0 会被当成合法值）。同一个表达式在两条路径上可能给出不同结果。例如 `cron: '0 9 * * 8'`：`cron.ts:69-71` 会因 `8 > 7` 抛错；`botAutomations.ts:184` 的 `matchCronField(weekday, dow, 0, 7)` 里 `low=8, high=8`，`value` 永远 ≤ 7 → 永不匹配 → `nextCron` 扫一年返回 `undefined` → 自动化被禁用（`botAutomations.ts:541-547`），错误信息是「无法解析时间表达式」而不是「周字段超出范围」。
  2. **触发体系五套并存**：`scheduler.ts`（workflow + cron/interval）、`botAutomations.ts`（bot prompt + 6 种 schedule）、`triggers.ts`（workflow + file/message/webhook）、`jobs.ts`（进程任务）、`taskCenter.ts`（跨类型视图）。用户要理解「定时」这件事，得看三个不同的面板。
  3. **`dsh-jobs` 声明了但零使用**：DSH 的 owner 隔离、`onJobDone` / `onJobsChanged`、settlement first-wins 语义都没用上。
- 目标形态：
  - `botAutomations.ts` 的 cron 解析改为 `import { parseCron, nextCronRun } from './cron.js'`，删掉 `matchCronField` / `cronMatches` / `nextCron`（约 47 行）。
  - 抽一个统一的「触发描述」类型（`{ kind: 'cron'|'interval'|'rrule'|'event'|'webhook'|'file', ... }`），`scheduler` / `botAutomations` / `triggers` 共用解析与 `describe`。
  - 评估用 `dsh-jobs` 替换 `JobService`（至少拿到 owner 隔离与 settlement 语义），或明确移除依赖。
- 超越点：A 类——这是内核复用问题。但统一触发抽象后，Wexora 可以做 DSH 做不到的事：**同一个触发器既能跑 workflow 又能跑 bot prompt 还能跑 worker**（目前三者互不相通）。

---

### A-8 `isRunning` 钩子每次轮询全量排序会话；自动化会话无限累积

- 类型：A 追平（性能与资源治理）
- 现状（证据）：
  - `server/src/index.ts:3712-3713` —— `isRunning: (sessionId) => sessions.list().items.find(item => item.sessionId === sessionId)?.running === true`。
  - `server/src/index.ts:3770-3771`、`3876-3877`、`3948-3949` —— connector / worker / room 的 `isRunning` 是**同样的实现**（4 处重复）。
  - `server/src/services/sessions.ts:630-636` —— `list()` 对**全部**记录 `sort()` + `map(summary)`。
  - `server/src/services/botAutomations.ts:712-722` —— `waitFor` 每 250ms 调一次 `isRunning`，最长 30 分钟。
  - `server/src/services/botConnectors.ts:844-852`、`botRooms.ts:195-204`、`botWorkers.ts:246-254` —— 同样的 250ms 轮询（worker 上限 60 分钟）。
  - `server/src/services/botAutomations.ts:633-641` —— 每次自动化运行 `createSession` 新建会话，**无任何清理**。
  - `server/src/services/botItems.ts:168-179` —— 对比：`botItems` 有 `index` Map 做 O(1) 定位。
- 问题：
  1. **O(N) × 4Hz × M 并发**：`isRunning` 每次调用都 `sessions.list()` 全量排序 + `summary()` 映射。N 个会话、M 个并发等待（自动化 + connector + worker + room），每 250ms 就是 `M × N log N`。跑一年自动化后 N 是几千量级，M 也可能到几十。
  2. **自动化会话无限累积**：`botAutomations.ts:635-641` 每次 run 新建会话（因为 `chatId` 不可配，见 A-4），没有归档/清理策略。`sessions.ts` 有 4000 事件上限（`GAP-ANALYSIS` P5-5 提到），但会话**条数**没有上限。
  3. **4 处重复实现**：`index.ts:3712`、`3770`、`3876`、`3948` 是同一行代码抄了 4 遍。
- 目标形态：
  - `sessions` 增加 `isRunning(sessionId): boolean` 的 O(1) 查询（内部用 `this.running` Set + `record.running` 字段，`index.ts:3712` 直接调它），替换 4 处 `sessions.list().items.find(...)`。
  - 自动化会话按 bot 归档：`bot.automation.sessions` 或复用 `botChatKind: 'automation'` 的清理策略（保留最近 N 条 / 超过 30 天归档）。
  - `waitFor` 改为事件驱动（订阅 `host/session-status`，`sessions.ts:3111` 已经在发），把 250ms 轮询降为 0 轮询。
- 超越点：A 类——纯性能与治理。但这是 B 类能力（自动化/连接器/worker）规模化前的必要条件：不修则 bot 数量一多就整体变慢。

---

### A-9 5 套任务概念并存，信息架构重复

- 类型：A 追平（信息架构收敛）
- 现状（证据）：
  - `server/src/services/todos.ts:2` —— 「todo 域（框架对齐）：`@deepseek-ai/dsh-tool-todo` 的 `todo_write` 工具 + 投影」，会话级，只有 content + status。
  - `server/src/services/tasks.ts:2-14` —— 「task 域（Wexora 扩展）：任务板」，会话/工作区/全局，有 `dependsOn` + 逐条 CRUD。
  - `server/src/services/plans.ts:4-8` —— 计划提案 + DAG + 人工审批闸门，会话级。
  - `server/src/services/botItems.ts:4-5` —— 「bot 工作项（P1）：bot 级、跨会话、事件溯源」，「与会话级 `tasks.ts` 无关」。
  - `server/src/services/taskCenter.ts:4-6` —— 「任务中心（P2-7）」：跨类型统一视图（turn / workflow / subagent / schedule / job），最近 500 条。
  - `src/features/agent/tabs/TasksTab.tsx`、`TaskDag.tsx`、`GoalTab.tsx`、`src/features/bots/BotItemView.tsx` —— 前端 4 个不同的任务视图。
- 问题：5 个存储、4 个前端视图，都在回答「我要做什么 / 做到哪了」。用户无法一眼分清：
  - `todos`（模型自己用的临时清单）vs `tasks`（用户看板）vs `plans`（待批准提案）vs `botItems`（bot 的待办）vs `taskCenter`（执行记录）。
  - `tasks.ts:2-14` 和 `botItems.ts:4-5` 都自称「与会话级 tasks.ts 无关」——这个注释本身就是信息架构混乱的证据。
  - `taskCenter.ts:17` 的 `TaskKind` 里没有 `botItem` / `plan` / `todo`，所以 bot 工作项和计划**不会**出现在统一视图里。
- 目标形态：
  - 明确三层分工并在 UI 上命名区分：**执行态**（`taskCenter`：正在跑什么）、**待办态**（`botItems` + `tasks` 合并为一个「待办」域，用 `scope: session|workspace|bot|global` 区分）、**提案态**（`plans`：待批准）。
  - `todos` 保持为「模型工作记忆」，不暴露为独立产品面（或降级为 `tasks` 的 `scope: session` 子集）。
  - `taskCenter.TaskKind` 增加 `'botItem' | 'plan'`，让统一视图能覆盖全部。
- 超越点：A 类——这是产品收敛问题，与 DSH 无关。但收敛后 Wexora 能做 DSH 做不到的事：**一个统一视图里同时看到「会话任务 / bot 待办 / 工作流运行 / 定时任务 / 子智能体」**（DSH 只有 `dsh-tool-todo` 的会话级清单 + `dsh-tool-jobs` 的作业列表）。

---


---

## 10. 前端与桌面壳

### 领域结论

- **过程可见性做到了「自绘一层」，但把官方那层的关键能力遮掉了。** Wexora 用 `process-group.tsx` 自绘了按 turn 聚合的可折叠过程组（这是 0.1.1 内核没有的形态，属 B 类），但同一套 slot 机制里 `deliverable-card.tsx` 以 `priority: -1` 抢占了官方 `turn-tail` 座位，导致官方 `TurnTailNodeView` 的每轮操作条（复制 / 用时 hover 显示 runMs+TTFT+tok-s / **分支 fork**）整体消失，而前端全仓没有一处调用 `session.forkAt` —— 后端有、官方 UI 有、Wexora 把它遮没了。
- **官方过程可见性的数据源没接线。** 后端已经算出 `turnTiming = {modelMs, toolMs, totalMs, steps}` 并暴露 `session.turnTiming` RPC，但官方统计行/占用环依赖的 `sessionStats` / `tokenUsage` / `contextPressure` / `contextBreakdown` 四个投影后端一个都没发，前端也零消费。结果是 Wexora 反而比 DSH 少了 token 账目、首 token 延迟、tok/s 与上下文占用环。这是最便宜的 A 类追平项。
- **安全上最尖锐的一条是本机 `/api` 代理。** 它无条件重写 `Origin`/`Referer`、删 `sec-fetch-site`、注入 Bearer，把后端的两道防线（origin fence + token）同时短路；而渲染进程又主动用 `sandbox="allow-scripts"` 渲染 agent 产出的 HTML。经 `document.baseURI` 拿到应用端口后，未信任 HTML 可以开一条到 `/api/terminal` 的 WebSocket（WS 握手不走 CORS 预检，upgrade 路径也不校验 token）直接拿到真 PTY。这是 P0。
- **桌面壳的「沙箱」是名义上的。** `webPreferences.sandbox: false` + Rust launcher 默认 `ELECTRON_DISABLE_SANDBOX=1` + `verifyUpdateCodeSignature: false`，三者叠加后渲染进程无 Chromium 沙箱、更新包不验签。
- **多窗口是半成品。** `mainWindow` 是单例全局变量，开第二个窗口会覆盖引用，第一个窗口从此收不到托盘点击、通知点击、更新广播与「后端就绪」通知。
- **工程结构上缺一层统一 store。** 全仓 13 处 `setInterval` 轮询（3s/4s/5s/8s/10s 各一套）+ 4 处「MutationObserver + 1.5s 定时器 + class 子串选择器」的 DOM 注入补丁。功能都能跑，代价是常驻定时器与框架升级即失效的耦合。
- **i18n 是「半套」。** 4 个 `locales.ts`（1872 行）之外，`.tsx` 里仍有 764 行非注释中文；`chat/`、`preview/`、`sidebar-nav/`、`topbar/` 根本没有 `locales.ts`，而它们恰好是最高频的界面。

### 优化点

### U-1 本机 `/api` 代理把 origin fence 与 Bearer 同时短路，未信任 HTML 可经 WebSocket 拿到真 PTY

- 类型：A 追平（安全基线，非超越）
- 现状（证据）：
  - `src/features/preview/FilePreview.tsx:416` —— agent 产出的 `.html` 用 `srcDoc={text} sandbox="allow-scripts"` 渲染：脚本可执行，来源是 opaque origin。
  - `shell/src/main.ts:786-796` —— `rewriteSameOriginHeaders()` 无条件把 `origin` 改成后端同源、`host` 改成后端 host，并 `delete headers['referer']` / `delete headers['sec-fetch-site']`。
  - `shell/src/main.ts:812-815` —— `withBackendToken()` 无条件注入 `authorization: Bearer <token>`。
  - `shell/src/main.ts:865-916` —— `upgrade` 分支同样调用上述两个函数后转发给后端；`server/src/server.ts:496-508` 的 `/api/terminal` upgrade 处理**不校验 token 也不校验 Origin**（token 校验只写在 HTTP 处理器 `server.ts:251-262` 里）。
  - `server/src/server.ts:148-162` —— 后端 `originAllowed()` 只接受 `localhost/127.0.0.1/[::1]` 源，代理改写后的 Origin 正好命中。
- 问题：srcdoc 文档的 `document.baseURI` 继承父文档 URL，因此未信任 HTML 能直接读到 `http://127.0.0.1:<localPort>/`（端口是随机但可读的）。WebSocket 握手不受 CORS 预检约束，于是 `new WebSocket(baseURI.replace('http','ws') + 'api/terminal')` 可直达后端；代理注入 token、upgrade 路径不校验、origin fence 被改写绕过，三者叠加后攻击者拿到的是 `node-pty` 真终端（`TerminalTab.tsx:62` 用的就是这条通道）。同一通道也解释了为什么 HTTP 侧的 `application/json` 预检（`server.ts:446-451` 要求 content-type 必须是 JSON）没有挡住它——WS 根本不走那条路。
- 目标形态：代理按「来源」而不是「端口」授权。① 对 `/api` 与 `/api/terminal` 校验 `Sec-Fetch-Site: same-origin`（或应用自签的一次性 nonce），非应用来源一律 403；② 应用源与预览源彻底分离——HTML 预览改 `sandbox=""`（去掉 `allow-scripts`）或改走 `browserProxy` 那种独立端口源；③ upgrade 路径补上与 HTTP 相同的 token 校验，不依赖代理注入。
- 超越点：追平 DSH 宿主侧对 `/api` 的 origin fence 语义（`server.ts:148-162` 已实现，被壳的代理短路）。
- 优先级：P0 ｜ 工作量：M
- 验证：在 agent 产出的 HTML 里放 `new WebSocket(document.baseURI.replace('http','ws')+'api/terminal')` 并 `send({type:'open',shell:'cmd'})`，当前应能收到 `{type:'open',cwd:...}`；修复后应收到 403/握手失败。另测 `fetch('/api/session.prompt')` 与 `credentials.describe` 的返回。
- 风险与依赖：改 `sandbox` 会让依赖脚本的 HTML 报告失效（需产品确认是否保留脚本）；nonce 方案要前端 `rpc.ts:31` 与 `TerminalTab.tsx:62` 同步带参。

### U-2 更新链关闭了签名校验，且 after-pack 用 Rust launcher 顶替了 Electron 主程序

- 类型：A 追平（安全基线）
- 现状（证据）：
  - `package.json:263` —— `"verifyUpdateCodeSignature": false`（electron-builder win 配置）。
  - `scripts/after-pack.cjs:126-133` —— `fs.renameSync(coreExe, 'Wexora-core.exe')` 后 `fs.copyFileSync(launcher, coreExe)`，即用 `wexora-launcher.exe` 顶替 `Wexora.exe`；两个 exe 的签名由 `signAndStrip()` 事后补签，签名失败只 `console.warn` 不阻断（`after-pack.cjs:29-32`）。
  - `shell/launcher/main.rs:54-56` —— 默认 `env::set_var("ELECTRON_DISABLE_SANDBOX", "1")`。
  - `shell/src/updater.ts:137-139` —— `autoDownload=false` / `autoInstallOnAppQuit=false` / `allowPrerelease=false`，更新源是 GitHub Releases（`package.json:216-220`）。
- 问题：`verifyUpdateCodeSignature: false` 意味着 NSIS 更新器不再校验新 exe 的签名；再叠加「主 exe 已被替换成自研 launcher、且 launcher 的签名是打包期事后补的」，整条更新链的完整性只剩 electron-updater 自身的 sha512 校验。一旦 GitHub Release 资产或 CI 被投毒，用户装到的是无签名的 `Wexora.exe`。
- 目标形态：打开 `verifyUpdateCodeSignature`；把 launcher 与 core 的签名放进 `afterSign`（`scripts/after-sign.cjs`）而不是 `afterPack` 的 best-effort 分支；签名失败在 CI 上必须阻断。
- 超越点：追平 DSH 桌面版的更新签名校验基线。
- 优先级：P0 ｜ 工作量：S
- 验证：`npm run verify:signature` 对 `dist/win-unpacked/Wexora.exe` 与 `Wexora-core.exe` 均应返回有效签名；把 `verifyUpdateCodeSignature` 改回 `true` 后跑一次 `electron-builder --dir` 确认不报错。
- 风险与依赖：自签名证书环境下打开校验会导致更新失败，需要与 `scripts/trust-wexora-cert.ps1` 的证书信任流程配套。

### U-3 渲染进程沙箱被整体关闭（`sandbox:false` + launcher 默认 `ELECTRON_DISABLE_SANDBOX=1`）

- 类型：A 追平（安全基线）
- 现状（证据）：
  - `shell/src/main.ts:1028-1040` —— `webPreferences` 显式写 `sandbox: false`、`nodeIntegration: false`、`contextIsolation: true`、`webSecurity: true`。
  - `shell/src/main.ts:31-34` —— 注释说明 `appendSwitch('no-sandbox')` 太晚，改由 launcher 在进程启动前设环境变量。
  - `shell/launcher/main.rs:54-56` —— 除非 `WEXORA_ENABLE_SANDBOX=1`，否则设 `ELECTRON_DISABLE_SANDBOX=1`。
- 问题：Electron 20+ 默认 `sandbox: true`；这里显式关掉，等于渲染进程以完整 Node 权限运行（preload 里 `ipcRenderer` 可用即证明未沙箱化）。`contextIsolation` 只隔离 JS 上下文，不隔离进程能力。配合 U-1 的代理，一旦渲染进程出现任何同源脚本执行点就是完整本机权限。
- 目标形态：先让 `sandbox: true` 在目标 Windows 环境可用（preload 只用 `ipcRenderer`/`contextBridge`，本身兼容沙箱），把 `ELECTRON_DISABLE_SANDBOX` 从「默认开」改成「仅在检测到沙箱初始化失败时回退并告警」。
- 超越点：追平 Electron 官方默认安全姿态。
- 优先级：P1 ｜ 工作量：M
- 验证：`process.env.ELECTRON_DISABLE_SANDBOX` 未设置时启动，渲染进程 `process.sandboxed === true`；`window.wexora` 各方法仍可用；受限 Windows 环境的 0x80000003 崩溃率不回升。
- 风险与依赖：注释里明确说受限 Windows 环境会因沙箱初始化失败静默崩溃（`main.ts:31-34`），需要保留回退开关与遥测。

### U-4 官方过程可见性投影未接线：丢失 token 账目 / 首 token 延迟 / tok-s / 上下文占用环

- 类型：A 追平
- 现状（证据）：
  - `server/src/services/sessions.ts:3004-3009` —— 后端已经算出并落库 `record.turnTiming = { modelMs, toolMs, totalMs, steps }`，`server/src/methods.ts:701` 暴露 `session.turnTiming`。
  - 全仓 grep `sessionStats|tokenUsage|contextPressure|contextBreakdown` 在 `server/src` 与 `src/` 下**零命中**（后端不发投影，前端不消费）。
  - 官方客户端确实在读这四个投影：`node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js:2974-2975`（`useProjection("tokenUsage")` / `useProjection("sessionStats")`）、`:3099-3100`（`contextPressure` / `contextBreakdown`）。
  - 官方统计行的字段定义见 `.../lib/types/client/chat/StatsLine.d.ts`（turns / steps / llmMs / toolMs / ttftMs / decodeMs / 缓存命中 / 上下文占用），轮次 footer 的 TTFT 与 tok/s 见 `.../chat/turn-metrics.d.ts` 与 `client.js:9741-9742`。
- 问题：Wexora 的统计行与 ContextMeter 因为拿不到投影而整组省略（README 明示「未组合 token-meter 的部署会整组省略 token 分组」）。同时 `turnTiming` 这个已经算好的数据在前端零消费——`src/` 全仓 grep `turnTiming` 无命中。用户看不到「这一轮模型花了多久、工具花了多久、上下文用了多少」。
- 目标形态：后端在 `turn/end` 时发布 `sessionStats` / `tokenUsage` / `contextPressure` / `contextBreakdown` 四个投影帧（`server/src/services/events.ts` 已有 mux 发布通道），前端无需改动即可让官方统计行与占用环复活；再把 `turnTiming` 接进过程组头部（见 U-5）。
- 超越点：追平 DSH 官方统计行与 ContextMeter。追平之后，Wexora 仍可在过程组里做 DSH 没有的**逐工具**耗时分解（DSH 只有 turn 级聚合）。
- 优先级：P1 ｜ 工作量：M
- 验证：新开一轮对话后，统计行出现「N 轮 · M 步 · LLM x.xs · 工具 x.xs · 首 token 平均 x.xs · x tok/s」；composer 尾部出现上下文占用圆环，点击弹出组成明细。
- 风险与依赖：投影帧要按 seq 水位收敛（`sessions.ts:301` 已有先例）；`dsh-token-meter` 目前只是 `dsh-base` 的传递依赖，未写进 `package.json`，需要显式声明。

### U-5 过程组缺「过程成本」，且把中断显示成「已完成」

- 类型：B 超越
- 现状（证据）：
  - `src/features/chat/process-group.tsx:704-709` —— 组标题只有 `正在处理 · N 项` / `思考中…` / `已完成 · N 项`，其中 `N = renderableTools.length + reasoning.length`（`:704`），把「工具调用」和「推理块」混算成同一个「项」。
  - `src/features/chat/process-group.tsx:634-635` —— 已经读出了 `running` 与 `interrupted`，但 `interrupted` 只用于 `:663` 的默认展开判断，**从未进入标题或任何可见标记**；于是被中断的回合显示「已完成 · N 项」。
  - `src/features/chat/process-group.tsx:337-378` —— 推理行只有「思考」+ 摘要，无耗时。
  - 对照官方：`.../chat/turn-metrics.d.ts` 提供 turn 级 TTFT / tok-s，`client.js:9737-9751` 在 turn footer 显示 `runMs` + `ttftMs` + `tokensPerSecond`——DSH 的过程可见性只有 turn 级聚合，**没有 turn 内逐工具的耗时/成本分解**。
- 问题：用户无法回答「这一轮的钱和时间花在哪个工具上」。被中断的回合显示「已完成」是明确的误导（用户会以为任务成功了）。`N 项` 把推理块和工具调用混算，数字没有可解释性。
- 目标形态：组头改为 `已完成 · 3 工具 / 2 段思考 · 模型 4.2s · 工具 1.8s · ¥0.0031`，数据取自 `session.turnTiming`（`sessions.ts:3004`）与逐 `tool/call`→`tool/result` 配对；`interrupted` 时标题改为 `已中断 · N 项` 并用警示色，`turn/end` 的 `reason.kind === 'aborted'`（`sessions.ts:1457`）作为判据。
- 超越点：DSH 的过程可见性止步于 turn 级聚合指标（且依赖 host 投影）；Wexora 后端已经把 `modelMs` / `toolMs` 分段算好，把它做成 turn 内逐工具分解是 DSH 内核没有的能力。
- 优先级：P1 ｜ 工作量：M
- 验证：跑一轮含 3 个工具调用的对话，组头显示三段耗时且总和 ≈ `turnTiming.totalMs`；点「停止」后组头显示「已中断」而非「已完成」。
- 风险与依赖：逐工具配对需要 `tool/call` / `tool/result` 的 seq 配对（`StatsLine.d.ts` 的 `deriveStats` 已有同样算法可复用）；成本依赖 `server/src/llm/pricing.ts`，未收录模型返回 0。

### U-6 长会话渲染：整快照订阅 + O(N×M) 重算 + 无虚拟化 + 无淘汰 Map

- 类型：A 追平（性能）
- 现状（证据）：
  - `src/features/chat/process-group.tsx:609` —— `AssistantGroupView` 订阅**整个** `snapshot.chat`（注释自述：只订阅 `chat.nodes` / `chat.order` 会漏掉「仅内容更新」）。
  - `src/features/chat/process-group.tsx:616-640` —— 每次渲染都跑 `isTurnAnchor(order, nodeStore, node)`、`turnHasAssistant(order, nodeStore, turn)`、`collectTurnItems(order, nodeStore, turn, running)`，三者都是对 `order` 的线性扫描；`:622-631` 的 `lastStepNumber` 还遍历 `nodeStore.values()`。
  - 官方包内 grep `virtual|Virtualizer|react-window|content-visibility|contain-intrinsic` **零命中** —— 内核本身不做窗口化。
  - `src/features/chat/process-group.tsx:107`（`collapseState`）与 `:122`（`toolRenderSlots`）是模块级 `Map`，`:138-151` 只增不删，无按会话淘汰。
- 问题：设会话有 N 个 assistant-step、M 个 node，则每个流式 delta 触发 N 次组件重渲染，每次 O(M) 扫描 → 单帧 O(N×M)。100 轮 / 1000 node 的会话约 10 万次比较 + 100 次重渲染每 token。`toolRenderSlots` 按 callId 存的是绑定到 node owner 的 `renderSlot` 闭包，长会话里持续持有已卸载节点的引用（内存只增不减）。
- 目标形态：① 把 `AssistantGroupView` 的订阅收窄到 `snapshot.chat.order` + 本 turn 的 node 子集（用 `useSession` 的 selector + 自定义 `eq`，官方 `useSession` 支持第二参数）；② `collectTurnItems` 的结果按 `turn` 缓存，只在 `order.length` 或本 turn 的 node 版本变化时重算；③ 加 `content-visibility: auto` + `contain-intrinsic-size` 给每个 turn 容器（零依赖、对框架无侵入）；④ `toolRenderSlots` / `collapseState` 按 sessionId 淘汰，会话关闭或超过 K 个 turn 时清理。
- 超越点：追平「长会话可用」基线；`content-visibility` 方案在不动内核的前提下拿到窗口化收益，是 Wexora 自绘层相对内核的增量。
- 优先级：P1 ｜ 工作量：M
- 验证：构造 200 轮 / 2000 node 的会话，用 DevTools Performance 录 30s 流式输出，测「每帧 Long Task(>50ms) 次数」与「渲染耗时 P95」；修复前后对比。内存用 `performance.memory.usedJSHeapSize` 在 1 小时长会话前后对比，确认 `toolRenderSlots.size` 不再随 callId 单调增长。
- 风险与依赖：收窄订阅依赖框架 snapshot 的引用稳定性，需要实测「仅内容更新」时不会漏重算（原注释就是踩过这个坑）。

### U-7 自研交付物卡片以 `priority: -1` 抢占了官方 `turn-tail`，官方每轮操作条（含分支 fork）整体消失

- 类型：A 追平（能力回退）
- 现状（证据）：
  - `src/features/chat/deliverable-card.tsx:105-116` —— 注册 `conversation.chat.node` 的 `key: 'turn-tail'`、`priority: -1`。
  - 官方同 key 的注册是 `priority` 缺省（0）：`node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js:9815-9829`。
  - slot 选举规则是「每个 cell 只取优先级最低的一个」：`node_modules/@deepseek-ai/dsh-client-ui-slots/lib/index.js:167-194`（`entriesOfSlot` 的注释与实现），渲染侧 `dsh-client-ui-renderer/lib/client.js:799-802` 只渲染这一个获胜条目。
  - 官方 `TurnTailNodeView` 渲染的正是每轮操作条：`client.js:9737-9751` 的 `MessageIconActions`（复制 / 时钟 hover 显示 `runMs`+`ttftMs`+`tokensPerSecond` / `onBranch: () => forkAt(closing.finalNode.seq)`）。
  - 后端有 `session.forkAt` / `session.fork`（`server/src/methods.ts:693`、`:708`），前端 grep `fork|branch` 在 `src/` 下**零调用**。
  - 无产出文件时 `DeliverableCard` 返回 `null`（`deliverable-card.tsx:67`），该 cell 渲染为空。
- 问题：Wexora 用交付物卡片替换了官方 turn-tail，代价是官方每轮操作条（复制、用时、TTFT/tok-s、**分支**）全部不可达；而交付物本身官方也有（`dsh-client-ui-deliverables` 累积改写工具的 `locations` 到 Turn data，见 `.../ui-conversation/README.zh.md:47`），Wexora 因为后端不发该字段才自研了 `produced.ts` 的扫描方案。净结果是「自研补了一块，同时遮掉了官方一整块」。
- 目标形态：不要抢 `turn-tail` 座位。改为在 `conversation.chat.turnTail`（chain 类型，`client.js:9820-9823` 声明）里注册交付物行——chain 是「每个 entry 都参与选举」，不会遮蔽官方；或者把交付物卡片挂到 `conversation.chat.assistant-actions`（list 类型，`client.js:9824-9827`）。同时把 `session.forkAt` 接到某个可达入口（如命令面板「从本轮分叉」）。
- 超越点：追平 DSH 官方的每轮操作条与分叉能力；交付物行本身可保留自研（因为后端不发 Turn data），但必须以 chain/list 形式叠加而不是遮蔽。
- 优先级：P1 ｜ 工作量：M
- 验证：一轮对话结束后，结论下方应同时出现「交付物卡片」与官方操作条（复制 / 时钟 hover 显示用时与 tok/s / 分支按钮）；点分支应调用 `session.forkAt` 并打开子会话。
- 风险与依赖：`conversation.chat.turnTail` 是 chain，需要确认 `ui-deliverables` 是否已占用该 chain 的同一名额（`README.zh.md:47` 说它拥有产物行）；若冲突需按 `order` 排序。

### U-8 多窗口：`mainWindow` 单例被覆盖，第一个窗口失去托盘 / 通知 / 更新广播 / 后端就绪

- 类型：A 追平（状态一致性）
- 现状（证据）：
  - `shell/src/main.ts:1012` —— `mainWindow = new BrowserWindow({...})`，全局单例。
  - `shell/src/main.ts:1467-1471` —— `wexora:open-window` 直接 `createWindow(id)`，新窗口覆盖 `mainWindow`。
  - `shell/src/main.ts:1249-1251` —— `mainWindow.on('closed', () => { mainWindow = null })`：关掉第二个窗口后 `mainWindow` 变 null，第一个窗口不会被重新认领。
  - 受影响的面：`main.ts:1302`（`notifyBackendReady` 只发给 `mainWindow`）、`main.ts:1286`（`setSplashStatus`）、`main.ts:1265-1270`（托盘点击 `showMainWindow()` 只认 `mainWindow`）、`updater.ts:50-57`（`broadcast()` 只发给模块内单个 `window`）、`main.ts:1365-1371`（`wexora:minimize` / `toggle-maximize` / `close` 都作用在 `mainWindow`）。
- 问题：开第二个窗口后，第一个窗口：托盘点击/通知点击不会聚焦它；更新状态推送不到它；「后端就绪」不会通知它（若它比后端晚启动，启动页只能靠 25s 兜底摘掉，`ChatDomain.tsx:114`）；标题栏的 IPC 最小化/最大化/关闭会作用到**另一个**窗口。
- 目标形态：把 `mainWindow` 换成 `Set<BrowserWindow>`（或 `Map<number, BrowserWindow>`），广播遍历全部窗口；`closed` 时从集合移除；托盘/通知/全局快捷键聚焦「最后一个活跃窗口」；`wexora:*` 窗口控制 IPC 用 `event.sender` 定位来源窗口而不是全局变量。
- 超越点：追平 DSH 桌面版的多窗口语义（`docs/GAP-ANALYSIS-...md` P3-11 已列为完成项，但实现是单例覆盖）。
- 优先级：P1 ｜ 工作量：M
- 验证：开两个窗口，关掉第二个 → 点托盘能聚焦第一个；第一个窗口点标题栏最小化只最小化它自己；触发一次更新检查，两个窗口都收到 `wexora:update-state`。
- 风险与依赖：`updater.ts` 的 `window` 变量与 `initUpdater(win, ...)` 签名要一起改；`before-quit` 的回收逻辑（`main.ts:1602-1636`）要按窗口数判断。

### U-9 IPC 校验缺失：`open-path` 任意路径、`setWindowOpenHandler` 任意 URL

- 类型：A 追平（安全基线）
- 现状（证据）：
  - `shell/src/main.ts:1433-1436` —— `wexora:open-path` 只做 `typeof target === 'string'` 与空串检查，随后 `shell.openPath(target)`；preload 侧 `preload.ts:107-108` 原样暴露 `openPath(target: string)`。
  - `shell/src/main.ts:1238-1241` —— `setWindowOpenHandler` 对**任意** url 调 `shell.openExternal(url)` 后 deny；没有 scheme 白名单。
  - `shell/src/main.ts:1242-1247` —— `will-navigate` 只放行 `devUrl` 与 `http://127.0.0.1:<localPort>/`，其余 `preventDefault()` + `openExternal`。
  - 调用点：`src/features/preview/BrowserTab.tsx:317-327` 把用户输入的 `file://` URL 转成路径后交给 `bridge.openPath`；`FilePreview.tsx:213` / `:689` 把预览路径交给 `openExternally`。
- 问题：渲染进程（或任何在渲染进程里执行的脚本）可以用 `openPath('C:\\Windows\\System32\\cmd.exe')` 直接启动任意可执行文件；`setWindowOpenHandler` 对 `file://` / `javascript:` 等伪协议同样放行给 `shell.openExternal`（Windows 上是 ShellExecute）。这两条都是「渲染进程 → 主机」的能力放大，与 U-1/U-3 叠加后没有剩余边界。
- 目标形态：`open-path` 限定为「工作区根 / 数据目录 / 用户显式选择过的路径」下的路径（复用后端 `workspaceFiles.*` 已有的路径校验），并在主进程侧做一次 `path.resolve` + 前缀检查；`setWindowOpenHandler` 只放行 `http:` / `https:` / `mailto:`，其余协议直接 deny 并记 warn。
- 超越点：追平 Electron 安全指南的「导航与外部协议白名单」基线。
- 优先级：P1 ｜ 工作量：S
- 验证：从渲染进程调用 `window.wexora.openPath('C:\\Windows\\System32\\cmd.exe')` 应返回 false 并记 warn；`window.open('file:///C:/Windows/win.ini')` 不应触发系统程序。
- 风险与依赖：`BrowserTab` 的「用系统打开」对 `file://` 的合法用途会被收窄，需要改成走后端 RPC（`browser.open` 已有 scheme 校验的前例可参考 `server/src/methods.ts:545`）。

### U-10 dev-only HMR 客户端未按环境剔除，生产环境每 ~3s 重连 `/plugins/events`

- 类型：A 追平（工程/噪声）
- 现状（证据）：
  - `src/client/bootstrap.tsx:210-214` —— `CLIENT_PLUGINS` 里无条件包含 `@deepseek-ai/dsh-client-hmr`，没有 `import.meta.env.DEV` 之类的守卫；`src/` 全仓 grep `import.meta.env` **零命中**。
  - `node_modules/@deepseek-ai/dsh-client-hmr/lib/client.js:71` —— `apply()` 里 `new EventSource('/plugins/events')`。
  - `shell/src/main.ts:748-774` —— `serveStatic` 只处理 `/`、`/static/*`、`/brand/logo.png`，其余一律 SPA 回退到 `index.html`（200 + `text/html`）。
  - `src/features/chat/README.md:46-49` —— 文档声称 hmr「由 `src/client/bootstrap.tsx` 的 `CLIENT_PLUGINS` 在 **dev 下**注册」，与代码不符。
- 问题：生产构建里 HMR 客户端照常 `apply()`，向 `/plugins/events` 发 SSE；静态服务把它回退成 `index.html`（`text/html`），EventSource 判定失败并按浏览器默认退避**无限重连**。表现是：每次启动后本地静态服务每 ~3s 收到一条无效请求，日志被刷屏，且 `dsh-client-hmr` 的 bundle 体积进了生产包。
- 目标形态：`CLIENT_PLUGINS` 用 `import.meta.env.DEV` 过滤 hmr（Vite 会在生产构建里静态消除该分支）；或在壳的 `serveStatic` 里对 `/plugins/events` 返回 404 而不是 SPA 回退（纵深）。
- 超越点：追平「dev-only 代码不进生产包」的工程基线。
- 优先级：P1 ｜ 工作量：S
- 验证：`npm run build:web` 后 grep 产物中是否还有 `dsh-client-hmr` / `/plugins/events`；启动打包版，用 `WEXORA_DEBUG_CONSOLE=1` 或直接看静态服务日志，确认没有周期性 `/plugins/events` 请求。
- 风险与依赖：`dev:web` 依赖 hmr 做客户端热更新，过滤条件必须只作用于生产构建。

### U-11 命令面板：无方向键导航、死命令「关于」、缺「检查更新」、无法深链到 agent 的 15 个 tab

- 类型：A 追平（可发现性）
- 现状（证据）：
  - `src/features/chat/command-palette.tsx:298-312` —— 输入框 `onKeyDown` 只处理 `Enter`，且永远执行 `filteredCommands[0]` / `filteredFiles[0]`；没有 `ArrowUp` / `ArrowDown`、没有 activeIndex 状态、没有 `role="listbox"` / `aria-activedescendant`。列表项是普通 `<button>`（`:373-399`、`:404-435`）。
  - `src/features/chat/command-palette.tsx:180` —— `{ id: 'about', ..., run: () => shellCommand('about') }`；`preload.ts:75` 的 `command` 联合类型是 `'settings' | 'reload' | 'restart' | 'check-update'`（**没有 `about`**），`main.ts:1488-1509` 的 `runShellCommand` 也没有 `about` 分支 → 该命令静默无操作。
  - `preload.ts:75` 与 `shell/src/menu.ts:44-46` 都有 `check-update`，但命令面板**没有**「检查更新」条目。
  - `src/features/chat/command-palette.tsx:47-51` —— `PAGES` 只有 3 条（agent / bots / mcp-skills）；`src/features/pages/store.ts:12` 的 `PageId` 也只有这 3 个，`openPage(id: PageId)`（`:55`）无法携带 tab 参数 → 输入「权限」「审计」到不了 `AgentSection` 的对应标签页（`docs/GAP-ANALYSIS-...md` P3-6 的验收标准「Ctrl+K 输入『权限』能直达权限页」未达成）。
  - `src/features/chat/command-palette.tsx:432` —— 会话搜索结果的主标题渲染 `hit.sessionId`；后端 `server/src/services/sessions.ts:638` 的返回形状是 `{ sessionId, snippet }`，**没有 title 字段** → 用户看到的是一串 UUID。
- 问题：键盘用户只能用 Enter 执行「第一条匹配」，无法选择；「关于」是死命令；最常用的「检查更新」在面板里找不到；agent 的 15 个标签页（`AgentSection.tsx`）没有任何深链入口；会话搜索结果是 UUID 列表，可发现性接近零。
- 目标形态：加 activeIndex + 上下键 + `role="listbox"`/`aria-activedescendant`；`about` 要么在 `preload.ts` 与 `runShellCommand` 里补上，要么从面板移除；补「检查更新」条目；`openPage` 增加可选 `tab` 参数（`AgentSection` 暴露受控 tab），面板里把 15 个 tab 作为「导航」组的子项；`session.search` 返回 `title`，面板主标题用 title、副标题用 snippet。
- 超越点：追平 VS Code 式命令面板的键盘模型与可发现性。

### U-12 右栏：无拖拽分屏/排序、`secondaryId` 悬空、预览标签复用不更新 sessionId、标签条嵌套按钮

- 类型：B 超越（形态）+ A 追平（缺陷）
- 现状（证据）：
  - `src/features/preview/right-panel-store.ts:175-190` —— `toggleSplit()` 要求 `tabs.length >= 2`，次栏自动取「第一个非主栏标签」；没有拖拽分屏，也没有选择次栏的 UI（`setSecondaryTab` 存在但只在 `:193-200` 定义，`RightPanel.tsx` 里没有调用点）。
  - `src/features/preview/right-panel-store.ts:342-352` —— `closeTab()` 关掉标签后**没有清理 `secondaryId`**；`RightPanel.tsx:156-163` 用 `state.tabs.find(tab => tab.id === state.secondaryId) ?? null` 渲染次栏，传 `null` 给 `renderTabBody`，而 `RightPanel.tsx:171` 对 `null` 的兜底是渲染 `<GuideTab />` → 关掉次栏标签后，分屏的右半边显示「开始」指南页。
  - `src/features/preview/right-panel-store.ts:254-270` —— `openPreviewTab()` 命中同 path 的已有标签时只 `activate(existing)`，**不更新 `existing.sessionId`**；对照 `openFilesTab`（`:226-237`）与 `openTerminalTab`（`:273-284`）都会更新。跨会话点同一个相对路径时，预览会用旧会话的 cwd 解析。
  - `src/features/preview/RightPanel.tsx:80-105` —— 标签条是 `<button role="tab">` 内部嵌套 `<span role="button" aria-label="关闭">`：交互内容嵌在按钮里（无效 HTML），且内层 span 不可聚焦 → 关闭标签只能鼠标点。
  - 拖拽：全仓 `draggable` / `dataTransfer` 只出现在 bots 域（`BotFoldersPanel.tsx:120-134`、`BotsSidebarSection.tsx:265-268`、`:451-455`），右栏零拖拽。
- 问题：分屏是「按钮 + 自动选次栏」，不是用户可控的拖拽分屏；关掉次栏标签后分屏右半边变成指南页（明显的状态错乱）；跨会话复用预览标签会解析错路径；关闭标签对键盘用户不可达。
- 目标形态：`closeTab` 里若 `secondaryId === id` 则清空 `secondaryId` 并退出分屏（或改选下一个标签）；`openPreviewTab` 命中时更新 `sessionId`；标签条改成 `role="tablist"` + 独立可聚焦的关闭按钮（或 `tabIndex` + `onKeyDown`）；分屏支持「把标签拖到右半边」与「拖拽排序」（复用 bots 域已有的 HTML5 DnD 手法）。
- 超越点：在 0.1.1 内核上自研了 0.2.3 才有的右侧面板（六类标签 + 分屏 + 停靠宽度持久化，`RightPanel.tsx:198-263`），这是 B 类形态优势；但交互质量（拖拽、状态清理）还没跟上形态。

### U-13 终端：不随会话切换重连（注释与实现不符）、无 `addon-fit`、授权检测靠中文字符串匹配

- 类型：A 追平（交互边界）
- 现状（证据）：
  - `src/features/preview/TerminalTab.tsx:182-185` —— 注释写「会话切换时重连（工作区变了）」，实现只有 `sessionIdRef.current = sessionId`，**没有调用 `connect()`**；而 `connect()` 是在 `ws.onopen` 时用 `sessionIdRef.current` 发 `{type:'open'}`（`:69`）。
  - `src/features/preview/TerminalTab.tsx:134-163` —— 只 `new Terminal({...})` + `term.open(host)`，没有 `@xterm/addon-fit`；`onResize` 只是把 xterm 的尺寸转发给后端，容器尺寸变化不会触发 xterm 重算行列。
  - `src/features/preview/TerminalTab.tsx:110` —— `setNeedsApproval(text.includes('授权') || text.includes('审批'))`：靠后端错误文案里的中文字符串决定是否显示「授权并运行」按钮。
  - 对照：`package.json:178` 只装了 `@xterm/xterm`，没有 `@xterm/addon-fit`。
- 问题：切换会话后终端仍挂在旧会话的 pty/cwd 上（注释承诺的行为没实现）；拖动右栏宽度、切分屏、切全屏后终端网格不重排（出现换行错乱或大片空白）；后端错误文案一旦改成英文（或 i18n 切换），授权按钮永不出现，终端永久卡死——正是 `:108-110` 注释里说已修掉的那个 bug 的残留形态。
- 目标形态：会话变化时 `connect(shellRef.current)` 重连；引入 `@xterm/addon-fit` 并在 `ResizeObserver` 上 `fit()`；授权检测改为后端在 `error` 帧里带结构化 `code`（如 `needs-approval`），前端按 code 判断。
- 超越点：追平「真 PTY 终端」的交互基线（`node-pty` + xterm 的形态本身已是 0.1.1 内核之外的增量）。

### U-14 无统一 store：13 处独立轮询 + 4 处 DOM 注入定时器

- 类型：A 追平（工程）
- 现状（证据）：
  - 轮询：`src/features/chat/session-tabs.tsx:85`（`session.list` 每 5s）、`src/features/chat/chrome-components.tsx:65`（`session.contextUsage` + `usage.summary` 每 5s）、`src/features/bots/BotHomePanel.tsx:95-98`（5s）、`BotWorkersPanel.tsx:42-44`（5s）、`BotRoomView.tsx:69-71`（3s）、`BotsSidebarSection.tsx:183-185`（8s）、`BotAutomationsPanel.tsx:55-57`（10s）、`BotsPage.tsx:196`（4s）。
  - 常驻 DOM 补丁：`src/features/sidebar-nav/SidebarNav.tsx:195-204`（`MutationObserver` + `setInterval(ensure, 1500)`）、`src/features/chat/PreviewBadge.tsx:24-33`（同构）、`src/features/bots/client.tsx:128`（`setInterval(ensure, 1500)`）、`shell/src/brand.ts:46-79`（注入 `!important` CSS + `[class*="turnErrorRow"]` 子串选择器）。
  - 选择器依赖框架 CSS module 的语义片段：`SidebarNav.tsx:167`（`[class*="regionArea"]`）、`:185`（`[class*="sidebar"]`）、`:134`（`[class*="headerHidden"]`）、`src/features/pages/PageHost.tsx:44-45`（`[class*="overlayLayer"]` / `[class*="centerCol"]`）。
- 问题：会话状态没有单一事实源，每个组件各自轮询 → 同时打开右栏 + 智能体页 + 机器人页时是 6~8 条并发轮询循环，RPC 压力与电池消耗都随打开的面板数线性增长。DOM 注入层靠 class 子串定位框架节点，框架升级改哈希即静默失效；`SidebarNav.tsx:211-212` 甚至用**本地化文案**「新建会话」作为点击判据，切换到英文 locale 后该逻辑永不触发（页面不会自动关闭）。
- 目标形态：把会话/面板/布局状态收敛到一个 store（`useSyncExternalStore` + 单一事件订阅），轮询改为订阅 mux 上的 `session/queue` / `host/session-added` / `host/session-status` 帧（后端已有 `eventBus.publish('mux', ...)`，`sessions.ts:1292`）；DOM 注入层改为框架 slot 注册（`SidebarNav` 的入口本可以走 `sidebar.panellist`，`PreviewBadge` 的隐藏可以走 locale 覆盖或 CSS 变量）。
- 超越点：追平「单一状态源 + 事件驱动」的工程基线；收敛后新增面板的边际成本从「再加一条轮询」降为「再加一个 selector」。

### U-15 i18n 覆盖不全：4 个 `locales.ts` 之外仍有 764 行硬编码中文

- 类型：A 追平（工程/可发现性）
- 现状（证据）：
  - 存在 i18n 的域：`src/features/agent/locales.ts`（944 行）、`src/features/bots/locales.ts`（522 行）、`src/features/mcp-skills/locales.ts`（296 行）、`src/features/models/locales.ts`（110 行），合计 1872 行。
  - 没有 `locales.ts` 的域：`chat/`、`preview/`、`sidebar-nav/`、`topbar/`、`onboarding/`、`pages/`、`plugins/`、`layout/`。
  - 统计：`src/**/*.tsx`（排除 `locales.ts`）共 23573 行，其中**非注释且含中文**的行 764 行。
  - 高频界面全是硬编码：`src/features/preview/right-panel-store.ts:211`（`'开始'`）、`:234`（`'工作区文件'`）、`:248`（`'交付物'`）、`:281`（`'终端'`）、`:295`（`'浏览器'`）、`:307`（`'更多工具'`）；`src/features/preview/RightPanel.tsx:109-152`（`'分屏'`/`'全屏'`/`'收起'`/`'关闭'`）；`src/features/chat/process-group.tsx:357`（`'思考'`）、`:705-709`（`'正在处理 · N 项'` / `'已完成 · N 项'`）、`:744`（`'进度'`）；`src/features/chat/command-palette.tsx:20`（`group: '导航' | '会话' | '应用'`）与 `:78-181` 的全部命令文案；`src/features/sidebar-nav/SidebarNav.tsx:52-54`（`'智能体'`/`'机器人'`/`'MCP 与技能'`）。
  - 框架侧的 locale 机制是 `ctx.locale.register(ns, locale, dict)`，`process-group.tsx:864` 注册时声明 `locale: 'conversation'`，即复用框架命名空间——Wexora 自己加的文案并没有进任何字典。
- 问题：切换英文后，右栏、过程组、命令面板、侧栏入口仍是中文，与已 i18n 的 agent/bots/mcp-skills 页混排，出现「半中半英」。`SidebarNav.tsx:211-212` 还把中文文案当逻辑判据（见 U-14）。
- 目标形态：为 `chat` / `preview` / `sidebar-nav` / `topbar` 建 `locales.ts` 并注册自有命名空间（如 `wexora-chat`），把 764 行里的用户可见文案迁进字典；`SidebarNav` 的「新建会话」判据改为框架的稳定属性/选择器而不是文案。
- 超越点：追平 DSH 官方全量 locale 覆盖（官方包每个域都有 `README.i18n.yaml` 与中英字典）。

### U-16 死代码与未声明依赖：`ansi.ts` 零调用、`jszip` / `dsh-token-meter` 未声明、工具名白名单硬编码

- 类型：A 追平（工程）
- 现状（证据）：
  - `src/features/preview/ansi.ts:87` 的 `ansiToHtml` 全仓 grep **零调用**（129 行自研 ANSI→HTML 渲染器，已被 `TerminalTab.tsx:12` 的 xterm.js 取代）。
  - `src/features/preview/FilePreview.tsx:638` —— `const JSZip = (await import('jszip')).default`；`package.json` 依赖里**没有 jszip**，它只是 `exceljs` / `docx-preview` / `mammoth` / `pptx-preview` 的传递依赖。
  - `@deepseek-ai/dsh-token-meter` 在 `node_modules` 里存在（`0.1.1-rc.2`，`dsh-base` 的依赖），但 `package.json` 未声明；官方会话包直接 `import ... from '@deepseek-ai/dsh-token-meter/client'`（`client.js:2974` 的 `useProjection("tokenUsage")` 依赖它）。
  - `src/features/chat/process-group.tsx:260-274` —— `DISPLAY_TOOL_NAMES` 是 12 条硬编码映射（`run_command→bash` 等），未命中就回退 `GenericToolCard`（原始 JSON / 整段 diff）。MCP 工具、子智能体工具、自定义工具的名字都不在表里。
  - `src/client/bootstrap.tsx:230-265` 的 `bootWexoraClient` 与 `src/features/chat/module-system.ts:44` 的 `/plugins/<id>/client.js` 引导图 URL 在壳里没有对应路由（`main.ts:748-774` 会 SPA 回退成 `index.html`）；`boot.ts:84-86` 的 `loadBundle` 直接 `throw`，所以这条路径目前是「装饰性」的。
- 问题：`jszip` 与 `dsh-token-meter` 是「用了但没声明」的传递依赖，一次干净安装或上游改依赖树就会让 zip 预览 / 官方统计行静默失效。`ansi.ts` 是纯死代码。工具名白名单让 MCP/自定义工具的卡片退化成原始 JSON，与 U-5 的「过程可见性」目标直接冲突。
- 目标形态：删掉 `ansi.ts`；把 `jszip`、`dsh-token-meter` 写进 `package.json`；把 `DISPLAY_TOOL_NAMES` 改成「按工具能力的声明式映射」（工具注册时声明 `variant`，或按参数键名启发式判断 `path`/`command`/`query`），让 MCP 工具也能落到 read/edit/search/web 变体。
- 超越点：追平「依赖显式声明 + 工具卡片不退化」的工程基线；声明式映射是 Wexora 自绘层相对内核的增量（内核的 `TOOL_VARIANTS` 只认固定几个名字，`process-group.tsx:256-259` 已注明）。


---

## 11. 工程化 / 测试 / 发布 / 性能

### 领域结论

1. **验证体系是"三套并行、互不引用"的散装结构**：`server/tests`（11 个 vitest 文件 / 110 个测试，纯函数层）+ `server/scripts/verify-*.mjs`（64 个脚本式集成测试，真实断言）+ `e2e/run.mjs`（12 个用例）。三者没有统一入口：`verify:all`（`package.json:78`）、`server:verify`（`package.json:35`）、`e2e`（`package.json:52`）**在整个仓库里没有任何调用点**（CI、hooks、打包脚本全都不引用）。64 个 verify 脚本里只有 10 个进 CI，34 个连 `package.json` 都没挂。
2. **CI 门禁覆盖不足且顺序串行**：`.github/workflows/ci.yml` 跑 `npm run check` + `docs:check` + `test:coverage` + 10 个 verify 脚本 + P0–P6 + `build:web` + `bench:startup`，但 **`release:gate`、`sca`、`e2e`、前端 `tsc`、`verify:dist --smoke` 全都不跑**；单 job 串行、`timeout-minutes: 20`。
3. **前端类型检查是最大的门禁盲区**：`npm run check`（`package.json:51`）只跑 `tsc -p server/tsconfig.json`，根 `tsconfig.json` 在 CI 里从没被调用过；而 `src/features/chat/ambient.d.ts:12-30` 用 `export = any` 通配声明**主动遮蔽**了 `@deepseek-ai/dsh-client-ui-primitives` / `slots` 的真实类型（这两个包在 `package.json` 里且自带 45 / 4 个 `.d.ts`）。实证：删掉这三条声明后 `npx tsc -p tsconfig.json --noEmit` 报 **17 个真实错误**，其中包含 `FilePreview.tsx` 10 处 `<P.StateDot size={18} />` 缺少必填 `state` 属性（运行时 `data-state` 落空，状态点无颜色）。
4. **RPC 契约没有单一来源校验**：`src/features/agent/api-namespaces.ts:4-6` 自称"唯一事实来源，与后端事实源严格一致"，但 `check-protocol-compat.mjs` 只做「命名规范 + 总数 ≥ 100 + 重复注册」三项，**不校验前端契约表里的 wire 方法是否在后端注册**；前端 1500+ 行 UI 的调用正确性没有任何自动化保障。
5. **发布链缺"最后一道闸"**：`release:gate --strict` 与 `sca` 只存在于 `package.json:54-55`，`build-exe.ps1` 与 `release.yml` 都不调用；`verify-dist` 在 CI/发布里也没加 `--smoke`，即"干净机器上新建会话 + 一次工具调用"这条验收标准（`docs/GAP-ANALYSIS-...md:1056`）在流水线上从未被执行。
6. **性能门禁形同虚设**：`bench-startup.mjs` 的基线是硬编码 3000ms（`:30`），实测中位数 **434ms**——有 7 倍余量，只有崩掉才会红；且它设的 `WEXORA_SKIP_MARKET_WARMUP`（`:102`）在全仓库**没有任何读取点**，注释声称"关掉市场预热"与事实不符。没有历史趋势、没有产物体积预算。
7. **打包链路存在真实的正确性缺陷**：`collect-server-deps.mjs` 的闭包收集只跟根 `node_modules`，不处理嵌套依赖——`@deepseek-ai/dsh-skill-filesystem` 需要 `chokidar@5.0.0`（嵌套），根是 `4.0.3`，收集结果里这两个嵌套包**不可见**（我按脚本逻辑复算：lockfile 167 个 dsh 包，收 401 个包，未收的正好是这 2 个嵌套项）；而 `npm run pack` / `npm run dist` 根本不调 `collect:server`，只有 `build-exe.ps1` 调。
8. **供应链策略自相矛盾**：89 个 dsh 直接依赖里 77 个用 `^`、12 个精确；`.npmrc:5` 又是 `legacy-peer-deps=true`（关掉 npm 的 peer 解析），意味着"版本全部由 package.json 显式钉死"这句话只对 12 个成立；`package-lock.json` 当前处于 modified 状态；全仓**没有 eslint / 依赖机器人配置**，但代码里已有 3 处 `eslint-disable` 注释。

---

### 优化点

### E-1 把 `release:gate --strict` 与 `sca` 接进真实发布链（现在只存在于 package.json）

- 类型：**A 追平**（追平 DSH 官方工程实践里"发布前门禁必须由流水线强制执行"这一条；Wexora 写了门禁但没接线）
- 现状（证据）：
  - `package.json:55` `"release:gate": "node scripts/release-gate.mjs --strict"`；`package.json:54` `"sca": "node scripts/sca.mjs"`。
  - 全仓库检索 `release:gate` / `npm run sca`：**只有 `package.json` 自己**，`.github/workflows/*.yml`、`scripts/build-exe.ps1`、`.githooks/*` 均无引用。
  - `scripts/release-gate.mjs:144` `const ok = errors.length === 0 && (!strict || warnings.length === 0)` —— 门禁逻辑本身是好的，`--strict` 下连 warning 都会失败；`scripts/sca.mjs:76-79` high/critical 默认 `exit(1)`，网络不可用 `exit(2)`（`:33`）——"审计不了 ≠ 没漏洞"这条设计是对的。
  - `.github/workflows/release.yml:80-83` 只跑 `npm run check` + `npm run test`。
- 问题：门禁写得完整、结论正确，但**没有任何一条路径会执行它**。发版时 SBOM 命中 critical、或最近一次 live eval 未通过，流水线照样出包。`docs/AGENT-OPTIMIZATION-VS-DSH.md:648` 自己承认"`release:gate` 仍是本地脚本，尚未接入远程发布流水线"，但 `:884` 又把"发布门禁阻断失败 eval / critical advisory"勾成 `[x]`——文档与事实不一致。
- 目标形态：`build-exe.ps1` 在 `electron-builder` 之前插一步 `npm run release:gate`（本地出包也拦）；`release.yml` 在 `npm run test` 之后、`npm run dist:publish` 之前加 `npm run release:gate` + `npm run sca`；两者失败即终止。`release:gate` 需要的 `server/data/preset-governance.json`、`server/data/sbom/*.json`、`server/data/advisories.json` 由 `import-advisories.mjs` + 既有 SBOM 采集步骤在 runner 上生成；缺失时 `--strict` 直接失败（正是 `release-gate.mjs:78-79,104-105,116-117` 的既有行为），避免"没证据 = 通过"。
- 超越点：DSH 官方发布物（`node_modules/@deepseek-ai/*/package.json`）**不含 `scripts`、不含 `test/` 目录**，没有可见的发布门禁；Wexora 已经有 eval + SBOM + advisory 三层门禁的代码，缺的只是"接线"——接完后这是 DSH 官方工程实践里没有的一层。
- 优先级：**P0** ｜ 工作量：**S**
- 验证：在 `release.yml` 加一步后，本地构造 `server/data/sbom/*.json` 命中一条 high advisory，`node scripts/release-gate.mjs --strict` 必须 `exit 1`；把该步骤临时插到 `release.yml` 的 dry-run（`workflow_dispatch` + 不改 tag）验证失败会阻断 `dist:publish`。回归断言写进 `server/scripts/verify-agent-p3-release-gate.mjs`（现已 10/10，补一条"strict 下 warnings 也失败"）。
- 风险与依赖：`release:gate` 依赖 `server/dist/services/sbom.js`（`release-gate.mjs:73-75` 动态 import），所以必须先 `npm run build:server`——`ci.yml:56` 已有该步骤，`release.yml` 需要在 `npm run test` 前补一次。

### E-2 前端类型检查进 CI，并删掉遮蔽真实类型的 `export = any` 通配声明

- 类型：**A 追平**（DSH 官方包全部带 `types`/`exports.types` 条件，类型是契约的一部分；Wexora 却主动把它关掉）
- 现状（证据）：
  - `package.json:51` `"check": "node scripts/check-layer-boundary.mjs && node scripts/check-protocol-compat.mjs && node scripts/check-closure.mjs && tsc -p server/tsconfig.json --noEmit"` —— 只有 server。
  - `.github/workflows/ci.yml:31-32` 调 `npm run check`；`.github/workflows/cross-platform.yml:43-44` 同样。**根 `tsconfig.json` 在 CI 中零调用**。
  - `src/features/chat/ambient.d.ts:12-20`：`declare module '@deepseek-ai/dsh-client-ui-slots' { const mod: any; export = mod }` 与 `...-primitives` 同构；`:23-30` `declare module '@deepseek-ai/*/client'` 同样是 `any`。文件头 `:4-6` 写"安装下列依赖之前……安装后 TypeScript 会优先命中真实类型，本文件即可删除"——但这两个包**已经在 `package.json:130-131`**。
  - 真实类型确实存在：`node_modules/@deepseek-ai/dsh-client-ui-primitives/package.json` 有 `types: lib/types/index.d.ts`，`lib/types/` 下 45 个 `.d.ts`；`dsh-client-ui-slots` 4 个。`@deepseek-ai/*/client` 那 7 个包（`dsh-client-modules/connection/runtime/locale/hmr/cordis-client-runner/ui-theme`）的 `exports['./client']` **全部带 `"types": "./lib/types/client/index.d.ts"`**。
  - 实证（我临时删除这三条声明后跑 `npx tsc -p tsconfig.json --noEmit`）：**17 个 error TS**，其中 `src/features/preview/FilePreview.tsx` 110/119/269/323/364/409/517/566/603/660 十处 `Property 'state' is missing ... but required in type '{ state: StateDotState; ... }'`；另有 `src/features/models/client.tsx:79` 的 `TranslateNS<"settings.models">` 不兼容、`src/features/pages/plugin.ts:28` / `preview/plugin.ts:69,86,101` 的 slot 注册签名不匹配。
  - 后果是真的：`node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/index.js` 里 `function StateDot({ state, size = 10, className })` 在 `state === undefined` 时走 fallback 分支，`data-state` 为 `undefined` → 状态点没有颜色。`FilePreview.tsx` 十处调用全部漏传 `state`，界面上就是"预览页状态点全部不显色"。
  - `.githooks/pre-push:33` 有 `npx tsc -p tsconfig.json --noEmit`，但钩子需要 `git config core.hooksPath .githooks` 才生效（`.githooks/pre-commit:5` 自己写明），**不是强制的**。
  - 全仓无 eslint/prettier/biome 配置，但存在 3 处 `eslint-disable`：`src/features/preview/TerminalTab.tsx:179`、`src/features/preview/BrowserTab.tsx:214`（`react-hooks/exhaustive-deps`）、`server/src/services/sheet.ts:154`（`no-new-func`）。
- 问题：`tsc` 是"类型即文档"的最后一道编译期门禁，而 Wexora 用 `any` 通配把它在前端整片关掉；CI 又不跑前端 `tsc`，于是"删掉 `any` 会炸 17 处"这件事**在任何自动化路径上都不可见**。`locales.ts:112-115` 甚至把 `ambient.d.ts` 当"只读、无法 augmentation"的既成事实来绕过——但那个文件是可改的，绕过的代价是永久失去这层保护。
- 目标形态：
  1. `package.json:51` 的 `check` 追加 `&& tsc -p tsconfig.json --noEmit && tsc -p shell/tsconfig.json --noEmit`；`ci.yml:31-32`、`cross-platform.yml:43-44` 随之覆盖（不必新增 job，只是把 `check` 做全）。
  2. 删除 `src/features/chat/ambient.d.ts:12-30` 三条声明；`js-yaml` 那节（`:36-61`）保留（`js-yaml@4.3.3` 确实不带类型，`@types/js-yaml` 未安装）。
  3. 逐条修掉 17 个 error：`FilePreview.tsx` 十处补 `state`（按语义选 `'done' | 'warning' | 'ongoing' | 'error'`，例如文件存在/缺失/读取中/失败）；`models/client.tsx:79` 对齐 `TranslateNS` 与 `ModelsTranslate` 的 key 联合；`pages/plugin.ts:28`、`preview/plugin.ts:69,86,101` 按 `SlotComponent` / `inject` 的真实签名改注册（`preview/plugin.ts:86` 缺的正是 `inject: (sessionId) => ({...})`）。
  4. 把 `react-hooks` 规则补上：装 `eslint` + `eslint-plugin-react-hooks`，只开 `rules-of-hooks` + `exhaustive-deps` 两条，`npm run lint` 进 `check`；`TerminalTab.tsx:179` / `BrowserTab.tsx:214` 的 disable 要么改成正确的依赖数组、要么在文件头写清为什么必须 disable。
- 超越点：DSH 官方发布物把 `lib/types/**/*.d.ts` 作为 `exports.types` 显式交付（`node_modules/@deepseek-ai/dsh-base/package.json:16-20`），类型是其 API 契约的一部分；Wexora 若能在 CI 里对**前端**做全量 `tsc --noEmit` 并把 dsh 真实类型接回来，就是"把上游的类型契约真正用起来"——这比 DSH 官方仓库（发布物里没有测试、没有 scripts）更进一步。
- 优先级：**P1** ｜ 工作量：**M**（17 个 error，其中 10 个是同一处模式）
- 验证：`npm run check` 在干净 checkout 上必须绿；`npx tsc -p tsconfig.json --noEmit` 输出 0 error；`FilePreview.tsx` 十处 `StateDot` 在渲染后 `data-state` 非空（可用 `e2e/run.mjs` 增一条用例：打开一个存在的文件与一个不存在的文件，断言 DOM 上 `.dot[data-state]` 分别为 `done` 与 `error`）。
- 风险与依赖：`preview/plugin.ts` 的 slot 注册签名改动会影响插件装配，需要同步跑 `verify-agent-p3-governance-ui.mjs` / `verify-mcp-skills.mjs`；`exhaustive-deps` 一旦开启可能暴露既有 effect 依赖问题，建议先只开 `rules-of-hooks`。

### E-3 给前后端 RPC 契约做单一来源校验（前端契约表 ↔ 后端注册表）

- 类型：**B 超越**
- 现状（证据）：
  - `src/features/agent/api-namespaces.ts:4-6`："这是「前端门面」与「后端 methods.ts」之间的唯一事实来源，且**与后端事实源严格一致**……任何一端改名都要同步改这里，否则调用即 `unknown-method`。" —— 靠人肉同步。
  - 后端注册是运行期 `Map`：`server/src/rpc/router.ts:12` `const routes = new Map<string, MethodHandler>()`，`:15-17` `route()` 静默 `set`（重复注册直接覆盖，无告警）。
  - `scripts/check-protocol-compat.mjs:43` 用正则 `/'([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)'\s*:/g` 扫 `server/src/methods.ts` 与 `server/src/methods/*.ts` 的**对象字面量键**；`:17` 基线 `BASELINE = 100`（`WEXORA_RPC_BASELINE` 可覆盖）；`:35-40` 有 4 个"允许的重复"。
  - `scripts/check-closure.mjs:37` 只遍历 `server/src`，`shell/src`、`src` 的裸模块 import 完全不校验。
  - 前端 `api-namespaces.ts` 只覆盖 5 个域（`plans/tasks/tools/toolPermissions/networkPolicy/memory`，`:32-88`），其余前端调用（`session.*`、`host.*`、`audit.*`、`update.status`…）散落在各 feature 文件里，没有集中表。
- 问题：正则扫描有三个可绕过的洞——(a) 用变量/展开/循环注册的 handler 完全扫不到，`methods.size` 会凭空变小，只要 ≥100 就过；(b) 前端契约表里的 wire 名如果写错（拼错、后端改名），**没有任何检查会红**，只在用户点击时 `unknown-method`；(c) 前端 1500+ 行的 `McpSkillsSection.tsx`、1432 行的 `host.ts` 里的字面量方法名不在任何门禁视野内。这正是"单一来源"缺位的典型症状。
- 目标形态：新增 `scripts/check-rpc-contract.mjs`（与既有三个 check 同构，挂进 `package.json:51` 的 `check`）：
  1. **后端侧真值**：不靠正则，改为在 `npm run build:server` 之后 import `server/dist/rpc/router.js` 的 `listRoutes()`（需给 `router.ts` 加一个 `export function listRoutes(): string[]`），得到运行时真实注册表。
  2. **前端侧真值**：解析 `src/features/agent/api-namespaces.ts` 的 `AGENT_API_NAMESPACES`（该文件是纯 `as const` 字面量，可用 TS AST 或 `import()` 求值），把 `'plan.start'` 这类 wire 名全部提出来。
  3. **断言**：契约表里每个 wire 名都必须在后端 `listRoutes()` 中；后端注册表里以 `plan./task./tool./toolPermission./networkPolicy./memory.` 开头的每个方法都必须出现在契约表里（防漏登记）。
  4. **字面量扫描兜底**：对 `src/**/*.ts(x)` 扫 `call('domain.method'` / `'/api/domain.method'` 形态的字符串，同样要求存在于后端注册表——这一步能覆盖那 1500 行 UI。
  5. 给 `router.ts:15` 的 `route()` 加"重复注册即 `console.warn` 带方法名与两次注册的 file:line"，把 `check-protocol-compat.mjs:35-40` 的 `ALLOWED_DUPLICATES` 从"人工登记"变成"运行期可见"。
  6. `check-closure.mjs:37` 的遍历范围从 `server/src` 扩到 `server/src, shell/src, src`（`src` 里 `@deepseek-ai/*` 走的是 bundle 解析，需要按 `build.files` 白名单放行）。
- 超越点：DSH 官方把 RPC 契约放在 `@deepseek-ai/dsh-client-*` 包的 `./client` 类型里（`exports` 带 `types` 条件），**类型即契约、由上游包统一交付**；Wexora 自研了 100+ 个 dsh 没有的扩展域（`plan/task/tool/toolPermission/networkPolicy/memory/bot.*`），这些契约没有上游可依赖，因此需要**自建契约门禁**——这是 DSH 官方工程实践里不存在的一层，属于"在 DSH 之上做出 DSH 做不到的保障"。
- 优先级：**P1** ｜ 工作量：**M**
- 验证：`node scripts/check-rpc-contract.mjs` 在干净 checkout 上绿；故意把 `api-namespaces.ts:35` 的 `'plan.start'` 改成 `'plan.starts'`，脚本必须 `exit 1` 并打印"契约表有、后端无"；故意删除 `methods/agentExtras.ts` 里一个 `task.*` 注册，必须报"后端有、契约表无"。回归断言写进 `server/scripts/verify-agent-p3-governance-ui.mjs`。
- 风险与依赖：`listRoutes()` 需要在 `router.ts` 加导出（改后端源码，属于既有文件的必要扩展）；`check` 目前不依赖 `build:server`，加了运行期真值后 `check` 会要求先构建——建议脚本自带"dist 不存在则 `exit 2` 并提示先 `npm run build:server`"，并在 `ci.yml:32` 前补 `npm run build:server`。

### E-4 统一三套验证体系：单一 manifest + 全量进 CI + 并行 + 防漏注册

- 类型：**A 追平**
- 现状（证据）：
  - `server/tests/` 11 个 vitest 文件、110 个测试（实跑：`11 passed (11) / Tests 110 passed`），只覆盖 8 个纯函数模块（`vitest.config.ts:21-30`）。
  - `server/scripts/` 下 **64 个 `verify-*.mjs`**，都是真实断言（如 `verify-tool-stats.mjs:36-41` 逐项 `✓/✗` + `process.exit(1)`；`verify-session-sharding.mjs:46-61` 同构；`verify.mjs:207-214` 逐方法 PASS/FAIL + 退出码），但**断言风格各自为政**：`verify-memory.mjs` / `verify-bots.mjs` / `verify-bot-items.mjs` 用 `assert`（93/64/90 处），其余用自写 `check()`/`expectOk()`，**没有共享的 harness、没有统一报告格式**。
  - 交叉比对（我按 `ci.yml` / `cross-platform.yml` / `.githooks/pre-push` / `package.json` 全量检索脚本名）：64 个里 **CI 跑 10 个、cross-platform 跑 9 个、pre-push 跑 10 个、`package.json` 提到 30 个、34 个是孤儿**（`verify-approval.mjs`、`verify-backup.mjs`、`verify-bots.mjs`、`verify-memory.mjs`、`verify-p5.mjs`…`verify-p9.mjs`、`verify-redact.mjs`、`verify-rules.mjs`、`verify-schema.mjs`、`verify-session-sharding.mjs`、`verify-subagents.mjs`、`verify-tool-stats.mjs` 等，既不进 CI 也不在 `package.json`）。
  - 三个聚合入口全是死的：`package.json:78` `verify:all`、`:35` `server:verify`、`:52` `e2e` —— 全仓库（含 CI/hooks/ps1/cjs/mjs）**零调用点**。
  - `e2e/run.mjs:227` 有完整退出码语义（`failed > 0 ? 1 : blocked > 0 ? 2 : 0`），但不在 CI；`docs/ABSORB-FROM-FASTPLAN.md:125` 说"E10 插件安装"，实际 `e2e/run.mjs` 里 E10 缺失（`:138` E09 之后直接 `:140` E11）——文档与代码漂移。
  - `CONTRIBUTING.md:113` 要求"改了后端行为，**必须**在 `server/scripts/` 下补或改对应的 verify 脚本"，但没有任何机制保证新脚本被注册。
- 问题：这不是"脚本写得差"，而是"脚本写得不错但没人跑"。64 个脚本 ≈ 1.3 万行断言，CI 只消化 10 个；34 个孤儿脚本的存在意味着**回归保护是概率性的**——取决于作者记不记得手动跑。两套体系（vitest 纯函数 / verify 集成）也缺少分工契约：`vitest.config.ts:9-11` 说"集成测试仍走 verify-*.mjs"，但反过来没有约束"纯函数不得只写在 verify 里"。
- 目标形态：
  1. **单一 manifest**：新增 `server/scripts/manifest.mjs`，导出 `[{ file, layer: 'unit'|'integration', needsServer: boolean, timeoutMs }]`，把 64 个脚本 + 11 个 vitest 文件 + `e2e/run.mjs` 全部登记。
  2. **统一 runner**：新增 `scripts/run-verify.mjs`（`npm run verify:all` 改为调它），按 `layer` 并行（`needsServer: false` 的直接跑，`true` 的共用一个 `server/dist/index.js` 实例 + 独立数据目录），输出统一 JSON 报告到 `dist/verify-report.json`，退出码 = 失败脚本数。
  3. **CI 全量**：`ci.yml:40-52` 那段手写 10 行 `node scripts/verify-*.mjs` 换成 `node scripts/run-verify.mjs`；`cross-platform.yml:49-60` 同理；超时从串行累加改为并行后可从 20 分钟降到 10 分钟以内。
  4. **防漏注册门禁**：`run-verify.mjs` 末尾断言"`server/scripts/verify-*.mjs` 的文件集合 ⊆ manifest 的 file 集合"，多一个未登记脚本即 `exit 1`——把 `CONTRIBUTING.md:113` 的"必须"变成机器强制。
  5. **分工契约**：`vitest.config.ts:21-30` 的 `include` 列表与 manifest 的 `layer: 'unit'` 对齐，避免"测试跑了但没算覆盖率"（现在 `prompt-budget.test.ts` / `subagent-caps.test.ts` 就在这种状态：测试通过但源模块不在 `coverage.include` 里，报告里看不到）。
  6. 修 `e2e/run.mjs` 与文档的漂移：补回 E10，或把 `ABSORB-FROM-FASTPLAN.md:125` 的"E10 插件安装"改成实际用例列表。
- 超越点：DSH 官方发布物**不含任何测试**（`node_modules/@deepseek-ai/dsh-base` 只有 `lib/`、`cordis.patch.yml`、`LICENSE`、`README*`；`dsh-skill-filesystem`、`dsh-scope`、`dsh-sandbox` 等同样无 `test/`、无 `scripts`），工程实践只在源码仓库里不可见。Wexora 的 64 个脚本式集成测试 + 11 个 vitest + 11 个 E2E 用例，本身已经**强于 DSH 可观测到的工程保障**；缺的是把它们组织成一条流水线——补齐后是"可见的、可复现的、防漏注册的"三层体系，这是官方仓库没有的东西。
- 优先级：**P1** ｜ 工作量：**M**
- 验证：`node scripts/run-verify.mjs --layer integration` 全绿并产出 `dist/verify-report.json`；新增一个未登记的 `server/scripts/verify-zzz.mjs`，runner 必须 `exit 1` 并点名；CI 的 `ci.yml` 该步骤耗时应低于改造前（可用 `timeout-minutes` 收紧到 12 做反向验证）。
- 风险与依赖：34 个孤儿脚本可能本身已经坏掉（长期没跑），首次全量执行预计会暴露一批失败——**这是收益而不是风险**，但需要预留修复时间；建议分两步：先接进 CI 并允许失败（`continue-on-error: true`）跑一周，再转为阻断。

### E-5 覆盖率门禁从"聚合数字"改成"逐文件 + 增量"

- 类型：**A 追平**
- 现状（证据）：
  - `vitest.config.ts:31-35` `thresholds: { lines: 80, functions: 80, branches: 70 }` —— 这是 v8 provider 的**聚合阈值**，不是逐文件。
  - 实跑 `npx vitest run --coverage`：`All files | 84.77 | 89.35 | 86.66 | 84.77` → **过线**；但同一次报告里 `contextBudget.ts 53.73%`（`110-131,135-137,148-153` 未覆盖）、`patch.ts 65.65%`（`95-96,108-109,213-281` 未覆盖）、`services` 目录函数覆盖 `78.57%` 低于 80。聚合 84.77 把这两块短板完全掩盖。
  - `vitest.config.ts:21-30` 的 `include` 只有 8 个文件；`server/tests/` 有 11 个测试文件，其中 `prompt-budget.test.ts`、`subagent-caps.test.ts` 的源模块不在统计范围内。
  - 覆盖率统计范围（8 个模块）对 `server/src` 的 100 个 service 文件来说极小；`src/`（284 个 ts/tsx）**零覆盖统计**。
- 问题：`docs/GAP-ANALYSIS-...md:927` 把 P5-1 标成 "✅ 完成 | vitest，82 个测试，行覆盖 84%"，`:983` 的验收标准是"核心模块 80%"。实际是"8 个模块聚合 84.77%，且核心模块里有 2 个不达标"。门禁数字是真的，结论是错的——这正是"覆盖率门禁掩盖短板"的标准形态。
- 目标形态：
  1. `vitest.config.ts` 增加 `coverage.all: true`（把 `include` 里未 import 的模块也计入，暴露"有源码无测试"），并加 `perFile: true` 或用 `coverage.thresholds['server/src/services/contextBudget.ts'] = { lines: 80 }` 这类**逐文件阈值**；先把 `contextBudget.ts` 补到 80（未覆盖的 `110-131,135-137,148-153` 正是预算裁剪的主分支）、`patch.ts` 补到 80（`213-281` 是 68 行未覆盖，属大块逻辑）。
  2. 把 `prompt-budget.ts`、`subagent-caps.ts` 加进 `coverage.include`（测试已经存在，只是没被统计）。
  3. 加**增量覆盖率门禁**：CI 里跑 `vitest run --coverage` 后，用 `dist/coverage/coverage-summary.json` 对比 `main` 基线，新增/修改行覆盖率下降 > 5% 即失败（可用 `@vitest/coverage-v8` 已产出的 json reporter）。
  4. 明确 `src/` 的定位：`src/features/plugins/market/sandbox.test.ts` 在 `vitest.config.ts:15` 的 `include` 里但**文件不存在**（我实测 `Test-Path` = False），说明前端单测是预留位；要么补上市场沙箱的单测，要么删掉这条 include，别留死配置。
- 超越点：DSH 官方发布物不含测试与覆盖率配置（见 E-4 证据），无从对比"逐文件阈值"；Wexora 若做到"聚合 + 逐文件 + 增量"三层门禁，是在官方实践之外的额外保障。
- 优先级：**P1** ｜ 工作量：**S**（配置 + 补两个模块的用例）
- 验证：`npx vitest run --coverage` 在 `contextBudget.ts` 未补完时必须 `exit 1` 并点名该文件；补完后必须绿；CI 中把 `coverage.include` 加进一个无测试的新模块，`coverage.all: true` 会让门禁立刻红。
- 风险与依赖：`coverage.all: true` 会让 `include` 里 8 个模块中"有源码但测试只走间接路径"的模块整体数字下降，可能一次性把门禁打到 70% 以下——建议先跑一次拿到真实基线，再定逐文件阈值，不要一步到位。

### E-6 修 `collect-server-deps` 的嵌套依赖盲区，并把 `collect:server` 接进 `pack` / `dist`

- 类型：**B 超越**
- 现状（证据）：
  - `scripts/collect-server-deps.mjs:78-94` `collect()` 只从 `ROOTS` 出发跟 `pkg.dependencies`，且 `packageJson(name)`（`:67-75`）**只读根 `node_modules/<name>/package.json`**，从不看 `node_modules/<pkg>/node_modules/<dep>`。
  - `scripts/collect-server-deps.mjs:97` `SKIP_DIRS` 不含 `node_modules`，所以 `copyDir`（`:131-154`）会把包内嵌套的 `node_modules` 整棵复制走——复制了，但**`collect()` 看不见它们**：`missing` 数组（`:87,157-159`）只记录根 `node_modules` 里找不到的包，嵌套版本错位不会进 `missing`，也不会进 `.wexora-collected.json`（`:173-176`）。
  - 实证（我按脚本逻辑复算）：lockfile 里 167 个 `node_modules/@deepseek-ai/dsh-*`，`collect()` 收集 401 个包、`missing` 为 0，**唯一没被收集的正好是 `@deepseek-ai/dsh-skill-filesystem/node_modules/chokidar`(5.0.0) 与 `.../readdirp`(5.1.1)**。而根 `node_modules` 里 `chokidar` 是 **4.0.3**、`readdirp` 是 **4.1.2**；`node_modules/@deepseek-ai/dsh-skill-filesystem/package.json` 声明 `chokidar: ^5.0.0`。
  - 后果：`server/node_modules` 是**扁平**布局，`@deepseek-ai/dsh-skill-filesystem` 从自身目录解析 `chokidar` 时，Node 会先找到 `server/node_modules/@deepseek-ai/dsh-skill-filesystem/node_modules/chokidar`（因为 `copyDir` 复制了嵌套目录，这条**侥幸正确**）；但只要将来某个包依赖的嵌套版本**没被复制**（例如 `SKIP_DIRS` 命中，或 `copyDir` 的 `entry.isSymbolicLink()` 分支 `:144-149` 静默吞掉断链），运行期就会静默落到根版本 4.0.3 上——**API 不兼容时表现为运行时 `TypeError`，而不是打包期报错**。`after-pack.cjs:119-125` 只断言 `@deepseek-ai/cordis` 存在，覆盖不到这类问题。
  - `package.json:71` `"pack:dir": "npm run collect:server && electron-builder --dir"`、`:74` `"dist": "powershell ... build-exe.ps1"`：`dist` 走 ps1（`:155` 内部调 `collect:server`），但 `pack:dir` / `pack:linux` / `pack:mac`（`:71-73`）各自拼了 `collect:server`——**三条路径三份拼接**，漏一条就出坏包。`build-exe.ps1:155` 与 `:151-153` 的 `-SkipBuild` 分支还会**直接沿用旧的 `server/node_modules`**，不做任何新鲜度校验。
  - `server/node_modules` 当前**不存在**（我实测 `Test-Path` = False），说明它完全靠打包时生成，没有任何"收集结果正确性"的常驻断言。
- 问题：依赖收集是"按包名复制"，不是"按 lockfile 解析结果复制"。npm 的嵌套布局（版本冲突时下沉）与 `collect()` 的扁平模型不匹配，导致"复制了但清单里没有"的静默盲区；同时 `collect:server` 的调用点散落三处，`-SkipBuild` 还会跳过新鲜度校验。这类问题的失败形态是"用户双击后 `Cannot find module` 或 `TypeError`"，而 `verify-dist.mjs` 的 `--smoke` 才能发现——可它默认不开（见 E-1）。
- 目标形态：
  1. **以 lockfile 为真值**：`collect-server-deps.mjs` 改为读 `package-lock.json` 的 `packages` 字段，把 `node_modules/<pkg>` 与 `node_modules/<pkg>/node_modules/<dep>` 两类 key 全部纳入 `seen`，并把"嵌套版本 ≠ 根版本"的项单独列一个 `nested` 清单写进 `.wexora-collected.json`。
  2. **复制后自检**：复制完成后，对每个 `seen` 里的包执行一次 `import.meta.resolve` / `require.resolve`（`createRequire(path.join(DEST, '<pkg>', 'package.json'))`）验证"从该包自身位置能解析到它声明的那一版依赖"；解析失败或与 lockfile 版本不符 → `exit 1` 并打印包名 + 期望版本 + 实际解析路径。这一步能把 E-1 里"静默落错版本"变成"打包期硬失败"。
  3. **单一调用点**：`package.json:71-73` 的三条 `pack:*` 与 `build-exe.ps1:155` 统一改为调 `npm run collect:server`（或把 `collect:server` 挂到 `prepack` 钩子，让 `electron-builder` 自己触发）；`-SkipBuild` 分支（`build-exe.ps1:151-153`）必须校验 `server/node_modules/.wexora-collected.json` 的 `collectedAt` 与 `package-lock.json` 的 mtime，过期就重新收集。
  4. **体积预算**：`collect-server-deps.mjs:96-128` 已经有 `SKIP_DIRS` / `SKIP_PATHS` / `SKIP_EXTS` / `SKIP_PLATFORM_DIRS` 四层裁剪（注释 `:96` 说"省几十 MB"、`:113-114` 说"能砍掉近一半"），但没有数字。在收集结束时打印 `server/node_modules` 总字节，并加 `WEXORA_SERVER_DEPS_BUDGET_MB`（默认 220）门禁，超了 `exit 1`——安装包 154MB（`docs/OPS.md:136`）的构成里这块是最大变量。
- 超越点：DSH 官方发布物把运行时依赖全部收在**单个包**的 `dependencies` 里（`node_modules/@deepseek-ai/dsh-base/package.json:41-119` 是 78 个 `^0.1.1-rc.2`），宿主直接 `npm install` 即可，**不存在"宿主自己复制依赖树"这个工程问题**。Wexora 因为要把后端塞进 `extraResources` 而必须自己做依赖收集——这是 DSH 官方工程实践里不存在的一层，做对了就是"DSH 做不到的保障"；做错了（现在的状态）会产出**用户机器上才炸**的坏包。
- 优先级：**P1** ｜ 工作量：**M**
- 验证：`node scripts/collect-server-deps.mjs` 后，`server/node_modules/.wexora-collected.json` 必须包含 `chokidar@5.0.0` 与 `readdirp@5.1.1` 的嵌套条目；`npm run pack:dir` 后跑 `node scripts/verify-dist.mjs --dir dist/win-unpacked --smoke` 必须绿（现在默认不加 `--smoke`，见 E-1）；故意把 `SKIP_DIRS` 加上 `'node_modules'` 模拟复制缺失，自检必须 `exit 1` 而不是静默通过。
- 风险与依赖：以 lockfile 为真值后，收集范围可能比现在大（现在收 401 个，lockfile 里 `packages` 条目远多于此，但大部分是 devDependency），需要按 `dev: true` / `optional` 过滤，否则体积会暴涨；建议先输出"按 lockfile 应收 N 个、实收 M 个"的 diff 再上线。

### E-7 启动性能门禁：换掉 3000ms 硬编码基线，补端到端与产物体积

- 类型：**A 追平**
- 现状（证据）：
  - `scripts/bench-startup.mjs:29-31` `BASELINE_MS = Number(process.env.WEXORA_STARTUP_BASELINE_MS ?? getArg('--baseline', 3000))` —— 硬编码 3000ms。
  - 实跑 `node scripts/bench-startup.mjs --runs 3`：`456 / 434 / 434`，中位数 **434ms**。基线是实际的 **6.9 倍**——只有启动退化到 7 倍才会红，等于没有门禁。
  - `scripts/bench-startup.mjs:102` 设 `WEXORA_SKIP_MARKET_WARMUP: '1'`，注释 `:101` 说"市场预热会拖慢启动，基线测的是「能用」的时间，关掉它"；但全仓库检索 `WEXORA_SKIP_MARKET_WARMUP` **只有这一处**（`server/src` 零命中），而 `server/src/index.ts:4158` 是 `setTimeout(() => warmMarketCache(), 800).unref()`——预热本来就在 `listen` 之后异步跑，**根本不在启动路径上**。所以这个环境变量是死代码，注释描述了一个不存在的机制。
  - `scripts/bench-startup.mjs:94` 固定用 `server/scripts/.bench-startup-data` 作为数据目录且**每次运行不清理**：第 1 次是冷启动（建库、写默认 settings），第 2/3 次是热启动（文件已存在）。中位数取的是"热启动"，与用户首次安装后的体验不是同一件事；`--runs 3` 取中位数（`:126-127`）在样本只有 3 个且前冷后热时，中位数必然落在热启动值上。
  - `.github/workflows/ci.yml:69-72` 跑 `bench:startup`，注释 `:68` 说"基线 3000ms，超过即失败"；`docs/GAP-ANALYSIS-...md:933` 把 P5-7 标成 "✅ 完成 | `scripts/bench-startup.mjs` + 启动分段日志"，`:1038` 的验收是"冷启动到可交互 < 3s"——**3s 是产品目标，被直接当成了回归基线**。
  - 只测后端：`server/src/services/startupProfile.ts:9` 明说"只测服务端；Electron 壳的阶段由 `shell/src/main.ts` 单独打日志"；`shell/src/main.ts` 的壳阶段只有 `console.log`，没有结构化输出，也没有任何阈值。用户感知的"启动到可交互"= 进程启动 + 后端 ready + 前端 bundle 加载 + 首屏渲染，**端到端从未被测量**。
  - 前端产物：`npx vite build` 实测 **154 个 chunk、合计 9.7 MB（未压缩）**，最大 `web/assets/index-CSlrorys.js` 1,243.85 kB（gzip 347.85 kB）、`pptx-preview.es-Dsx8Pova.js` 1,255.26 kB；`vite.config.ts:39` 把告警阈值抬到 `chunkSizeWarningLimit: 1200`，构建输出里仍有超限告警。`web/` 由壳的本地静态服务提供（`vite.config.ts:8-11`），154 次请求走的是本地 HTTP，但 Electron 渲染进程的冷启动解析成本真实存在。
  - 产物体积：`docs/OPS.md:136` 记"安装包 154MB"，但没有任何体积预算或趋势记录。
- 问题：三个层次都缺——(a) 后端基线是产品目标而非实测基线，7 倍余量不构成门禁；(b) 端到端（含壳与首屏）没有测量，用户实际感知的启动时间不在任何数字里；(c) 没有体积预算，依赖收集/前端拆包的回归只会体现在用户下载时间上。
- 目标形态：
  1. **基线入库**：把实测 p50 写成 `bench/startup-baseline.json`（`{ p50Ms, runs, at, commit }`），`bench-startup.mjs` 改为 `--baseline-file` 默认读它，判定改成 `median > baseline.p50Ms * 1.25` → `exit 1`（25% 是给 CI runner 噪声留的余量）；`WEXORA_STARTUP_BASELINE_MS` 保留为覆盖项但不再是默认值。
  2. **冷热分离**：`runOnce()` 增加 `cold` 参数——冷启动用 `fs.rmSync(dataDir, { recursive: true, force: true })` 清掉数据目录；`--runs 5` 里至少 1 次冷启动，报告里分别给"冷 p50 / 热 p50"，两者各自对基线。
  3. **端到端测量**：`shell/src/main.ts` 里给 `app.whenReady` / `BrowserWindow.ready-to-show` / 渲染进程 `performance.mark('wexora:first-paint')` 打结构化日志（一行 JSON，带 `stage` 与 `atMs`），新增 `scripts/bench-e2e-startup.mjs`：起 `electron .`（或 `dist/win-unpacked/Wexora.exe`）→ 等 `first-paint` → 停 → 输出"进程启动 / 后端 ready / 首屏"三段耗时；CI 的 `package-smoke` job（`ci.yml:74-106`，本来就要跑 `npm run pack`）加一步跑它，与后端基线一起入库。
  4. **修掉死开关**：删掉 `bench-startup.mjs:101-102` 的 `WEXORA_SKIP_MARKET_WARMUP`（或真的在 `index.ts:4158` 前判断它，让注释成真）；在 `index.ts:4158` 改成 `if (process.env.WEXORA_SKIP_MARKET_WARMUP !== '1') setTimeout(...)` 更诚实。
  5. **体积预算**：`scripts/verify-dist.mjs` 增加 `--budget` 参数，读 `bench/dist-budget.json`，对 `dist/win-unpacked` 总字节与 `resources/server/node_modules` 字节分别断言；超预算 `exit 1`。前端加 `build.chunkSizeWarningLimit` 的**硬门禁**：`vite.config.ts:39` 改为由环境变量控制，CI 里设成 900，让 1.24MB 的 `index-*.js` 直接红。
- 超越点：DSH 官方发布物里没有启动性能的任何痕迹（无 bench 脚本、无 baseline 文件、README 只描述能力），`dsh-base` 的 `cordis.patch.yml` 里 78 个插件行的装配顺序就是它的全部"启动工程"。Wexora 已经有 `startupProfiler`（`server/src/services/startupProfile.ts:31-57`，分段 + `slow` 标记 + `host.startupProfile` RPC 暴露给设置页）——**这是 DSH 官方工程实践里没有的**；把基线从"产品目标"改成"实测趋势 + 端到端 + 体积预算"，是把这个已有能力变成真正的门禁。

### E-8 构建可增量 + `dev` 真的热更后端（`predev` 只构建一次）

- 类型：**A 追平**
- 现状（证据）：
  - `package.json:29` `"predev": "npm run build:server"`、`:30` `"dev": "concurrently -k -n web,server,shell \"npm:dev:web\" \"npm:dev:server\" \"npm:dev:shell\""`；`:34` `"dev:server": "node scripts/run-wexora-server.mjs"`；`:62` `"build:server": "tsc -p server/tsconfig.json"`。
  - `scripts/run-wexora-server.mjs` 全文（88 行）**没有 `watch`**：`:59` `spawn(process.execPath, [DIST], ...)` 起的是编译产物，`:85` `proc.on('exit', ...)` 只做退出转发。整个 `scripts/` 目录检索 `watch` 零命中。
  - `CONTRIBUTING.md:28-32`："`npm run dev` 会并行起三件事：前端（Vite，热更新）/ **后端（`server/` 的 TypeScript，`tsc --watch`）** / 桌面壳"。**承诺的 `tsc --watch` 不存在**——`dev:server` 只 `node dist/index.js`，改后端必须手动 `npm run build:server` 再重启。
  - `server/tsconfig.json` 没有 `incremental` / `composite` / `tsBuildInfoFile`；`shell/tsconfig.json` 同样。`package.json:61` `"build": "npm run build:server && npm run build:web && npm run build:shell"` 是**全量串行**；`vite.config.ts:38` `emptyOutDir: true` 每次清空 `web/`（实测 154 个 chunk 全量重出，`vite build` 单次 ~20s）。
  - `tsconfig.node.json:11-13` 反而配了 `composite: true` + `emitDeclarationOnly` + `outDir: node_modules/.tmp/tsconfig.node`，但**没有任何脚本调用它**（`tsconfig.json:19` 只是 `references`，而 `tsc -p tsconfig.json --noEmit` 不会构建引用项目）——一个从未生效的配置。
  - `package.json:64` `"build:shell": "tsc -p shell/tsconfig.json && node -e \"require('fs').copyFileSync('shell/package.json','shell/dist/package.json')\""` —— 用内联 `node -e` 做文件复制，不可增量、无缓存。
- 问题：`dev` 是开发者每天用几十次的入口，后端改一行就要手动重建 + 重启；`build` 三段全量串行且无增量缓存，`tsc` 对 3978 行的 `server/src/index.ts` + 100 个 service 文件每次都是全量类型检查。这些是纯效率损失，且 `CONTRIBUTING.md` 的描述与事实不符，会误导新贡献者。
- 目标形态：
  1. `dev:server` 改为 `tsc -p server/tsconfig.json --watch --preserveWatchOutput` 与 `node --watch server/dist/index.js` 并行（用 `concurrently` 再嵌一层，或直接 `npm run dev:server:tsc` + `npm run dev:server:run`）；后端源码变更 → 重新编译 → 进程自动重启。
  2. `server/tsconfig.json` / `shell/tsconfig.json` 加 `"incremental": true` + `"tsBuildInfoFile": "node_modules/.tmp/tsconfig.server.tsbuildinfo"`；`build:server` / `build:shell` 变成增量。CI 里 `npm ci` 后第一次仍全量，但本地迭代从"全量 3978 行"降到"改动文件"。
  3. `vite build` 保留 `emptyOutDir`（正确性优先），但把 `chunkSizeWarningLimit` 与拆包策略一起优化（见 E-7 第 5 点），减少 154 个 chunk 的请求数。
  4. 删掉或真正接上 `tsconfig.node.json`：要么 `build:web` 前跑 `tsc -p tsconfig.node.json`（让 `vite.config.ts` 也受类型检查），要么删掉这个文件与 `tsconfig.json:19` 的 `references`。
  5. 修 `CONTRIBUTING.md:28-32` 与事实对齐（改完之后它才是真的）。
- 超越点：DSH 官方发布物不含 `scripts`，其 `cordis.patch.yml` 的插件装配是运行期行为，没有"开发期热更"这一层可对比；Wexora 的三段式构建 + 自研后端是它自己的工程负担，把 `dev` 做成真热更、`build` 做成增量，是在官方实践之外的开发者体验投入。

### E-9 依赖钉版策略统一 + 依赖更新自动化（现在 77/89 用 `^` 且 lockfile 处于漂移态）

- 类型：**A 追平**
- 现状（证据）：
  - `package.json:84-192` 共 107 个直接依赖：`^` 88 个、精确 19 个、`~` 0 个；其中 89 个 `@deepseek-ai/dsh-*` 里 **77 个用 `^0.1.1-rc.2`、12 个精确 `0.1.1-rc.2`**（精确的是 `client-connection/hmr/locale/modules/runtime/ui-agent-preset/ui-settings-general/ui-settings-models/ui-theme/client-web/cordis-client-runner/invariants`）。
  - 另有 6 个 dsh 包**跨版本线**：`dsh-client-ui-brand-official ^0.1.0-rc.8`、`dsh-client-ui-directory-picker-browse/native ^0.0.1-rc.3`、`dsh-client-ui-goal ^0.0.1-rc.1`、`dsh-client-ui-trajectory ^0.0.1-rc.1`、`dsh-client-ui-workflow-run ^0.0.1-rc.2`（`package.json:105,110-112,134,136`）。lockfile 里实际解析到 8 个非 `0.1.1-rc.2` 的 dsh 条目（含 2 个嵌套 `chokidar@5.0.0` / `readdirp@5.1.1`）。
  - `.npmrc:5` `legacy-peer-deps=true`，`:1-4` 的注释说"版本全部由 package.json 显式钉死"——但对 77 个 `^` 包来说，`npm install`（不带 lockfile）会拉到 `0.1.1-rc.3` 之类的新版本，`legacy-peer-deps` 又关掉了 peer 冲突检测，两者叠加意味着**版本漂移不会有任何提示**。
  - `package-lock.json` 当前 `git status` 显示 **modified**（`git diff --stat`：2 insertions / 2 deletions），即仓库里提交的 lockfile 与本地 `node_modules` 已经不一致。
  - `.github/` 下只有 4 个 workflow，**没有 `dependabot.yml` / `renovate.json`**；`docs/GAP-ANALYSIS-...md:933` 把 P5-1 标完成，但依赖更新策略不在任何文档里。
  - `scripts/check-docs.mjs:79-83` 收集所有 dsh 版本做文档一致性校验，但**只校验"文档声明的版本必须在 package.json 里存在"**（`:92`），不校验 package.json 内部是否统一——6 个跨版本线的包能一直存在而无人察觉。
  - `scripts/check-closure.mjs:17-20` 只校验"裸模块在根 package.json 里"，不校验版本是否与 lockfile 一致。
- 问题：`^` + `legacy-peer-deps` + 无依赖机器人 = 升级完全靠人肉。`0.1.1-rc.2` 是 rc 版本，DSH 上游一旦发 `0.1.1-rc.3`（且 rc 之间常有破坏性变更），任何一次 `npm install` 都可能静默升级 77 个包。`.npmrc` 的注释描述的意图（"显式钉死"）与 `package.json` 的实际写法（77 个 `^`）**互相矛盾**。
- 目标形态：
  1. **统一钉版**：把 89 个 dsh 依赖全部改成精确版本 `0.1.1-rc.2`（与 `@deepseek-ai/cordis` 4.0.1、`schemastery` 3.18.1、`react` 18.3.1 的既有做法一致）；新增 `scripts/check-pinning.mjs` 挂进 `npm run check`，断言"`@deepseek-ai/dsh-*` 的版本号必须形如 `^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$`（无 `^`/`~`）"。
  2. **版本线一致性**：同一份 `check-pinning.mjs` 额外断言"所有 dsh 包的主版本线一致"，把 6 个跨线包列为**显式豁免清单**（与 `check-protocol-compat.mjs:35-40` 的 `ALLOWED_DUPLICATES` 同构），新增豁免必须写理由。
  3. **lockfile 同步门禁**：CI 加一步 `npm ci --dry-run` 或在 `check` 里跑 `git diff --exit-code package-lock.json`（在 `npm ci` 之后），lockfile 漂移即失败。
  4. **依赖机器人**：加 `.github/dependabot.yml`，`npm` 生态设为 `versioning-strategy: lockfile-only` + `open-pull-requests-limit: 5`，PR 触发既有 CI（含 E-1 的 `sca`），让升级走"机器人 PR → 全量门禁 → 合并"而不是手滑。
  5. **`legacy-peer-deps` 的退出路径**：`.npmrc:1-4` 说明它是因为 `cordis-plugin-include` 要 `cordis ~4.2.0` 而 DSH 在跑 4.0.1。把这个冲突写成一个可验证的断言（`npm ls @deepseek-ai/cordis` 必须只有 4.0.1），等上游对齐后删掉 `legacy-peer-deps`，让 npm 的 peer 解析重新生效。
- 超越点：DSH 官方发布物**全部使用 `^0.1.1-rc.2` 范围**（`node_modules/@deepseek-ai/dsh-base/package.json:41-119` 的 78 个依赖无一例外），它把版本决策交给宿主——所以"钉死版本"这件事上 Wexora 本可以比上游更严；现在的 `^` 混用是**把自己的优势让掉了**。补齐钉版 + 机器人 + lockfile 门禁后，才是"比 DSH 官方更可控"。

### E-10 补 CHANGELOG 与灰度/回滚路径（现在发版无变更记录、更新失败无退路）

- 类型：**A 追平**
- 现状（证据）：
  - 全仓库（排除 `node_modules`）**没有任何 `CHANGELOG*` 文件**（我实测检索结果为空）；而 `.gitee/PULL_REQUEST_TEMPLATE.zh-CN.md:28` 要求"文档（README / CHANGELOG）已同步"——**清单项指向一个不存在的文件**。
  - `package.json:3` `"version": "0.1.1"`；版本号在 5 处独立维护：`package.json:3`、`server/package.json:3`（`0.1.0`，**与根不一致**）、`server/src/methods.ts:89` `export const HOST_VERSION = '0.1.0'`、`package.json:274` portable `artifactName` 用 `${version}`、`.github/workflows/release.yml:73-78` 校验 tag 与根 `package.json` 一致（**不校验 `server/package.json` 与 `HOST_VERSION`**）。
  - `shell/src/updater.ts:137-139` `autoDownload = false` / `autoInstallOnAppQuit = false` / `allowPrerelease = false`；`:211` `autoUpdater.quitAndInstall(false, true)`；`:172-174` 唯一的错误处理是 `setState({ phase: 'error', error: friendlyError(error) })`。**没有版本回滚、没有启动失败计数、没有"新版本起不来就退回上一版"的任何机制**。
  - `docs/OPS.md:98-107` 描述发版流程（改版本号 → 打 tag → workflow 校验 → 打包 → 正式发布），`:104` 说"应用启动 60s 自动检查"，但 `shell/src/updater.ts` 里**没有 60s 定时器**（只有 `ipcMain.handle('wexora:update-check')` 与 `checkForUpdates()` 导出）——文档描述的自动检查在壳代码里找不到对应实现。
  - `package.json:263` `"verifyUpdateCodeSignature": false`，`docs/OPS.md:140-145` 明确解释这是刻意的（自签证书 `CN=Wexora` 不在受信任根，publisher 校验会拒绝），只校验 `latest.yml` 的 sha512。**这是已闭环的决策，不再列为优化点**；但要注意：`sha512` 校验的是"下载内容 = latest.yml 里写的"，**不校验"latest.yml 本身来自可信方"**——在 GitHub Releases 被攻破或仓库被误导链接的场景下，没有任何签名层能拦住。真正的加固是买受信任 OV/EV 证书后恢复 publisher 校验（`docs/OPS.md:145` 已写明路径），属于**已识别、待资源**，不算遗漏。
  - `release.yml:110-113` 用 `gh api repos/.../releases/generate-notes` 生成发行说明——**这是 GitHub 自动生成的 commit 列表，不是 CHANGELOG**，且 `:112` 对 `-(alpha|beta|rc)` 打 `--prerelease`，而 `updater.ts:139` `allowPrerelease = false`，两者一致（rc 不会被自动推送），但意味着 rc 阶段用户拿不到更新，只能手动下载。
- 问题：(a) 无 CHANGELOG → 用户和贡献者无法知道两个版本之间改了什么，PR 模板的检查项形同虚设；(b) 版本号 3 处不一致（`server/package.json:3` = `0.1.0`、`methods.ts:89` `HOST_VERSION = '0.1.0'` vs 根 `0.1.1`），而 `verify-dist.mjs:122-133` 只校验根 `package.json` 与 asar 内清单一致，**校验不到 `HOST_VERSION`**；(c) 更新链路只有"失败显示错误"，没有回滚，一个坏版本推上去用户就只能手动重装。
- 目标形态：
  1. **CHANGELOG**：新增 `CHANGELOG.md`（Keep a Changelog 格式，`[Unreleased]` + 按版本的 `Added/Changed/Fixed/Security`），`release.yml` 在 `generate-notes` 之前把 `CHANGELOG.md` 的对应版本段落作为 `--notes`（`:110-111`），生成失败再回落到自动 notes；`check-docs.mjs` 增加一条断言"`CHANGELOG.md` 必须存在且包含 `package.json` 的当前版本号"（与 `:71-102` 的版本一致性检查同构）。
  2. **版本单一来源**：`server/src/methods.ts:89` 的 `HOST_VERSION` 改为从根 `package.json` 读取（`import pkg from '../../package.json' with { type: 'json' }` 或构建期注入），`server/package.json:3` 改为 `"version": "0.0.0-private"` 或直接删掉 version 字段（它是 `private: true`，不需要版本）；`check-protocol-compat.mjs` 或新增的 `check-version.mjs` 断言三处一致。
  3. **回滚**：`shell/src/updater.ts` 增加"安装前记录当前版本到 `<userData>/update-history.json`"；`shell/src/main.ts` 启动时若检测到"同一版本连续 N 次在 60s 内崩溃"（可复用 `server/src/services/crash.ts` 的 `crashes.jsonl` 或壳侧计数），弹出"回滚到上一版安装包"的提示并给出下载链接（`latest.yml` 里保留上一版条目，或引导到 Releases 页）。这是**兜底**，不是自动回滚——自动回滚需要维护多版本安装包，成本高。
  4. **修文档漂移**：`docs/OPS.md:104` 的"应用启动 60s 自动检查"要么在 `shell/src/main.ts` 里补 `setTimeout(() => void checkForUpdates(), 60_000).unref()`（与 `index.ts:4158` 的市场预热同构），要么把文档改成"仅手动检查"。
- 超越点：DSH 官方发布物不含 CHANGELOG、不含版本校验、不含更新器（`node_modules/@deepseek-ai/*` 里没有任何 `updater` 包），其分发是 npm 包；Wexora 作为桌面应用需要自己承担"版本一致性 + 更新失败兜底"，这是官方实践里不存在的一层。做到"CHANGELOG 驱动发行说明 + 三处版本号单一来源 + 坏版本有退路"，比上游 npm 分发模式更完整。

### E-11 `npm run check` 缺 lint，且 3 处 `eslint-disable` 无对应配置

- 类型：**A 追平**
- 现状（证据）：
  - `package.json:51` `check` = 三个 `.mjs` + `tsc -p server`，**无 lint**；`package.json:193-208` 的 `devDependencies` 里没有 `eslint` / `eslint-plugin-react-hooks` / `prettier` / `biome`；仓库根无 `.eslintrc*` / `eslint.config.*` / `.prettierrc*`（我实测检索为空）。
  - 代码里已有 3 处 disable 注释：`src/features/preview/TerminalTab.tsx:179` `// eslint-disable-next-line react-hooks/exhaustive-deps`、`src/features/preview/BrowserTab.tsx:214` 同、`server/src/services/sheet.ts:154` `// eslint-disable-next-line no-new-func`。
  - 全仓 `any` 用量：284 个 ts/tsx 文件里 `: any` 38 处、`as any|as unknown as` 70 处（`src/features/chat/process-group.tsx` 一个文件就占 10+ 处，`:59,86,93-99,191-192,397,458,562,573,609-610,682`）。`@ts-ignore|@ts-expect-error|@ts-nocheck` **0 处**（这点是好的）。
  - 手写 `.d.ts` 4 个：`server/src/types/js-yaml.d.ts`（`load(...args: any[]): any`）、`server/src/types/semver.d.ts`（6 个函数签名，**未覆盖 `semver.diff` / `coerce` / `rcompare` 等**）、`src/types/mammoth.d.ts`（`convertToHtml` 子集）、`src/features/chat/ambient.d.ts`（见 E-2）。我核对过：`js-yaml@4.3.3` / `semver@6.3.2` / `mammoth@1.13.1` 的 `package.json` **都没有 `types`/`typings` 字段**，`@types/js-yaml` / `@types/semver` **未安装**——所以这些 `.d.ts` 是必要的，不是掩盖；真正掩盖类型的是 `ambient.d.ts` 的 `export = any`（E-2）。
- 问题：`react-hooks/exhaustive-deps` 的 disable 注释存在，但**没有任何配置去执行这条规则**——注释变成了纯粹的噪声（读者会以为有 lint 在跑）。`no-new-func` 同理（`sheet.ts:154` 用 `new Function` 做表格公式求值，这是有意识的选择，但没有配置说明"这里是允许的例外"）。缺少 lint 意味着：hook 依赖漏写、未使用变量、`any` 扩散这类问题**只有 `tsc` 能抓到一部分**（`tsc` 不查 hook 依赖、不查未使用变量）。
- 目标形态：
  1. 装 `eslint@^9` + `typescript-eslint` + `eslint-plugin-react-hooks`，用 flat config `eslint.config.js`，**只开最小规则集**：`react-hooks/rules-of-hooks`（error）、`react-hooks/exhaustive-deps`（warn）、`@typescript-eslint/no-unused-vars`（warn）、`@typescript-eslint/no-explicit-any`（warn，带 `ignoreRestSiblings`）。
  2. `package.json` 加 `"lint": "eslint src server/src shell/src --max-warnings=0"`，并进 `check`（`:51`）。`no-explicit-any` 先设为 warn 并允许存量，新增的 `any` 由 `--max-warnings` 控制——但这样会把 38+70 处存量全报出来，建议改为 `no-explicit-any: off` + 一个"any 计数不得增长"的脚本（读 `git diff` 新增行里的 `: any` 数量）。
  3. 处理 3 处 disable：`TerminalTab.tsx:179` / `BrowserTab.tsx:214` 要么补全依赖数组（如果 effect 里的值是稳定引用），要么在 disable 注释里写明"为什么这个依赖必须省略"（现在注释什么都没说）；`sheet.ts:154` 的 `no-new-func` 保留但补一行理由（"表格公式求值需要动态作用域，`new Function` 是唯一可行路径，输入来自用户工作簿"）。
  4. `process-group.tsx` 的 10+ 处 `any` 是 `useSession` 泛型缺失导致的（`:86` `useSession: (selector: (snapshot: any) => any, eq?: ...) => any` 是手写声明而非真实类型），与 E-2 一并治理。
- 超越点：DSH 官方发布物**不含 lint 配置、不含测试、不含 scripts**（`node_modules/@deepseek-ai/dsh-base/package.json` 无 `scripts` 字段），其代码风格约束完全不可见；Wexora 的 `check` 已经有分层边界 / 协议兼容 / 依赖闭包三道**自研**门禁（DSH 官方没有），补上 lint 后是"四道自研门禁"，仍强于上游可观测的工程实践。

### E-12 `docs/OPS.md` / `CONTRIBUTING.md` / `SECURITY.md` 与代码的三处事实不符

- 类型：**A 追平**
- 现状（证据）：
  - `CONTRIBUTING.md:28-32` 说 `npm run dev` 的后端是 "`server/` 的 TypeScript，`tsc --watch`"；实际 `package.json:34` `dev:server` = `node scripts/run-wexora-server.mjs`，而 `scripts/run-wexora-server.mjs` 全文无 `watch`（`:59` 起编译产物、`:85` 只转发退出码），`scripts/` 目录检索 `watch` 零命中。
  - `docs/OPS.md:104` "应用启动 60s 自动检查，或在「设置 → 系统 → 版本更新」手动检查"；`shell/src/updater.ts` 里没有 60s 定时器（只有 `:179` 的 IPC handler 与 `:221` 的 `checkForUpdates()` 导出），`shell/src/main.ts:1463` 只说"实现见 ./updater.ts"。
  - `SECURITY.md:68` "后端依赖在 `server/package.json`，前端在根 `package.json`"；实际 `server/package.json` **只有 `devDependencies`**（`:15-18`：`@types/node`、`typescript`），全部 89 个 dsh 运行时依赖都在**根** `package.json:84-192`。`package.json:239-241` 把 `server/package.json` 打进 `extraResources`，所以这个文件会进用户的安装目录——写错依赖位置会误导安全审计者去看一个没有依赖的文件。
  - `CONTRIBUTING.md:93-99` 说"`verify.mjs`、`verify-shapes.mjs` 要先起服务"，但没说怎么起；`package.json:35` 的 `server:verify` 与 `verify:all`（`:78`）都是死入口（见 E-4）。
  - `docs/GAP-ANALYSIS-...md:927` 记 "82 个测试"，实测 **110 个**；`:978` 说 verify 脚本"42 个"，实测 **64 个**；`:1033` 说"12 个 E2E 用例"，`e2e/run.mjs` 实际 **11 个**（E01–E09、E11、E12，E10 缺失）。
  - `docs/ABSORB-FROM-FASTPLAN.md:125` 说"`e2e/run.mjs` 从 8 个用例扩到 12 个：新增 E09 工具循环、**E10 插件安装**、E11 备份、E12 更新状态"；`e2e/run.mjs:138` 是 E09，`:140` 直接跳到 E11——**E10 不存在**。
  - `scripts/check-docs.mjs:11-14` 的检查范围是"仓库根的 .md + docs/ 下的 .md"，`:30` 跳过 `node_modules`/`dist`/`.git`/点开头目录，`:41` 只校验相对路径链接，`:85` 只校验显式声明的"客户端栈：dsh X.Y.Z"。所以**上述事实性漂移一条都查不出来**——它能查"链接指向的文件存在吗"，查不出"文档说 A、代码是 B"。
- 问题：`check-docs.mjs` 是好的（`:64-68` 死链失败、`:98-102` 版本不一致失败），但它的断言面太窄：三处最影响贡献者判断的漂移（dev 是否热更、更新是否自动、后端依赖在哪）恰好都不在它的检查范围内。`SECURITY.md:68` 那条尤其危险——安全审计者会按它去 `server/package.json` 找依赖，然后得出"后端没有第三方依赖"的错误结论。
- 目标形态：
  1. 逐条修正上述 6 处（`CONTRIBUTING.md:28-32` 改成"`dev:server` 起编译产物，改后端需 `npm run build:server`，或直接 `npm run dev:server:watch`"；`OPS.md:104` 按 E-10 第 4 点改成手动或补上定时器；`SECURITY.md:68` 改成"后端依赖在**根** `package.json`（打包时由 `collect-server-deps.mjs` 收进 `resources/server/node_modules`），`server/package.json` 只含构建期 devDependencies"；`GAP-ANALYSIS:927/978/1033` 与 `ABSORB:125` 的数字改成实测值）。
  2. 扩展 `check-docs.mjs`，加三条**可机器判定**的断言（与 `:71-102` 的版本一致性同构，都是"文档里的数字/事实 ↔ 代码真值"）：
     - **测试计数**：正则抓 `docs/*.md` 与 `CONTRIBUTING.md` 里的"`N` 个测试" / "`N` 个 verify 脚本" / "`N` 个 E2E 用例"，与 `server/tests/*.test.ts` 文件数、`server/scripts/verify-*.mjs` 文件数、`e2e/run.mjs` 里 `test('E` 的出现次数比对（后两者用 `readdirSync` 与正则即可，不需要跑测试）。
     - **依赖位置**：断言 `SECURITY.md` 里不出现"`server/package.json` 的依赖"这类表述——更可靠的做法是反向断言：`server/package.json` 的 `dependencies` 键必须为空（现在确实为空），若将来有人往里加运行时依赖，说明依赖布局变了，文档必须同步。
     - **E2E 用例编号连续性**：`e2e/run.mjs` 里 `test('E(\d+)'` 的编号必须连续无缺口——这一条能直接抓住 E10 缺失这类问题。
  3. 把 `CONTRIBUTING.md:93-99` 的"要先起服务"补成可复制命令（`npm run build:server && node server/dist/index.js &` 然后 `node server/scripts/verify.mjs http://127.0.0.1:8000`）。
- 超越点：DSH 官方发布物**不含任何文档校验**（`node_modules/@deepseek-ai/dsh-base` 只有 `README.md` / `README.zh.md` / `README.i18n.yaml` / `LICENSE`，无 docs 检查脚本）；Wexora 的 `check-docs.mjs` 已经在做"文档 ↔ 代码"的一致性校验（`check-docs.mjs:71-102` 的版本断言是 DSH 官方没有的），把断言面从"链接 + 版本"扩到"计数 + 布局 + 编号连续性"，是把这个已有优势用足。

---


---

## 12. DSH 内核未接线能力（追平清单）

### 领域结论

- **未依赖包总数：80**（`node_modules/@deepseek-ai` 173 个 − `package.json` 声明 93 个）。其中 `cosmokit` / `cordis-plugin-timer` / `cordis-plugin-hmr` / `node-addon-landlock-run` 是 cordis 与 Linux 沙箱的传递依赖，非能力包。
- **有实际价值的能力簇：22 个**（49 行去重合并后；其中「不值得/已闭环」22 行、「追平」21 行、「可超越」3 行、「观察项」2 行、另 1 行为核心 seam 重写说明）。
- **「完全缺失、内核有」的能力：7 个** —— Windows 写沙箱（G-1）、spill（G-2）、工具超时（G-4）、读前写护栏（G-5）、跨会话全文检索（G-7）、`TOOL_TIMEOUT` 统一预算（G-4 同族）、`dsh-shell-env` / `dsh-tool-str-replace-editor` / `dsh-repeat-tool-reminder` / `dsh-tool-ralph` / `dsh-invariants` / Code Mode 等模型面工具（表 §2 第 9/10/13/32/44/45 行）。
- **内核实现是半成品、Wexora 接线+改造可反超的：3 个** —— 会话投影注册表（G-6）、跨会话全文检索（G-7）、compaction 可回放化（表第 19 行）；另 plan mode（表第 28 行）已自研更强，无需改造。
- **Wexora 已自研且强于内核的：3 个** —— plan mode（硬拒 vs 软引导）、`todo_write`（阶段/依赖/节点类型）、`web` 工具面之外的固定 DAG 工作流（不执行模型任意 JS）。

### 最值得接线的 Top 5

| 排名 | 能力 | 一句话理由 |
|---|---|---|
| 1 | **Windows 写入沙箱（ACL 受限令牌）** | 内核有 OS 级写限制，Wexora 只有 Job Object（杀进程树）+ TS 派发层判断；`shell/sandbox-helper/src/main.rs:5-12` 自己写明「受限令牌需要特权，桌面应用不能要求管理员」。**这是唯一一条内核明显更强、且 Wexora 自己承认没做到的**。 |
| 2 | **工具结果 spill（落盘 + 取回指引）** | Wexora 现在是「截断 + 告诉模型调大参数」（`tools/registry.ts:2226`），大输出**永久丢失**；内核是「落盘 + 给路径让模型自己 read/grep」。全仓 grep `spill` = 0 命中。 |
| 3 | **LLM 请求级重试（`EMPTY_RESPONSE` 等）** | Wexora 只在 HTTP 层重试 2 次、只认状态码（`llm/executor.ts:125-126`）；内核按错误分类重试 5 次且含 `EMPTY_RESPONSE`。空响应在 Wexora 只在 agent loop 补一次（`sessions.ts:2286`），provider 层无重试。 |
| 4 | **工具调用超时强制（`TOOL_TIMEOUT`）** | 内核用 `tools/execute` 包装层 + `exec.signal` 给声明了 `timeoutMs` 的工具设硬截止；Wexora 全仓无 `TOOL_TIMEOUT`，靠各工具自己 `max_output_bytes` / 外部 `timeoutMs` 参数，**无统一预算、无结构化超时码**。 |
| 5 | **读前写 / 新鲜度护栏（observation policy）** | 内核有 `FS_NOT_OBSERVED` + 版本守卫，防「盲写覆盖」；Wexora 只有可选的 `expected_hash` / `expected_mtime`（`tools/registry.ts:1816-1817`），**模型不传就无保护**。 |

### 一句话总结「追平 vs 超越」

Wexora 在**产品面**（Agent 预设、MCP/技能市场、Bots、工作流 DAG、多租户、审计、备份、Office 产出）已明显超过 DSH 官方客户端；但在**执行内核的「可靠性与安全」层**（沙箱、spill、重试、超时、写护栏）系统性落后于内核默认配置。**用户要的「超越」应从这 5 条开始** —— 因为内核自己默认全开，而 Wexora 默认全关。

---

### 未接线能力总清单

> 优先级：P0 = 安全/正确性硬缺口；P1 = 可靠性显著差距；P2 = 体验/规模；P3 = 观察项。
> 工作量：S ≤ 3 人日；M 3–10 人日；L > 10 人日（含测试与打包）。
> 证据列格式：`DSH: 包内路径` / `WEX: 文件:行号`。

| # | DSH 包 | 能力 | Wexora 现状（自研实现 / 完全缺失） | 判定 | 优先级 | 工作量 | 证据 |
|---|---|---|---|---|---|---|---|
| 1 | `dsh-sandbox-windows-acl` | Windows ACL 受限令牌写入沙箱（`enforcement: 'partial'`） | **完全缺失**：只有 Job Object（杀进程树），无写限制；`read-only` 只在 TS 派发层拒绝 | 追平 | P0 | L | DSH: `dsh-sandbox-windows-acl/README.zh.md`（「把调用者令牌复制为 `WRITE_RESTRICTED` 受限令牌」）；WEX: `shell/sandbox-helper/src/main.rs:5-12`、`server/src/sandbox/helper.ts:26-31` |
| 2 | `dsh-fs-sandbox` | `ctx.fs` 写/编辑按调用模式围栏（read-only 拒写、workspace-write 限根） | **自研且等价**：`resolveWithin()` + `assertWriteAllowed()` 在工具层围栏；模式三档齐备 | 不值得（已闭环） | — | — | DSH: `dsh-fs-sandbox/README.zh.md`；WEX: `server/src/tools/registry.ts:1826-1830`、`server/src/services/toolPermissions.ts:918-935` |
| 3 | `dsh-sandbox-policy` | 沙箱策略单一归属（mode + workspaceRoot 解析） | **自研且等价**：`trustPolicy.resolvePolicy()` + `getSessionAccessMode()` 是单一归属 | 不值得（已闭环） | — | — | DSH: `dsh-sandbox-policy/README.zh.md`；WEX: `server/src/services/trustPolicy.ts:79-100`、`toolPermissions.ts:976-985` |
| 4 | `dsh-sandbox-local` | 多平台 runner 探测（bwrap / Seatbelt / ACL），失败即拒 | **自研但更弱**：仅 Windows Job Object，且找不到 helper 就**静默回退普通 spawn**（非 fail-closed） | 追平 | P0 | L | DSH: `dsh-sandbox-local/README.zh.md`（「执行绝不会静默回退为不受限制」）；WEX: `server/src/sandbox/helper.ts:9-11`、`tools/registry.ts:514-525` |
| 5 | `dsh-pwsh-sandbox` / `dsh-bash-sandbox` | 沙箱消费型 shell 执行器（每条命令盖 mode 事实） | **自研但更弱**：`sandboxArgvFor()` 只把 shell 翻成 argv 给 Job Object helper，**不覆盖文件/网络** | 追平 | P0 | M | DSH: `dsh-pwsh-sandbox/README.zh.md`；WEX: `server/src/utils/shell.ts:62-78` |
| 6 | `dsh-spill-policy` + `dsh-spill-local` | 超大纯文本工具结果落盘，换成 head/tail 预览 + 取回指引 | **完全缺失**（全仓 `spill` 0 命中）；现在是「截断 + 提示调大 `max_output_bytes`」 | 追平 | P0 | M | DSH: `dsh-spill-policy/lib/types/index.d.ts`（`maxInlineBytes` 超限即 spill）；WEX: `server/src/tools/registry.ts:2223-2226` |
| 7 | `dsh-llm-retry` | 按 provider 错误分类的 agent 轮次级重试（含 `EMPTY_RESPONSE`，5 次、500ms→10s） | **部分自研且更弱**：HTTP 层 2 次、只认状态码；空响应在 loop 层补一次 | 追平 | P1 | M | DSH: `dsh-llm-retry/README.zh.md`（`EMPTY_RESPONSE`/`RATE_LIMIT`/`SERVER`/`TIMEOUT`/`TRANSPORT`）；WEX: `server/src/llm/executor.ts:125-126,734-772`、`sessions.ts:2286` |
| 8 | `dsh-tool-call-timeout-policy` | `tools/execute` 包装层 + `exec.signal` 硬截止 → `TOOL_TIMEOUT` | **完全缺失**（全仓无 `TOOL_TIMEOUT`）；各工具自建 `max_output_bytes` / `timeoutMs` | 追平 | P1 | S | DSH: `dsh-tool-call-timeout-policy/lib/types/index.d.ts`（`export declare const TOOL_TIMEOUT = "TOOL_TIMEOUT"`）；WEX: `server/src/tools/registry.ts:146,2210` |
| 9 | `dsh-repeat-tool-reminder` | 连续同名同参工具调用提醒（阈值 `[3,5,8]`，仅建议不否决） | **完全缺失**（`repeatReminder`/`连续重复` 0 命中） | 追平 | P1 | S | DSH: `dsh-repeat-tool-reminder/lib/types/index.d.ts`（`thresholds?: number[]`）；WEX: 全仓 grep 无对应物 |
| 10 | `dsh-tool-ralph` | 模型可调用的前台 Ralph 循环（每轮全新子 agent + 有界交接） | **完全缺失**（`ralph` 0 命中）；只有固定 DAG 工作流 | 追平 | P1 | M | DSH: `dsh-tool-ralph/lib/types/index.d.ts`（`ralph({objective, maxRounds?})`，`maxRounds` 默认 256）；WEX: `server/src/workflow/engine.ts:1-11` |
| 11 | `dsh-fs-observation-policy` | 读前写 + 版本守卫，未观察即 `FS_NOT_OBSERVED` | **完全缺失**（`FS_NOT_OBSERVED`/read-before-edit 0 命中）；只有可选 `expected_hash` | 追平 | P1 | M | DSH: `dsh-fs-observation-policy/lib/types/index.d.ts`；WEX: `server/src/tools/registry.ts:1816-1817,1829` |
| 12 | `dsh-tool-fs-search` | `glob` / `grep` 由打包 ripgrep 驱动 | **自研且更弱**：JS 逐文件遍历 + `RegExp`，无 `.gitignore`、无二进制跳过、大仓慢 | 追平 | P1 | M | DSH: `dsh-tool-fs-search/README.zh.md`（`@vscode/ripgrep`）；WEX: `server/src/tools/registry.ts:2079-2135`（`walkFiles` + `new RegExp`） |
| 13 | `dsh-tool-str-replace-editor` | `str_replace_editor`（view/create/str_replace/insert，行号保留） | **完全缺失**（`str_replace_editor` 0 命中）；`edit_file` 有 `replace_all`，覆盖面不同 | 追平 | P2 | M | DSH: `dsh-tool-str-replace-editor/README.zh.md`；WEX: `server/src/tools/registry.ts:1809-1822` |
| 14 | `dsh-agent-instructions` | `AGENTS.md` 链式发现（`$DSH_HOME` → 项目根 → 嵌套目录，含 `CLAUDE.md`、去重） | **自研但更弱**：只读 cwd 根下 `WEXORA.md` / `AGENTS.md`，无嵌套发现、无 `CLAUDE.md` | 追平 | P2 | S | DSH: `dsh-agent-instructions/README.zh.md`（「针对项目根目录到 `cwd` 的每个目录」）；WEX: `server/src/services/sessions.ts:1093-1104` |
| 15 | `dsh-tool-subagent` | 模型侧委派工具（`subagent` / `subagent_fork`，front/background） | **完全缺失**：子智能体只能经 RPC/UI 发起，模型不能自己派活 | 追平 | P1 | M | DSH: `dsh-tool-subagent/README.zh.md`；WEX: `server/src/tools/registry.ts` 工具名全表（无 subagent 项）、`server/src/methods/subagents.ts:43-46` |
| 16 | `dsh-subagent-fork-in-process` | fork 子 agent：以父已完成轮次为初始内容 | **完全缺失**：只有 `one-shot` / `continuable` 两态，无 fork 语义 | 追平 | P2 | M | DSH: `dsh-subagent-fork-in-process/README.zh.md`（「截至最后一个 `turn/end` 的连续前缀」）；WEX: `server/src/services/subagents.ts:29`（`SubagentMode = 'one-shot' \| 'continuable'`） |
| 17 | `dsh-tool-subagent-control` | 全局 `send_message` / `interrupt_agent` / `list_agents` | **自研且等价（走 RPC）**：`send` / `interrupt` / `listDescendants` 齐备，但**未暴露为模型工具** | 追平（补工具面） | P2 | S | DSH: `dsh-tool-subagent-control/README.zh.md`；WEX: `server/src/services/subagents.ts:752,762,803,828` |
| 18 | `dsh-tool-subagent-report` | 子→父 `report` 返回通道 + 提示词段 | **自研且等价（走 RPC）**：`report()` 落 `subagent/report` 事件 | 不值得（已闭环） | — | — | DSH: `dsh-tool-subagent-report/README.zh.md`；WEX: `server/src/services/subagents.ts:828-844` |
| 19 | `dsh-compaction-basic` | token 压力驱动的**可回放**区域压缩（保留完整日志） | **自研但更弱**：摘要截断到 2000 字后**丢弃被裁消息**，不可回放、不可部分恢复 | 可超越 | P1 | M | DSH: `dsh-compaction-basic/README.zh.md`（「摘要是直接的一次性 `ctx.llm.stream()` 调用，它会回放会话前缀以复用 KV Cache」）；WEX: `server/src/services/sessions.ts:2258-2262`（`next.slice(0, 2_000)`） |
| 20 | `dsh-compaction-tool-result-pruner` | 无模型 head/middle/tail 剪枝，仅追加不改日志 | **完全缺失**：无工具结果预剪枝，直接进摘要或丢弃 | 追平 | P2 | S | DSH: `dsh-compaction-tool-result-pruner/README.zh.md`（`thresholdChars: 8192`）；WEX: `server/src/services/sessions.ts:2237-2256`（只有整体 `prepareHistory`） |
| 21 | `dsh-token-meter` | 回放感知 token 计量 + 结构开销 | **自研且等价**：CJK 1 token/字 + 其余 4 字符/token + 工具面开销 | 不值得（已闭环） | — | — | DSH: `dsh-token-meter/README.zh.md`；WEX: `server/src/services/contextBudget.ts:8-13,53-83,110-126` |
| 22 | `dsh-session-query-sqlite` | SQLite FTS5 跨会话全文检索 | **完全缺失**：`session.search` 只匹配标题（`sessions.ts:638`），无正文检索 | 可超越 | P2 | M | DSH: `dsh-session-query-sqlite/README.zh.md`（「SQLite FTS5 实现其两个全文方法」）；WEX: `server/src/services/sessions.ts:638`、`server/src/methods.ts:593` |
| 23 | `dsh-session-projection` | 投影注册表：领域只注册纯数学，驱动权归框架 | **自研且更散**：`todos.ts` / `goals.ts` / `plans.ts` 各自维护投影，无统一注册表/快照协议 | 可超越 | P2 | M | DSH: `dsh-session-projection/README.zh.md`（`ctx.sessionProjections.register()`）；WEX: `server/src/services/todos.ts`（36 处 projection）、`goals.ts`（30）、`plans.ts`（26） |
| 24 | `dsh-session-checkpoint-policy` | 模型请求前 / 工具副作用前的语义检查点 | **自研且等价**：压缩前自动打检查点、可回滚、跨重启持久化 | 不值得（已闭环） | — | — | DSH: `dsh-session-checkpoint-policy/README.zh.md`；WEX: `server/src/services/sessions.ts:1138-1139,1399`；`docs/AGENT-OPTIMIZATION-VS-DSH.md`（P4-18 已修复） |
| 25 | `dsh-session-title-first-prompt-llm` | 首条消息 LLM 生成标题 | **自研且等价**：`generateSessionTitle` 首轮回复后异步生成，失败回退首句 40 字 | 不值得（已闭环） | — | — | DSH: `dsh-session-title-first-prompt-llm/README.zh.md`；WEX: `server/src/index.ts:461-482`、`services/sessions.ts:3156` |
| 26 | `dsh-user-approval` | 一次性审批 seam（fail-closed，`allowed-once`） | **自研且等价**：mux `approval/requested` / `approval/resolved` 帧 + `allowed-once` | 不值得（已闭环） | — | — | DSH: `dsh-user-approval/README.zh.md`；WEX: `server/src/services/plans.ts:20-26`、`services/toolPermissions.ts:678-700` |
| 27 | `dsh-permission-presets` | 权限预设表（sandbox × approval 捆绑） | **自研且等价**：三档 `read-only` / `workspace-write` / `danger-full-access` | 不值得（已闭环） | — | — | DSH: `dsh-permission-presets/README.zh.md`；WEX: `server/src/services/toolPermissions.ts:911-935`、`src/features/chat/access-mode.tsx` |
| 28 | `dsh-plan-mode` | 计划模式（**仅软引导**，沙箱/审批另行强制） | **自研且更强**：`isPlanMode()` 在工具派发层**硬拒** write/exec（`TOOL_PLAN_MODE`），另有提案→审批→执行链 | **不值得（Wexora 更强）** | — | — | DSH: `dsh-plan-mode/README.zh.md`（「Plan mode 只进行引导，而不强制执行」）；WEX: `server/src/services/toolPermissions.ts:745-753`、`services/plans.ts:1-20` |
| 29 | `dsh-tool-web` + `dsh-web` + `dsh-web-search-deepseek` | 模型侧 `web_search` / `web_fetch` over `ctx.web` seam | **自研且更弱**：`web_search` 默认走 DuckDuckGo HTML 抓取（易被反爬），`web_fetch` 无 PDF | 追平（搜索源） | P1 | M | DSH: `dsh-web-search-deepseek/README.zh.md`（Anthropic 兼容 Messages API + 原生 `web_search_20250305`）；WEX: `server/src/tools/registry.ts:843-945`（`WEXORA_WEB_SEARCH_PROVIDER` 默认 `duckduckgo`） |
| 30 | `dsh-tool-jobs` + `dsh-jobs-local` | `job_output` / `job_list` / `job_kill` + 完成通知 | **自研且等价**：四个 job 工具 + `host/job-finished` 事件 | 不值得（已闭环） | — | — | DSH: `dsh-tool-jobs/README.zh.md`；WEX: `server/src/tools/registry.ts:1384-1486`、`server/src/index.ts:444-446` |
| 31 | `dsh-tool-todo` | `todo_write` 整表替换 + `todos` 投影 | **自研且更强**：额外有 `phase` / `dependsOn` / `nodeType`（`human-checkpoint` / `condition` / `loop`） | 不值得（Wexora 更强） | — | — | DSH: `dsh-tool-todo/README.zh.md`（「条目形状有意保持最小：`content` 加三态 `status`」）；WEX: `server/src/services/plans.ts:44-58`、`services/todos.ts:1-9` |
| 32 | `dsh-shell-env` | 工具无关的 `DSH_*` 环境注册表 | **完全缺失**：工具子进程不注入 `DSH_HOME` / `DSH_SHELL` / `DSH_SESSION_ID` | 追平 | P2 | S | DSH: `dsh-shell-env/README.zh.md`（内置 `DSH_HOME`、`DSH_SHELL=1`、`DSH_SESSION_ID`）；WEX: 全仓 `DSH_HOME` 仅 3 处且均在注释/本地化文案 |
| 33 | `dsh-workspace` | 工作区实体注册表（持久记录 + 稳定顺序） | **自研且等价**：自有 workspace 存储与 UI（`features/sidebar-nav/workspace.ts`） | 不值得（已闭环） | — | — | DSH: `dsh-workspace/README.zh.md`；WEX: `server/src/services/workspace.ts`、`src/features/sidebar-nav/workspace.ts:16` |
| 34 | `dsh-host-directory-picker` | 目录选择 seam（`native` / `browse` 双形态） | **自研且等价**：`host.pickDirectory` / `listDirectory` / `createDirectory` 三 RPC + 两个官方 picker bundle | 不值得（已闭环） | — | — | DSH: `dsh-host-directory-picker/README.zh.md`；WEX: `server/src/methods.ts:262-265`、`src/features/chat/roster.ts:441-452` |
| 35 | `dsh-native-command` | 零依赖 no-shell `execFile` 运行器（utf8、abort、Windows 隐藏窗口） | **自研且等价**：`git.ts` / `keyring.ts` / `worktree.ts` 均用 `execFile` + 参数数组 | 不值得（已闭环） | — | — | DSH: `dsh-native-command/README.zh.md`；WEX: `server/src/services/git.ts:12,42`、`services/keyring.ts:47`、`services/worktree.ts:14` |
| 36 | `dsh-llm-pi-ai` | 多 provider 适配器（pi-ai 支撑，可接 OpenAI 兼容网关） | **自研且等价**：自有 catalog + 多协议（`llm/protocols.ts`）+ 自定义 provider 编辑器 | 不值得（已闭环） | — | — | DSH: `dsh-llm-pi-ai/README.zh.md`；WEX: `server/src/llm/catalog.ts`、`llm/protocols.ts`、`src/features/models/ProviderEditor.tsx` |
| 37 | `dsh-session-telemetry-otel` | OTel/OTLP 日志上报（默认 DISABLED） | **自研且等价**：自有 telemetry 服务 + 预设治理遥测 | 不值得（场景不需要） | — | — | DSH: `dsh-session-telemetry-otel/README.zh.md`（`mode: DISABLED` 默认）；WEX: `server/src/services/telemetry.ts`、`services/presetGovernance.ts`（28 处） |
| 38 | `dsh-settings-file` / `dsh-credentials-local` | settings.yaml 热重载 + 四层凭据优先级 | **自研且等价**：settings 域 + credentials/keyring 服务 | 不值得（已闭环） | — | — | DSH: `dsh-credentials-local/README.zh.md`（四层来源表）；WEX: `server/src/services/settings.ts`、`services/credentials.ts`、`services/keyring.ts` |
| 39 | `dsh-workflow-worker-thread` | worker thread 跑模型写的 JS 编排脚本 | **不值得**：Wexora 工作流是**固定 DAG 节点**（`engine.ts:1-11`），不执行模型写的任意 JS | 不值得（架构不同） | — | — | DSH: `dsh-workflow-worker-thread/README.zh.md`（「同步脚本循环不能阻塞 harness 事件循环」）；WEX: `server/src/workflow/engine.ts:1-11` |
| 40 | `dsh-tool-workflow` | 模型侧 `workflow` 工具（跑 JS 编排脚本） | **自研且不同**：Wexora 是 `workflow_run`（预定义工作流 id），非任意脚本 | 不值得（安全面更优） | — | — | DSH: `dsh-tool-workflow/README.zh.md`；WEX: `server/src/tools/registry.ts:1494-1517` |
| 41 | `dsh-commands` / `dsh-command-compact` / `dsh-command-goal` / `dsh-command-feedback` | 插件命令注册表 + `/compact` `/goal` `/feedback` | **自研且等价**：前端 command palette + `session.compact` RPC；`/goal` 有 GoalTab；无 `/feedback` | 追平（补 `/feedback`） | P3 | S | DSH: `dsh-commands/README.zh.md`；WEX: `src/features/chat/command-palette.tsx`、`server/src/services/sessions.ts:1141` |
| 42 | `dsh-message-feedback` + `dsh-client-ui-message-feedback` | 消息级反馈采集 | **自研且等价**：`services/feedback.ts` + 官方 UI bundle 已装配 | 不值得（已闭环） | — | — | DSH: `dsh-message-feedback/README.zh.md`；WEX: `server/src/services/feedback.ts`、`src/features/chat/roster.ts:360-364` |
| 43 | `dsh-attachment-local` | 内容寻址附件存储（sha256、EXIF 归一化、sharp） | **自研且更弱**：粘贴图片直接落盘（`attachment-paste.ts`），无内容寻址、无归一化 | 追平 | P3 | M | DSH: `dsh-attachment-local/README.zh.md`（`<DSH_HOME>/attachments/v1/objects/<sha256-prefix>/<sha256>`）；WEX: `src/features/chat/attachment-paste.ts` |
| 44 | `dsh-invariants` | 状态机不变量检查（可选 `*/invariant` 子入口） | **完全缺失**：无不变量层；正确性靠测试 | 观察项 | P3 | M | DSH: `dsh-invariants/README.zh.md`（各包 `lib/invariant.js`）；WEX: 全仓无对应物 |
| 45 | `dsh-code-runtime` + `dsh-tools` Code Mode | 模型写 TypeScript/Python 一次跑多工具调用 | **完全缺失**（`codeMode`/`code_runtime` 0 命中）；Wexora 工具是逐次 native 调用 | 观察项 | P3 | L | DSH: `dsh-tools/README.zh.md`（「`mode` 配置可以选择原生 Function Calling、Code Mode，或同时选择两者」）；WEX: `server/src/tools/registry.ts:1034-1046` |
| 46 | `dsh-typert-loader` / `dsh-typert-protocol` | 生成式 RPC 契约（`@Remote` 装饰器 + manifest） | **自研且等价**：手写 wire 契约 + 客户端 `remote` 命名空间 | 不值得（已闭环） | — | — | DSH: `dsh-typert-protocol/README.zh.md`（`@Remote`）；WEX: `server/src/rpc/protocol.ts:4-9`、`src/features/models/connection-api.ts:4` |
| 47 | `dsh-anonymous-user-id` / `dsh-launch-environment` | 匿名用户 id、启动环境注入 | **自研且等价**：自有实例 id + 环境处理 | 不值得（已闭环） | — | — | DSH: `dsh-anonymous-user-id/README.zh.md`；WEX: `server/src/services/telemetry.ts`、`services/tenant.ts` |
| 48 | `dsh-output-retention` | 输出保留/预览机制（`TextRetainer`） | **完全缺失**：无统一保留层（各工具各自 `slice`） | 追平（作为 spill 前置） | P1 | S | DSH: `dsh-spill-policy/lib/types/index.d.ts`（「预览由 `@deepseek-ai/dsh-output-retention`（`TextRetainer`）负责」）；WEX: `server/src/tools/registry.ts:138-155`（散落常量） |
| 49 | `dsh-agent-loop` / `dsh-agent` / `dsh-tools` / `dsh-session` / `dsh-llm` | 内核核心 seam（循环、工具注册表、事件溯源会话、LLM 服务） | **自研且等价**：`sessions.ts`(3200+ 行) / `tools/registry.ts`(2455 行) / `llm/executor.ts`(1660 行) 是自研对应物 | 不值得（重写已完成） | — | — | DSH: `dsh-agent-loop/README.zh.md`（「这是 harness 中唯一包含具体循环逻辑的包」）；WEX: `server/src/services/sessions.ts:1-10`、`server/src/tools/registry.ts:1-14` |

---

### 明确不建议接线（附理由）

| 包 | 为什么不接 |
|---|---|
| `dsh-plan-mode` | **Wexora 已更强**。内核自己写明「Plan mode 只进行引导，而不强制执行」（`dsh-plan-mode/README.zh.md`）；Wexora 在工具派发层**硬拒** write/exec（`toolPermissions.ts:745-753`），且额外有「提案 → 审批 → 执行」链（`plans.ts:1-20`）。接线等于降级。 |
| `dsh-tool-todo` | **Wexora 已更强**。内核刻意保持最小（「条目形状有意保持最小：`content` 加三态 `status`」，`dsh-tool-todo/README.zh.md`）；Wexora 有 `phase` / `dependsOn` / `priority` / `nodeType`（`human-checkpoint` / `condition` / `loop`，`plans.ts:44-58`），支持阶段分组与人工检查点。 |
| `dsh-tool-workflow` / `dsh-workflow-worker-thread` | **架构不同，且 Wexora 更安全**。内核让模型写任意 JS 编排脚本（`dsh-tool-workflow/README.zh.md`），并自认「worker/vm **不是安全边界**」（`dsh-workflow-worker-thread/README.zh.md`）。Wexora 是固定 DAG 节点（`workflow/engine.ts:1-11`：tool / llm / branch / present / wait / http / foreach / loop / parallel / checkpoint / subagent / subworkflow），不执行模型写的任意代码。引入等于主动放弃一个安全边界。 |
| `dsh-session-telemetry-otel` | **场景不需要**。内核默认 `mode: DISABLED`（`dsh-base/cordis.patch.yml:165-186`），且明确「导出的是**未经脱敏**的原始捕获副本」。Wexora 有自己的 `services/telemetry.ts` 与预设治理遥测，且桌面产品不应默认上传会话正文。 |
| `dsh-agent-loop` / `dsh-agent` / `dsh-tools` / `dsh-session` / `dsh-llm` | **重写已完成**。Wexora 的自研对应物体量为 `sessions.ts`（3200+ 行）、`tools/registry.ts`（2455 行）、`llm/executor.ts`（1660 行），且已与自己的 RPC / 存储 / UI 深度耦合。回接内核 seam 等于推倒重来，收益为负。 |
| `dsh-fs-sandbox` / `dsh-sandbox-policy` / `dsh-sandbox-local` | **前两者已等价**（`trustPolicy.ts:79-100` + `toolPermissions.ts:918-935`）；**第三者只吸收机制不引包** —— 内核的 `dsh-sandbox-local` 依赖 `ctx.sandbox` seam 与 `koffi`，宿主没有该 seam；正确做法是把 ACL runner 机制移植进 `shell/sandbox-helper`（见 G-1）。 |
| `dsh-permission-presets` / `dsh-user-approval` / `dsh-message-feedback` / `dsh-session-checkpoint-policy` / `dsh-session-title-first-prompt-llm` / `dsh-token-meter` / `dsh-tool-jobs` / `dsh-native-command` / `dsh-workspace` / `dsh-host-directory-picker` / `dsh-llm-pi-ai` / `dsh-credentials-local` / `dsh-settings-file` / `dsh-typert-*` / `dsh-anonymous-user-id` / `dsh-launch-environment` | **已闭环**。Wexora 均有等价自研实现，证据见 §2 表中「不值得（已闭环）」各行。这些包在 `package.json` 里属于**占位声明**，可以清理，但**不要回接**。 |
| `cosmokit` / `cordis-plugin-timer` / `cordis-plugin-hmr` / `node-addon-landlock-run` | **传递依赖，非能力包**。`cosmokit` 是 cordis 工具库；`cordis-plugin-timer` 是 `cordis-plugin-hmr` 的 peer（`cordis-plugin-hmr/package.json`）；`cordis-plugin-hmr` 是 dev-only HMR（`src/client/bootstrap.tsx:211-213` 仅在 dev 装配）；`node-addon-landlock-run` 是 Linux 沙箱（Wexora 只跑 win32-x64，`collect-server-deps.mjs:124-128` 已剔除其他平台产物）。 |

---

### 优化点

### G-1 Windows 写入沙箱：内核有 OS 级写限制，Wexora 只有进程树隔离

**DSH 提供什么**

- `dsh-sandbox-windows-acl/README.zh.md`：把调用者令牌复制为 `WRITE_RESTRICTED` 受限令牌，restricting SIDs 携带**彼此独立的工作区能力**与**私有临时目录能力**；工作区 SID 由规范工作区路径确定性派生。
- `dsh-sandbox-local/README.zh.md`：「Windows 使用 ACL 受限令牌 runner……不受支持的平台和不可用 runner 会以 `SANDBOX_UNAVAILABLE` 拒绝执行；**执行绝不会静默回退为不受限制**」，并诚实标注 `enforcement: 'partial'`。
- `dsh-base/cordis.patch.yml:141-160`：`sandbox`（`dsh-sandbox-local`）+ `sandbox-policy`（默认 `workspace-write`）+ `pwsh-sandbox`（win32）是**每个 DSH 模式默认挂载**的行。

**Wexora 现状**

- `shell/sandbox-helper/src/main.rs:5-12` 明确写下取舍：Job Object（`KILL_ON_JOB_CLOSE`）负责杀整棵进程树，「受限环境由父进程的 preload 护栏负责（fs / net / child_process）」；并解释不用受限令牌是因为 `CreateProcessAsUser` 需要 `SeAssignPrimaryTokenPrivilege`，「桌面应用不能要求管理员权限」。
- `server/src/sandbox/helper.ts:26-31`：`toolSandboxEnabled()` 默认开，但 `findSandboxHelper()` 找不到 helper 时**返回 undefined**，`tools/registry.ts:514-525` 于是回退普通 `spawn` —— 与内核的 fail-closed 相反。
- `server/src/utils/shell.ts:62-78`：`sandboxArgvFor()` 只做「shell + 命令 → argv」，**没有任何文件/网络围栏参数**。
- 实际的文件/网络约束在 TS 派发层：`server/src/services/toolPermissions.ts:678-753`（`resolvePolicy` + `isPlanMode` + 白名单/审批）。这层拦得住**模型经工具发起的**调用，拦不住**子进程内部**的写（例如 `run_command` 里跑 `powershell -c "Set-Content C:\Windows\..."`）。

**接线/改造方案**

1. 不引入 `dsh-sandbox-windows-acl`（它依赖 `koffi` 与 Cordis seam，宿主没有 `ctx.sandbox`）。**移植机制**：在 `shell/sandbox-helper/src/main.rs` 增加一条 `--write-roots <dir>...` 路径，用 `CreateRestrictedToken` + `SAFER` 能力 SID 派生工作区 SID，`SetEntriesInAcl` 给工作区根与私有 temp 加写 ACE。
2. 复用内核的 SID 派生规则（`dsh-sandbox-windows-acl` 的「工作区 SID 由规范工作区路径确定性派生」），保证同名工作区跨会话同 SID，便于清理。
3. `helper.ts` 改为 **fail-closed**：`WEXORA_TOOL_SANDBOX` 未显式设为 `0` 且 helper 缺失时，`run_command` 直接返回 `SANDBOX_UNAVAILABLE`，而不是静默 spawn。
4. 对齐内核的诚实标注：在 `session.contextUsage` 同级的诊断里报 `enforcement: 'full' | 'partial'`，并在 UI 上显示（Wexora 已有 `NetworkPolicySection.tsx` / `PermissionsTab.tsx` 可挂）。

**收益**

- 相对 DSH 官方客户端：**不弱于**（同样 `partial`，同样诚实标注），且 Wexora 有内核没有的**工具派发层白名单 + 审批**作为第二道闸（`toolPermissions.ts:756-800`），形成「OS 写限制 ∪ 派发层策略」的双层。
- 相对现状：从「子进程可任意写盘」变为「子进程写盘被限制在工作区 + 私有 temp」，这是安全属性的质变。

**风险**

- 受限令牌必须保留 `Everyone`（内核 README 自己承认），`enforcement` 仍是 `partial`；NTFS 硬链接可绕过。**不要对外宣称 full**。
- 受限孙进程的管道 stdio 捕获不可用（named pipe 默认 SD 模板），会影响 `run_command` 的输出捕获 —— 内核同样踩到，需沿用其「私有 temp + 重写 TMP/TEMP」手法。
- Rust helper 改动需要重新签名（`scripts/sign-exe.ps1`），打包链路要回归。

**优先级/工作量**：P0 / L（10–20 人日，含 Rust + 打包 + 回归）。

---

### G-2 工具结果 spill：Wexora 现在直接丢弃大输出，内核落盘让模型自己取

**DSH 提供什么**

- `dsh-spill-policy/lib/types/index.d.ts`：`tools/post-execute` 转换器，最终结果 UTF-8 超过 `maxInlineBytes` 时，**全文存进 `ctx.spillStore`**，模型侧结果替换为「有界 head/tail 预览 + 后端定位信息 + 取回指引」。
- `dsh-spill-local/README.zh.md`：落盘到 `<root>/session-<sha256(sessionId) 前缀>/<random>-<safeName>`，指引模型对该路径用 `read` / `grep`。
- `dsh-base/cordis.patch.yml:346-352`：`spill-local` + `spill-policy: { maxInlineBytes: 50000 }` 是默认行。

**Wexora 现状**

- 全仓 grep `spill` / `Spill` = **0 命中**。
- `server/src/tools/registry.ts:2223-2226`：shell 输出超限时只做「截断 + 追加一行提示」，提示内容是**让模型调大 `max_output_bytes` 或改用 background 任务**：

  ```
  content += `\n... (输出已截断，单路上限 ${maxOutput} 字节；需要完整结果请调大 max_output_bytes 或改用 background 任务 + job_output)`
  ```

  这是把成本转嫁给模型（重跑一次命令），而不是保留数据。
- 各工具的保留上限散落为常量：`registry.ts:138-155`（`MAX_READ_BYTES` / `MAX_SHELL_OUTPUT_BYTES` / `MAX_WEB_CHARS` / `MAX_SEARCH_RESULTS`）。

**接线/改造方案**

1. 新增 `server/src/services/spill.ts`：实现 `spillStore` 语义（会话级私有目录 `<dataDir>/spill/session-<hash>/`，随机前缀 + 安全文件名，0700 等价权限）。
2. 新增 `server/src/tools/spillPolicy.ts`：在 `ToolRegistry.run()` 的结果收口处（`registry.ts` 的 `success()` / `content` 组装之后）加一个 `post-execute` 等价钩子；`maxInlineBytes` 走 settings（默认 50000，与内核一致）。
3. **跳过 `read_file`**（内核同款理由：避免 `read → spill → read again` 循环）；`write_file` 的正文也不 spill。
4. 给模型补一条指引：spill 后结果里带 `spill_path`，并在 `read_file` 描述里说明可直接读该路径。
5. 顺带落地 `dsh-output-retention` 的 `TextRetainer` 语义，把 `registry.ts:138-155` 的散落常量收敛成一个保留策略模块。

**收益**

- 大输出（构建日志、`git diff`、长 JSON）**不再丢**，模型可分页读取 —— 这是「长任务能不能做完」的分水岭。
- 相对内核：Wexora 可以做得更狠 —— 内核自己承认 spill 文件「**会持续存在，直到外部清理为止**」且「定位信息需要与其位于同一文件系统的消费方」。Wexora 已有 `services/backup.ts` 与数据目录生命周期管理，可以加**按会话/按保留期的 spill GC**（内核明确说这是未实现项）。**这是可超越点。**

**风险**

- spill 路径必须与工具沙箱的 `workspace-write` 可写根兼容，否则 read-only 模式下 spill 写不进去 —— 需把 spill 目录加入私有 temp 白名单（正好与 G-1 的私有 temp 能力复用）。
- 磁盘增长需有上限，否则长会话会吃掉用户磁盘。

**优先级/工作量**：P0 / M（5–8 人日）。

---

### G-3 LLM 请求级重试：只认 HTTP 状态码，`EMPTY_RESPONSE` 在 provider 层完全没重试

**DSH 提供什么**

- `dsh-llm-retry/README.zh.md`：在 `agent/request-error` waterfall 上应用**确切 provider 策略**；默认 normal mode 为 `EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT` 重试 **5 次**，有界指数退避 500ms→10s + 10% jitter；每次重试开新的编号轮次。
- `dsh-llm/README.zh.md` 明确划界：「本服务**不执行重试**……`@deepseek-ai/dsh-llm-retry` 是共享示例主干加载的可选执行器」。

**Wexora 现状**

- `server/src/llm/executor.ts:125-126`：`RETRYABLE_STATUS = new Set([408,409,425,429,500,502,503,504])`、`RETRY_ATTEMPTS = 2`。
- `executor.ts:734-772`：`runWithRetry()` 只看 `response.status`，退避是 `2 ** attempt * 300`（300ms / 600ms），**无 jitter、无 `EMPTY_RESPONSE`、无 `TRANSPORT` 分类**。
- 空响应兜底在**上层**：`server/src/services/sessions.ts:2286` 与 `:2640` 各有一处「空回复只重试一次」—— 这是 agent loop 层，不是 provider 层。
- 结果：**provider 返回 HTTP 200 但内容为空**（上游截断、长连接被切断）时，provider 层视为成功，只能靠 loop 层那一次补；连续两次空响应就失败。

**接线/改造方案**

1. 不引入 `dsh-llm-retry`（它是 Cordis `agent/request-error` waterfall 插件，宿主没有该 seam）。**移植策略**到 `server/src/llm/executor.ts`：把 `RETRYABLE_STATUS` 扩展为**错误分类器** `classifyFailure()`，产出内核那五个 code。
2. `RETRY_ATTEMPTS` 从 2 提到 5，退避改为 `min(10s, 500ms * 2^n)` + 10% jitter（与内核一致）。
3. 在 SSE 解析路径（`executor.ts:1074` 的 `chatStream`）加「流结束但无任何 content block」→ 归类 `EMPTY_RESPONSE` → 触发重试；这是内核 `EMPTY_RESPONSE` 的准确语义（「适配器对未产生任何持久内容的退化提供方完成所作的分类，因此可安全重复」）。
4. 把策略做成可配置（settings 命名空间 `llm-retry`），并暴露 `retry.*` RPC —— 内核把它当部署配置，Wexora 已有 `settings/schema.ts` 可挂。

**收益**

- 长连接 / 上游截断场景的**首答成功率**显著提升；这是「模型偶尔返回空内容」这类线上问题的根因修复。
- 相对内核：内核自己承认「**agent 轮次是唯一重试边界**：直接 `ctx.llm.stream()` 消费方仍只尝试一次」。Wexora 可以把重试下沉到 provider 层（HTTP 层 + SSE 层），**覆盖内核覆盖不到的直连调用方**（标题生成、摘要、eval runner 都走 `chat()`）。**这是可超越点。**

**风险**

- 重试会放大成本：`always` 模式会重试永久性失败（内核明确警告）。必须保持 normal mode 语义（只重试可分类的瞬态错误），且对 4xx 身份/配额错误**不重试**。
- SSE 重试要处理「已发出部分 chunk」的情况 —— 内核的做法是「原始流无法持久地区分各次尝试已经发出的分片，所以不重试」。Wexora 必须在**未发出任何 chunk 前**才重试，否则前端会出现重复内容。

**优先级/工作量**：P1 / M（4–6 人日）。

---

### G-4 工具调用超时强制：没有统一预算，也没有 `TOOL_TIMEOUT`

**DSH 提供什么**

- `dsh-tool-call-timeout-policy/lib/types/index.d.ts`：`export declare const TOOL_TIMEOUT = "TOOL_TIMEOUT"`；单个 `tools/execute` 环绕分发监听器，在 `exec.signal` 上设单次调用协作式截止时间；预算从 `ToolDefinition.timeoutMs` 读取，插件**零配置**。
- `dsh-tools/README.zh.md` 划界：「定义中的 `timeoutMs` 仅作声明之用：注册表**绝不会强制执行**截止时间；要强制执行，必须使用 `@deepseek-ai/dsh-tool-call-timeout-policy` 包装层」。
- 内核同时诚实标注局限：「只有声明 `timeoutMs` 的工具才获得截止时间；已交付的 `bash` / `read` / `write` / `edit` **有意不声明**」。

**Wexora 现状**

- 全仓 grep `TOOL_TIMEOUT` = **0 命中**；无 `tools/execute` 等价包装层。
- 现状是**每个工具自己管**：`run_command` 有 `max_output_bytes`（`registry.ts:2210`）与 `timeoutMs` 参数（`index.ts:8` 提到 `timeoutMs`），`web_fetch` / `web_search` 有自己的超时，但没有**统一截止时间**、没有**结构化超时错误码**。
- `server/src/services/toolRetry.ts:24-32` 的 `TRANSIENT_CODES` 里有一个 `TIMEOUT`，但那是**工具返回的错误码**，不是宿主注入的截止时间 —— 工具不返回就永远不超时。

**接线/改造方案**

1. 在 `server/src/tools/registry.ts` 的 `run()` 收口处加 `withToolDeadline()`：读 `ToolDefinition.timeoutMs`（给 `ToolDefinition` 补一个可选字段，`registry.ts:1059-1070` 的归一化处），到点 `AbortController.abort()` 并把结果替换为 `{ code: 'TOOL_TIMEOUT' }`。
2. 给**已有超时语义**的工具补声明：`run_command`（用现有 `timeoutMs`）、`web_fetch`、`web_search`、`search_text`、`glob`、`job_output`。
3. 与 `toolRetry.ts` 打通：`TOOL_TIMEOUT` 进 `TRANSIENT_CODES`，让超时进入重试/熔断路径（当前 `TIMEOUT` 已在集合里，补一个别名即可）。
4. 保持内核的**协作式**语义：不硬杀线程，只 abort signal；对不响应 signal 的工具，在结果上标注 `timedOut: true` 而不是假装成功。

**收益**

- 模型不会再「卡在一个工具上把整轮拖死」；超时成为**结构化、可统计、可重试**的事实（Wexora 已有 `toolStats.ts` 可统计）。
- 相对内核：内核的 `bash` / `read` / `write` / `edit` **有意不声明** `timeoutMs`（等于这四类主力工具没有截止时间）。Wexora 可以**全部声明**，形成比内核更完整的覆盖 —— **这是可超越点**。

**风险**

- 协作式超时会误伤慢但正常的操作（大仓 `glob`、慢速 `web_fetch`）。必须给每个工具设**合理的默认值**，并允许 settings 覆盖。
- 与 G-2 的 spill 有交互：超时被 abort 时可能已经写了半截 spill 文件，需要清理。

**优先级/工作量**：P1 / S（2–3 人日）。

---

### G-5 读前写 / 新鲜度护栏：只有可选 `expected_hash`，模型不传就无保护

**DSH 提供什么**

- `dsh-fs-observation-policy/lib/types/index.d.ts`：「A weak owner/target map records every authoritative presence/absence observation, single-slot intent listeners derive guards from that state, and the provider performs the atomic freshness/no-clobber check. **Without this plugin, tools retain the bare provider's unconditional mutation behavior.**」
- `dsh-fs-observation-policy/README.zh.md`：未观察即 `FS_NOT_OBSERVED`；写入总解析为 `createIfAbsent`；「**授权依据是版本新鲜度，而非视图完整性**：任何窗口读取都会授权对未变文件执行全文件覆盖」。
- `dsh-base/cordis.patch.yml:221-225`：`fs-observation-policy` 在 `tool-fs` **之前**挂载，是默认行。

**Wexora 现状**

- 全仓 grep `FS_NOT_OBSERVED` / `read-before-edit` / `observed` = **0 命中**。
- `server/src/tools/registry.ts:1809-1829`：`edit_file` 支持 `expected_hash` / `expected_mtime`（`:1816-1817`），`assertNoConflict(target, args)`（`:1829`）**只在模型主动传了才生效**。
- 即：模型可以直接 `write_file` 覆盖一个它从没读过的文件，Wexora 不拦。

**接线/改造方案**

1. 新增 `server/src/services/fsObservation.ts`：一个 `WeakMap<target, { exists: boolean; mtimeMs: number; size: number; hash?: string }>`，在 `read_file` / `stat` / `list_dir` 成功后记录观测。
2. 在 `write_file` / `edit_file` / `apply_patch` 的 `assertWriteAllowed()` 之后加 `assertFresh()`：
   - 未观测 → 返回 `FS_NOT_OBSERVED`（内核同款 code），提示模型先 `read_file`；
   - 观测过但 `mtimeMs` / `size` 已变 → 返回 `FS_STALE`，提示重读。
3. 保留现有 `expected_hash` 作为**更强的显式覆盖**（模型可以显式声明期望版本）。
4. 观测表按会话隔离（内核用 WeakMap 且明确「已观察状态无法在会话恢复后保留」），Wexora 可以做得更好：把观测记到会话记录里，**跨重启保留** —— 内核自己说这是未实现项。**这是可超越点。**

**收益**

- 消除「盲写覆盖」这类静默数据损坏 —— 这是文件编辑类智能体最常见的恶性事故。
- 与 G-1 的写沙箱形成互补：沙箱管「能写哪里」，观测策略管「能不能覆盖这个版本」。

**风险**

- 会让现有「直接 write 覆盖」的用法**开始报错**，属于行为变更，需要在发布说明里写清，并给一个 `WEXORA_FS_OBSERVATION=0` 逃生开关（过渡期）。
- `apply_patch` 是多文件操作，需要逐文件校验，失败时要给出**已应用/未应用**的清晰边界（避免半应用状态）。

**优先级/工作量**：P1 / M（4–7 人日）。

---

### G-6 会话投影注册表：Wexora 有三个投影但各自为政

**DSH 提供什么**

- `dsh-session-projection/README.zh.md`：`ctx.sessionProjections.register(definition)` 注册**纯数学**单元；框架拥有驱动权，向载体提供**完整最终值**，走 `session/projection` 推送帧。
- 内核自己列出弱点（这正是可超越点）：
  - 「**每个尾页携带每个 client-visible key** —— 尚无逐 key 的 opt-out 或惰性 key 请求形状」；
  - 「**单元表是进程级的**，因此 key 是否存在不能当作逐会话的能力信号」；
  - 「**注册表 cell 只活在内存里** —— 重启后首次触达时靠折叠日志重建」。

**Wexora 现状**

- 没有统一注册表，但有三个**各自实现**的投影：
  - `server/src/services/todos.ts`（36 处 projection 相关）
  - `server/src/services/goals.ts`（30 处，`projection` 值 `{ goal, roundsStarted }`）
  - `server/src/services/plans.ts`（26 处，`plan` 单元 `{ proposal, items }`）
- 客户端各自消费：`GoalTab.tsx` / `PlansTab.tsx` / `TasksTab.tsx`。
- `server/src/services/sessions.ts` 有自己的 `session/event` 事件流（`:4` 注释「对齐框架的 sessionSummary / sessionEvent」）。

**接线/改造方案**

1. 新增 `server/src/services/sessionProjections.ts`：`register(key, { stateVersion, fold, view })` 三件套，`fold` 是纯函数（`events → state`），`view` 产出完整值。
2. 把 `todos` / `goals` / `plans` 三个既有投影**迁进去**（保持现有 RPC 与 UI 不变，只换驱动源）。
3. 在 `server.ts` 的 mux SSE 流上加 `session/projection` 推送帧（Wexora 已有 mux 帧协议，`server/src/server.ts:207` 附近）。
4. **改造点（超越内核）**：
   - 支持**逐 key opt-out**（客户端声明只订阅需要的 key），避免内核「每个尾页携带每个 key」的浪费；
   - 投影状态**落盘**（Wexora 已有 `state-persist.ts` 与 `store/schema.ts`），避免内核「重启后靠折叠日志重建」；
   - key 的**会话级可见性**（Wexora 可以给每个会话记录注册了哪些 key，解决内核「key 存在 ≠ 功能存在」的歧义）。

**收益**

- 三个投影域（todo / goal / plan）从此**共用一套折叠与推送协议**，新增第四个域（如 workflow run）只需注册，不用再造一遍。
- 逐 key opt-out + 落盘 + 会话级可见性三项都是内核明确承认的未实现项，属于**可超越**。

**风险**

- 迁移期要保证三个现有域的 RPC 返回形状**完全不变**（UI 已依赖），否则会打破 `GoalTab` / `PlansTab` / `TasksTab`。
- 落盘投影需要与 `sessions.ts` 的检查点/回滚协调，否则回滚后投影会与日志不一致。

**优先级/工作量**：P2 / M（6–9 人日）。

---

### G-7 跨会话全文检索：Wexora 的 `session.search` 只搜标题

**DSH 提供什么**

- `dsh-session-query-sqlite/README.zh.md`：`SqliteSessionQueryEngine` 用 **SQLite FTS5** 实现 `searchSessions` / `searchEvents`；跨会话结果按「每个会话中匹配度最高的事件」分组；查询按字面短语处理，FTS5 语法（引号 / `OR` / `NEAR` / `*`）视为数据。
- 内核的弱点（可超越点）：
  - 「**无调用方授权**：这是上下文范围内的可信服务；模型工具或 UI 必须强制执行自己的访问策略」；
  - 「**同步查询执行**：`DatabaseSync` 在 MATCH 执行期间会阻塞 JavaScript 线程，且无法中断已运行的语句」；
  - 「**单一所有者的派生索引**：每个索引路径必须仅归一个进程中的一个服务所有」。
  - 且 `dsh-base/cordis.patch.yml:126-133` 里默认 `openAt: never` + `path: ':memory:'`，即**官方默认根本没开**（「Full-text session search is opt-in」）。

**Wexora 现状**

- `server/src/services/sessions.ts:638`：`search(query)` 返回 `{ sessionId, snippet }`，实现是**标题/摘要匹配**（不是正文全文检索）。
- `server/src/methods.ts:593`：`session.search` RPC 直接暴露它。
- 会话日志本身是 JSON 落盘（`sessions.ts:450` 的 `JSON.parse` 读 `sessions` 记录），无索引。

**接线/改造方案**

1. 不引入 `dsh-session-query-sqlite`（依赖 `dsh-session` seam）。**移植方案**：用 Node 22 内置 `node:sqlite`（`DatabaseSync`）在 `<dataDir>/index/sessions.db` 建 FTS5 虚表，索引 `session/message` 与 `tool/result` 文本。
2. 索引构建走**增量**：订阅 `session/event`（Wexora 已有 `eventBus`，`services/events.ts`）在事件追加时写入。
3. `session.search` 增加 `scope: 'title' | 'fulltext'` 参数，默认仍 `title`（兼容现有 UI），UI 上加入口。
4. **改造点（超越内核）**：
   - 查询放 **worker thread**（避开内核「`DatabaseSync` 阻塞 JS 线程」的问题）—— Wexora 已有 worker 使用经验（`workflow/engine.ts:90` 的并发 workers）；
   - 加**访问策略**（内核明确说没有）：`server` 信任层级下禁用 fulltext，或按会话归属过滤；
   - 索引**可重建**（`session.index.rebuild` RPC），解决内核「单一所有者派生索引」在异常退出后的不一致。

**收益**

- 「上周那个会话里我让它改过哪个文件」这类**跨会话回忆**能力 —— 是桌面智能体工作台的高频刚需，而 DSH 官方客户端**默认关闭**（`openAt: never`）。
- 三项改造（worker、访问策略、可重建）都是内核自认的弱点，属于**可超越**。

**风险**

- FTS5 需要 SQLite 编译时开启该选项；Node 内置 `node:sqlite` 在部分版本上 FTS5 可用性需实测，否则要退回 `better-sqlite3`（引入原生依赖，影响打包）。
- 索引与 JSON 日志的一致性：日志被 `sessions.ts` 的检查点/回滚改写时，索引要跟着失效重建。
- 隐私：全文索引等于把会话正文复制一份，需在数据目录清理/租户隔离（`services/tenant.ts`）里一并处理。

**优先级/工作量**：P2 / M（6–10 人日）。

---

### G-8 模型侧子智能体委派 + fork：子智能体只能由人点，模型不能自己派活

**DSH 提供什么**

- `dsh-tool-subagent/README.zh.md`：模型侧 `subagent`（spawn，空对话）与 `subagent_fork`（fork，继承父已完成轮次）；前台调用等 `run.result`，后台走通用 Task 接口。
- `dsh-subagent-fork-in-process/README.zh.md`：fork 计算「**截至最后一个 `turn/end` 的连续前缀**」，避免把父的开放轮次（有 tool_call 无 tool_result）复制成无效会话。
- `dsh-tool-subagent-control/README.zh.md`：全局 `send_message` / `interrupt_agent` / `list_agents`。
- `dsh-base/cordis.patch.yml:292-333`：`subagent` + `subagent-spawn-in-process` + `subagent-fork-in-process` + `tool-subagent-control` + `tool-subagent`（spawn）+ `tool-subagent-fork`（fork，one-shot）+ `tool-subagent-report` 是默认行。

**Wexora 现状**

- `server/src/tools/registry.ts` 的**工具名全表**（`name: '...'` 逐条列出）：`skill` / `job_start` / `job_list` / `job_output` / `job_kill` / `workflow_list` / `workflow_run` / `workflow_status` / `read_file` / `stat` / `move_file` / `delete_file` / `view_image` / `write_file` / `edit_file` / `apply_patch` / `wait_for_change` / `list_dir` / `glob` / `search_text` / `run_command` / `web_fetch` / `web_search` / `json_output` —— **没有 subagent / send_message / list_agents**。
- 子智能体控制面**存在但只走 RPC**：`server/src/services/subagents.ts:752`（`interrupt`）、`:762`（`listDescendants`）、`:803`（`send`）、`:828`（`report`），由 `server/src/methods/subagents.ts:43-46` 装配成 `subagent.*` RPC。
- 模式只有两态：`server/src/services/subagents.ts:29` `SubagentMode = 'one-shot' | 'continuable'` —— **没有 fork 语义**（无「继承父已完成轮次」）。

**接线/改造方案**

1. 新增 `server/src/tools/subagentTools.ts`，注册三个工具（复用已有服务，不改服务层）：
   - `subagent({ prompt, mode: 'spawn'|'fork', background? })` → 调 `SubagentService`；
   - `send_message({ agent, content })` → 调 `send()`；
   - `list_agents()` → 调 `listDescendants()`。
2. `report` 保持现状（子→父通道已存在），但**补一个提示词段**（内核 `tool-subagent-report` 的做法）：让子智能体知道结束前该 `report`。
3. **fork 语义**（真正的缺口）：在 `SubagentService` 增加 `seedFrom(parentSessionId)` —— 取父会话**截至最后一个已闭合回合**的消息前缀（Wexora 的 `record.messages` + `llmMessages` 已按回合组织，`sessions.ts:2234` 附近），作为子会话初始历史。
4. 权限：子智能体继承父的 `accessMode`（现有 `subagents.ts:507` 已做 `setSessionAccessMode(childSessionId, getSessionAccessMode(parentSessionId))`），fork 额外继承父的 `planMode` 状态（内核 `dsh-plan-mode` 明确「Fork 的 agent 会继承已记录的 plan 状态」）。

**收益**

- **模型能自己派活**是「多智能体编排」从「人点按钮」变成「模型自主」的分水岭；Wexora 已有完整的子智能体服务与 UI（`SubagentsTab.tsx`），只差工具面这一层。
- fork 让子智能体**带着上下文开工**（不必重新解释背景），长任务 token 成本显著下降。
- 相对内核：Wexora 的 `report` / `send` / `interrupt` 走 RPC 且已有 UI 可视化，而内核的对应能力只在模型工具面 —— **两者合并后强于任一单方**。

**风险**

- 模型自主派活会带来**成本失控**风险。必须复用已有的预算机制（`subagents.ts` 的 token/成本双配额、`orchestrator.ts` 的预算拦截），并给 `subagent` 工具加 `maxDepth` / 单次预算参数。
- fork 的前缀边界必须严格（内核花了专门篇幅处理「开放轮次」问题），否则子会话会带着悬空的 `tool_calls` 导致 provider 报错。
- 新增工具会改变 `ToolRegistry` 的工具面，影响 prompt 预算（`services/promptBudget.ts`）与 `toolPermissions.ts` 的权限表，需要同步登记。

**优先级/工作量**：P1 / M（5–8 人日）。

---


---

## 13. 已闭环（不再列为优化点）

以下能力在 8 份审查中经代码核对确认**已落地**，或属于历史文档已记录的完成项。它们曾经是缺口，现在不是；列在此处用于避免重复劳动。

### 13.1 第 1 批实施记录（安全与信任边界）

第 1 批 = §14 表里的「第 2.1 节统一修法 + T-1、T-2、T-3、C-2、U-1、U-9、T-4、T-6、G-1」，另顺手补了不在任何批次里的 T-5（一行改动，严格收紧）。**每条都有可复现的负向用例**，不是「改了就算」。

| 条目 | 落点 | 验证方式 | 结果 |
|---|---|---|---|
| T-1 `type_text` SendKeys 转义 | `server/src/services/computer.ts:45-96`（`toSendKeysLiteral` 把 `+ ^ % ~ ( ) { } [ ]` 转成 `{PLUS}`/`{TILDE}`/…，`\r\n`/`\n` 合成 `{ENTER}`；文本经 base64 进 PowerShell，不再拼接脚本） | `verify-tools.mjs` 的 `type_text` 用例 | ✅ |
| T-2 `effect:'allow'` 绕过审批 | `server/src/services/toolPermissions.ts:814-822`：`*` 通配 allow 只压制命令风险分级，不再 `return { ok: true }`；点名工具的 allow 仍直接放行（审批 UI 的「总是允许」走这条） | `verify-tools.mjs`：`P0-4 deny 优先于 allow` / `ask 优先于 allow` / `allow 命中无冲突命令` | ✅ |
| T-3 MCP stdio 继承 `process.env` | `server/src/mcp/client.ts:94` 改用 `mergeMcpEnv(buildToolEnv(), this.env)`；`server/src/services/toolEnv.ts` 新增 `MCP_ENV_DENY` / `isMcpEnvDenied` / `mergeMcpEnv` | `verify-tool-env.mjs` 22/22（含负向对照：旧写法泄漏 6 个变量） | ✅ |
| T-4 辅助进程缺失时静默降级 | `server/src/sandbox/helper.ts:45-59` 的 `requireSandboxHelper()` 打一次性 warn；`WEXORA_TOOL_SANDBOX=0` 仍是**显式**关闭 | `verify-tool-sandbox.mjs`：`WEXORA_TOOL_SANDBOX=0 时不走沙箱` | ✅ |
| T-5 `SILENT_BREAKAWAY_OK` | `shell/sandbox-helper/src/main.rs:885-886` 去掉该标志，只留 `KILL_ON_JOB_CLOSE` | `verify-tool-sandbox.mjs`：对照组（关沙箱）孙进程能延迟写标记、实验组（开沙箱 + 超时）标记**不**出现 | ✅ |
| T-6 / G-1 Windows 写沙箱 | `main.rs`（204→963 行，ACL + 受限令牌）、`server/src/sandbox/helper.ts:102-201`（`--capabilities` 探测 / `sandboxWriteArgs`）、`server/src/utils/shell.ts` 的 `sandboxHelperArgs`、`registry.ts` 的 `runShell` 第 8 参、`services/jobs.ts`、`services/notebook.ts` | `verify-tool-sandbox.mjs` 13/13（workspace-write 内可写/外被拒、read-only 内被拒、danger-full-access 不受限） | ✅ |
| C-2 两条 fetch 路径 SSRF 守卫不一致 | 守卫搬进 `server/src/services/urlGuard.ts`；`browserFetch.ts` 在 `requestPage` 前与**每个重定向跳**都 `assertPublicUrl`；`registry.ts` 改为 import（`ToolError` 必须共用同一实例，否则错误码被降级成 `TOOL_FAILED`） | `verify-url-guard.mjs` 30/30；`verify-browser-http.mjs` 34/34 | ✅ |
| U-1 `/api` 代理短路 origin fence + Bearer | `server/src/server.ts:176`（`upgradeDenied` 复用 `originAllowed` + Bearer 校验）、`:195`（`rejectUpgrade` 回 401/403 而非裸 `destroy`）、`:558`（三个 WS 路径接入）；`shell/src/main.ts:792`（`isTrustedUiRequest` 只认 `Sec-Fetch-Site`）、`:811`/`:851`（`upstreamHeaders` 唯一组装点，trusted 才注入后端 token） | upgrade 准入矩阵 13/13 | ✅ |
| U-9 IPC 校验缺失 | `shell/src/main.ts:1280`/`:1286`（`setWindowOpenHandler` / `will-navigate` 只把 http(s) 交给 `shell.openExternal`）、`:1440`（`resolveOpenPath` 拒绝 UNC / 协议前缀 / 控制字符 / 相对路径） | `resolveOpenPath` 13/13、`isTrustedUiRequest` 5/5 | ✅ |

**实施中定下的三个产品决策**（都不是纯技术选择，改了就影响用户）：

1. **`mergeMcpEnv` 放行凭据类变量名**。`mergeToolEnv` 的 `(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD)(_|$)` 会静默丢掉用户为 MCP 填的 `GITHUB_PERSONAL_ACCESS_TOKEN` / `SLACK_BOT_TOKEN`，GitHub / Slack MCP 直接不可用。判定依据：`mcp.create` / `mcp.update` 是 admin RPC（`server/src/methods.ts:1206-1207`，审计 `actor:'user'`），没有任何 agent 工具能创建 MCP 服务器，所以 `this.env` 是**用户**写的配置，与模型入参不是同一信任类。只挡宿主内部命名空间（`WEXORA_*` / `DSH_*` / `ELECTRON_*` / `NODE_OPTIONS` / `NODE_PATH` / `LD_PRELOAD` / `DYLD_*` / `PYTHONSTARTUP` / `PYTHONPATH`）。
2. **`browser.inspect` / `browser.fetch` 保留 SSRF 守卫**。它们是 UI 预览 RPC（`methods.ts:567`/`:580`），不是 agent 工具；但 `fetchPage` 的结果以 `srcDoc` 渲染进壳 UI 同源，被接管页面可以 `browser.fetch('http://127.0.0.1:PORT/api/...')` 借壳打内网。逃生舱：`WEXORA_TOOL_ALLOW_PRIVATE_HOSTS=1`。**副作用**：内置浏览器默认打不开 localhost / LAN dev server，需要在产品文档里写明。
3. **`--capabilities` 自述接口**。仓库里、用户机器上、打包产物里都可能躺着**旧** `wexora-sandbox.exe`（它不认识 `--workspace-write`，会把未知参数当成要执行的命令）。所以上层先 `execFileSync(helper, ['--capabilities'])` 问一次，逐行精确匹配，任何异常 → 判定「无能力」→ 退回 Job-Object-only 并留 warn。**探测失败绝不抛异常**：沙箱能力缺失只应该让限制变弱，不能让工具执行整体不可用。

**已知残留（如实记录）**：

- `::ffff:127.0.0.1` 字面量拦不住（URL 归一化成 `[::ffff:7f00:1]`，正则只认点分十进制），靠 DNS 解析那一步兜住；DNS rebinding 的 TOCTOU 未修（按指示不新增 DNS 行为）。
- 受限令牌模式不实现 DSH 的 per-path `LockFileEx` 锁。丢更新的最坏结果是「写 ACE 丢失 → 写被拒 → 失败」，方向更严（fail-closed）。
- 辅助进程不传 `--cwd` 时 `CreateProcess` 必失败（exit 4 / 错误 123）。旧 Job-Object 路径同样复现，未改；上层 `sandboxHelperArgs` 总是传 `--cwd`。
- `shell/src/main.ts` 的 `sandbox: false` 未改（`preload.ts` 只 import `contextBridge, ipcRenderer`，理论上可开 `sandbox: true`，但需要 GUI 环境验证）；`open-path` 未做根目录收敛（技能目录可被 `WEXORA_SERVER_DATA` 指到任意磁盘）。
- **`server/src/services/notebook.ts` 的 node 单元格此前用 `process.execPath`**，在桌面端那是 Electron 主程序，不是 node → 100% 失败（`install_dir_access.cc` FATAL）。已改为 `resolveNodeBin()`（`WEXORA_NODE_BIN` → `process.execPath` 是 node.exe → PATH 里找 → 兜底）。这是实施期间被 `verify-p2-tools.mjs` 暴露出来的既有缺陷，不在原 P0 清单里。

### 13.2 第 2 批实施记录（执行内核可靠性）

第 2 批 = §14 表里的 G-2、G-4、G-5、G-3、L-5、L-6、C-3、C-8，八条指向同一件事：**长任务能不能跑完**。旧执行内核有三处会「静默丢结果 / 无限等 / 停不下来」，这一批把它们变成可观测、可恢复、有上限。

| 条目 | 落点 | 验证方式 | 结果 |
|---|---|---|---|
| G-2 工具结果 spill | `server/src/services/spill.ts`（新增 278 行）：`DEFAULT_MAX_INLINE_BYTES = 50_000`（`:24`）、`DEFAULT_SPILL_RETENTION_MS = 7d`（`:26`）、`PREVIEW_HEAD_BYTES = 4_000` / `PREVIEW_TAIL_BYTES = 2_000`（`:28-29`）、`SPILL_EXEMPT_TOOLS`（`:33-36`）、`spillRoot()`（`:48`，`WEXORA_SPILL_ROOT` 可覆盖）、`spillSessionDir()`（`:55`）、`isSpillPath()`（`:69`）、`spillText()`（`:108`）、`spillPreview()`（`:129`）、`spilledContent()`（`:140`）、`pruneSpill()`（`:166`）、`dropSpill()`（`:216`）、`spillUsage()`（`:239`）。接线：`server/src/tools/registry.ts:62`（import）、`:149`（`maybeSpill`）、`:159-160`（把 `spill_path` / `spilled_bytes` 挂进 `output`）、`:1191`（返回前统一调用）、`:523` / `:633`（上限判定） | `verify-tools.mjs` 14 条：超限带 `[spill]` 标记 / head+tail 都在 / 给出落盘路径 / `spilled_bytes` 等于全文 / 全文逐字节落盘 / 落在会话目录内 / 未超限不 spill / 上限 `'0'` 关闭 / `read_file` 被排除 / spill 文件可被 `read_file` 取回 | ✅ |
| G-4 工具调用超时 | `server/src/tools/registry.ts:90-92`（`ToolDef.timeoutMs`）、`:104`（`TOOL_TIMEOUTS` 内置默认表）、`:1204-1242`（执行体：声明或命中默认表才建定时器，到点 `abort` + `ToolError('TOOL_TIMEOUT', …)`，`:1230` / `:1242`）、`:1215`（`WEXORA_TOOL_TIMEOUT_MS` **只能收紧**）；`currentToolDeadline()` 让工具内部读到截止时间与 `signal` | `verify-tools.mjs` 7 条：超时返回 `TOOL_TIMEOUT` / 在预算附近返回（`elapsed < 2000ms`，不是等工具自己结束）/ 工具内能读到 `timeoutMs` 与 `tool` 名 / 截止时间 `signal.aborted === true` / 无 `timeoutMs` 的对照组正常返回 / 默认表覆盖 `run_command` / env 把声明的 150ms 压到 60ms | ✅ |
| G-5 读前写 / 新鲜度护栏 | `server/src/services/fsObservation.ts`（新增 277 行）：`Observation`（`:33`）、`runWithObservationSession()`（`:57`）、`currentObservationSession()`（`:62`）、`observationEnabled()`（`:67`，`WEXORA_FS_OBSERVATION=0` 关闭）、`recordObservation()`（`:147`）、`readStat()`（`:159`）、`recordMissing()`（`:169`）、`assertFresh()`（`:210`）、`recordAfterWrite()`（`:270`）。调用点：`registry.ts:1639` / `:1715` / `:2159`（读类工具成功后记录观测）、`:1862`（`write_file`）、`:1924`（`edit_file`）、`:2013`（`delete_file`）的 `assertFresh`，`:1891` / `:1949` / `:2024` 的 `recordAfterWrite`；会话绑定在 `server/src/index.ts:3325` | `verify-tools.mjs` 10 条：裸写既有文件 → `FS_NOT_OBSERVED`；观测后允许写；观测后被外部改动 → `FS_STALE`；新建文件不要求观测；`edit_file` 同样受护栏；`WEXORA_FS_OBSERVATION=0` 关闭护栏；重新开启后仍拦得住 | ✅ |
| G-3 + L-5 LLM 重试 | `server/src/llm/executor.ts:186`（`RetryPolicy` 含 `jitterRatio`）、`:202`（`DEFAULT_RETRY_POLICY`）、`:217`（`normalizeRetryPolicy`，把 `StoredProfile.retryPolicy` 这个死字段接成活配置）、`:246`（`backoffMs` 指数 + 抖动）、`:258-272`（`Retry-After` / `x-ratelimit-reset-after` 解析，兼容秒数与 HTTP-date）、`:1076-1149`（重试主体，429/503 采纳 `Retry-After` 时不再叠加退避） | `verify-llm-retry.mjs` 61/61（含 `EMPTY_RESPONSE` 等语义错误的分类、抖动区间、`Retry-After` 两种格式、预算耗尽不再重试） | ✅ |
| L-6 LLM 超时 | `server/src/llm/executor.ts:133-135`（`WEXORA_LLM_TOTAL_TIMEOUT_MS`，默认 900_000）、`:140-142`（`WEXORA_LLM_IDLE_TIMEOUT_MS`，默认 120_000）、`:323-373`（`IdleTimeoutError` + `readWithIdle`）、`:337`（`idleMsOf`）；6 处 `reader.read()` 全部换成 `readWithIdle`（`:690` / `:811` / `:923` / `:1027` / `:1464` / `:1675`），提前退出时 cancel 上游响应体 | `verify-llm-timeout.mjs` 16/16（含「上游半开、一个字节都不发」的空闲超时、环境变量阈值 → `LLM_TIMEOUT`） | ✅ |
| C-3 取消透传子智能体 | `server/src/services/subagents.ts:454`（`const signal = options.signal ?? currentToolSignal()`）、`:455-468`（三处 `isAborted()` 提前返回 `{ childSessionId: '', text: '子智能体已取消', status: 'aborted' }`，**不建子会话**）、`:659-667`（调用方取消返回 `aborted` 而非抛错） | `verify-subagent-lifecycle.mjs` 20/20 的 C-3 部分：已 abort 的 signal 不产生子会话、`retry: 3` 不放大成 3 个、不传 signal 时经 `runWithToolSignal` 继承 ALS | ✅ |
| C-8 嵌套深度跨重启 | `server/src/services/sessions.ts:104-108`（`SessionRecord.delegationDepth`）、`:506-508`（`setAgentDepthLookup` 注册回落）、`:511-517`（`depthOf`）、`:519-525`（`rememberDepth`，`Math.max` 单调）、`:825` / `:856`（分片读写带上该字段）；`server/src/services/toolPermissions.ts:548-571`（`getAgentDepth` 内存优先、回落到会话落盘字段） | `verify-subagent-lifecycle.mjs` 20/20 的 C-8 部分：写分片后**重新 `new SessionService(undefined)` 模拟重启**，`depthOf()` 仍为 2；推进到 4 再重启仍为 4；`rememberDepth(deep, 1)` 不会把 3 压回 | ✅ |

**实施中定下的五个产品决策**：

1. **`read_file` 不参与 spill**。它是模型取回 spill 的唯一手段，让它再 spill 会形成 `read → spill → read again` 的无穷回退；且 spill 文件本身就在会话目录内、有保留期。
2. **默认上限 50_000 字节、保留 7 天**。DSH 内核的 spill 没有 TTL，桌面产品上 60 步 × 400KB 会堆出 24MB/会话。7 天是因为「跨会话追问」是真实场景，24h 太短。
3. **超时用「声明优先 + 内置默认表」两层，env 只能收紧**。放宽超时等于让「生产出问题 → 调大超时掩盖问题」成为一条合法路径；而 `run_command` 这类必须进默认表，否则模型传错参数时一次调用能占满整轮。
4. **`FS_NOT_OBSERVED` 只对既有文件生效，新建不要求观测**。否则「先 `write_file` 再 `edit_file`」这种完全正常的两步流程会被逼成三步。
5. **C-3 取消返回 `aborted` 状态而不是抛错**。父会话需要区分「子任务失败」和「用户主动停止」；抛错会把两者混成一种，UI 上就会把中断显示成失败（这正是 U-5 那条的同一个病根）。

**已知残留（如实记录）**：

- spill 预览固定 4KB + 2KB，中间被切掉的部分模型看不到，只能靠 `read_file` 取回。若单个结论恰好落在中间且模型不看路径，会漏。**缓解**：路径写在预览第一行。
- `pruneSpill()` 没有定时器，只在启动 / 会话结束处调用；进程长期不重启则 spill 会累积到下次启动。
- `assertFresh()` 用 `mtimeMs + size` 判定，**不是内容哈希**。同一毫秒内同尺寸的覆盖写检测不到（概率低但存在）。
- `TOOL_TIMEOUTS` 只覆盖 `run_command` / `search_text` / `list_dir` 等；未列出的工具（如 `browser.*`）仍不限时。
- LLM 空闲超时 120s 对「超长思考」的推理模型可能偏短，用 `WEXORA_LLM_IDLE_TIMEOUT_MS` 调大。
- **流程事故（值得写进贡献指南）**：本轮曾用 PowerShell `$t = Get-Content $p -Raw; …; Set-Content $p $t -Encoding utf8` 批量改 `verify-tools.mjs`，PS 5.1 按 ANSI(CP936) 读 UTF-8 中文 → 全文件乱码，且 `。`(E3 80 82) 的 `0x82 0x0A` 非合法 GBK 序列被吞掉，注释与后续代码粘成一行。**Windows 上改带中文的源文件只能用编辑器工具或 node 脚本（显式 UTF-8）**，不要用 `Get-Content`/`Set-Content` 组合。
- **三个新脚本本轮才接进 `verify:all`**（`verify-llm-retry` / `verify-llm-timeout` / `verify-subagent-lifecycle`）。此前它们只存在于磁盘上，CI 根本不会跑——E-4 那条「防漏注册」说的就是这类问题，这次一并修掉。
- **顺手修了一条会抖的验证脚本**：`verify-tool-sandbox.mjs` 原来在命令结束后只 `sleep(300)` 查一次 `tasklist`，在 `verify:all` 链里排第 10 位、前面刚跑完十几条起子进程的用例，负载一高就假失败（现象 `✗ 命令结束后辅助进程退出 — tasklist 计数=1`，单独跑 13/13）。改为 `waitHelperGone()` 轮询至 3s 并记录窗口内最大计数；「关闭沙箱不走辅助进程」那条也从单点采样改成整窗口观测（更强）。断言本身没放松——验的仍是「命令结束后辅助进程退出」。

**验证总量（本轮实跑）**：`verify-tools.mjs` 136/136、`verify-llm-retry.mjs` 61/61、`verify-llm-timeout.mjs` 16/16、`verify-subagent-lifecycle.mjs` 20/20。里程碑 **M2 长任务可完成** 的三条判定（400KB 工具结果 → spill 文件生成 / 超时返回 `TOOL_TIMEOUT` / 停止后子智能体 1s 内退出）均已有自动化用例覆盖。

### 13.3 第 3 批实施记录（计量与压缩）

第 3 批 = §14 表里的 L-1、L-2、L-3、L-4、L-9、X-1、X-2、X-4、X-5、L-7（X-3 已随 G-2 完成，见 §13.2）。这一批修的是两件事：**钱算不对**（用量回传缺一半、缓存双重计费、Bedrock 恒 $0、九条 LLM 调用只有一条记账）与**上下文守不住**（回合内压缩的摘要不落库、摘要输入被硬切、超限不自动重试）。两者共同的症状是「报表和仪表盘显示一切正常，实际每回合都在白烧」。

| 条目 | 落点 | 验证方式 | 结果 |
|---|---|---|---|
| L-1 用量回传 | `server/src/llm/executor.ts`：Responses `:881-964`（`response.completed\|incomplete` 的 `response.usage` → `input_tokens_details.cached_tokens` 映射为 `prompt_cache_hit_tokens`，yield 在 `:963`）；Anthropic `:1013-1097`（用量拆在 `message_start.message.usage` 与 `message_delta.usage` 两处，前者给输入侧含 `cache_read_input_tokens`/`cache_creation_input_tokens`，后者只给 `output_tokens`，必须合并 —— `:1044` / `:1080` / yield `:1096`）；Ollama `:1137-1190`（`done:true` 末帧的 `prompt_eval_count`/`eval_count`，yield `:1189`） | `verify-llm-usage.mjs` 38 条：三种协议各一条 mock 流断言 `closeAll()` 之后确实产出 `usage`，且 Anthropic 的输入侧与输出侧**都**在（旧实现只剩 output）、Ollama 末帧用量被读到 | ✅ |
| L-2 请求级输出上限 | `ChatRequest.maxOutputTokens`（`:59-66`）→ 六条协议各自的字段名：completions `:722`（`max_tokens`）、Responses `:846`（`max_output_tokens`）、Anthropic `:979`（`request.maxOutputTokens ?? max(默认, 思考预算+1024)`）、Ollama `:1116`（`options.num_predict`）、Gemini `:1585-1594`。解析：`server/src/services/llm.ts:299-319`（`resolveRoute()` 返回 `defaultMaxTokens`）、`:337` `limits()`；消费：`sessions.ts:3444-3460`、`index.ts:494`（`runLlm`）、`methods.ts:122`（`runModel`）、`index.ts:438`（sampling） | `verify-llm-usage.mjs`：五种协议的 payload 里都能找到上限字段且值等于入参；`llm.limits()` 的优先级（`modelOverrides` → `stored.models` → `defaultMaxTokens` → 内置目录）；未配置时不注入（交给上游默认） | ✅ |
| L-3 上下文窗口 | `server/src/services/llm.ts:337` `limits(provider, model)`（`modelOverrides[model]` → `stored.models[]` → `profile.defaultContextWindow` → 内置目录）；`SessionEnhancements.modelWindow`（`sessions.ts:348-355`）；三处消费点全部改为「用户登记优先、内置目录兜底」：`publishUsageProjections` `:1019-1023`、`contextUsage()` `:1541-1543`、回合开头压缩 `:3150-3153`；注入在 `index.ts:3530-3531` | `verify-llm-usage.mjs`：给同一模型登记 `contextWindow: 50_000` 后，`limits()` 返回 50_000（旧实现只查内置目录，用户登记的值根本不参与）；未登记时回落内置目录；`modelOverrides` 覆盖 `stored.models` | ✅ |
| L-4 定价修正 | `server/src/llm/pricing.ts` 全量重写（338 行）：`PRICING_VERSION` `:122`、`usageTokens()` `:153`（兼容 OpenAI / Anthropic / Ollama / Gemini 四种命名，并按协议结构判定 `inputIncludesCacheRead`）、`normalizeModelId()` `:220`（去路径、去跨区前缀、去命名空间前缀、去 `-vN` 后缀）、`lookupPrice()` `:234`、`estimateCost()` `:267`（`billedInputTokens = input − cacheRead − cacheWrite` `:281`，未命中返回 `priced:false`）、`priceCount()` `:336`；`UsageRecord`/`usageSummary` 侧同步增字段（`server/src/services/usage.ts:52` / `:206`） | `server/tests/pricing.test.ts` 20 个 vitest 用例：OpenAI 1M prompt + 500K cached → `1.25 + 0.625 = 1.875`（旧实现 2.625，双重计费）；Anthropic 缓存读只计缓存价（3.3）、缓存写 1.25×（3.75）；DeepSeek 缓存价 0.07（不是 0.027）；三条 Bedrock id 全部 `priced:true` 且 `total>0`（旧实现恒 $0）；未定价返回 `priced:false`；ollama → `priceKey:'free'`；负数/NaN/字符串 token 不污染成本 | ✅ |
| X-4 回合 token 计量 | `sessions.ts:3479-3511`：`input = rawInput > 0 ? rawInput : cacheRead + cacheWrite`，`turnTokens += input + outTokens`（`:3479` 起，含 `record.turnTokens` / `record.totalTokens` / `budgetTokens` 同源） | `verify-llm-usage.mjs`：一次 usage `{input:1000, output:200}` 后 `turnTokens === 1200`（旧实现 200）；只有 `prompt_cache_hit_tokens` 时按缓存读计入；回合末 `budgetTokens` 用同一个数 | ✅ |
| L-9 全路径记账 | `server/src/services/usage.ts` 重写（339 行）：`UsagePurpose` `:34`（7 种用途）、`recordLlmCall()` `:122`（热路径 `appendFileSync`，超 20_000 条才整体重写）、`recordUsage()` `:171` 保留为 `{purpose:'chat', ...}` 兼容包装、`listUsage()` `:180` 支持 `purpose` 过滤、`usageSummary()` `:247` 增 `byPurpose` / `byBot` / `totalBilledInputTokens` / `unpricedCalls`；旁路接账：`index.ts:443`（sampling）、`:498` / `:512`（`runLlm` 成功与失败两条路径）、`:543`（标题）、`:589`（workflow llm 节点）、`:3555`（`reflect`）、`presetEvalRunner.ts:119`、`methods.ts:137`（`runModel`） | `verify-llm-usage.mjs`：7 种 purpose 各写一条 → `usageSummary({purpose})` 只返回该用途；`byPurpose` 求和等于总计；`unpricedCalls` 只数未定价调用；失败调用也记账（`ok:false`） | ✅ |
| X-1 压缩摘要落库 | `sessions.ts:3274` 起（`record.historySummary = summary` + `dirty.add`，与回合收尾同一份 `publishUsageProjections` 路径） | `verify-compact-persist.mjs`：回合内压缩触发后 `record.historySummary.length > 0`，且第 3 轮请求体里**仍有** `role:'system'` 且 `content` 以 `# 历史摘要` 开头的消息（index ≤ 1）—— 即摘要真的跨轮存活 | ✅ |
| X-2 摘要输入分段 | `index.ts:3462-3506`：`CHUNK = 6_000`、`MAX_CHUNKS = 8`，按行聚段、超长单行按 6000 切片，溢出段并入最后一段（不丢内容），每段单独摘要后合并成终稿 | `verify-llm-usage.mjs`：`> 12_000` 字符的历史触发**多次**摘要调用（旧实现只 1 次且静默截断），且每段输入 ≤ 6_000 字符、段数 ≤ 8 | ✅ |
| X-5 压缩后重算占用 | `sessions.ts:3299-3302`：回合内压缩后立刻 `publishUsageProjections(record)` | `verify-compact-persist.mjs`：在**同一回合内**压缩前后各读一次 `record.contextUsage.usedTokens`，断言压缩后 `< 1_000` 且不足回合开头的 1/5（旧实现只在回合开头算一次，压缩后仪表盘仍显示压缩前的占用，`compactAt` 判定跟着错） | ✅ |
| L-7 上游错误语义化 | `executor.ts:255-296`（`UpstreamErrorKind` / `UPSTREAM_ERROR_KIND` / `classifyUpstreamError()` `:289` / `isContextOverflow()` `:294`）、`:1248-1252`（`code` 用语义码、`message` 只留 `originOf(url)`）、`:468-478`（缺 key 的本地前置检查，一次上游请求都不发）、`:1527-1534`（Gemini 密钥改走 `x-goog-api-key` 头）；`sessions.ts:3041-3043`（`overflowRetried` 回合级标志）、`:3570-3621`（`context-overflow` → 压到 `compactAt*0.5` → 重试一次） | `verify-llm-errors.mjs` 43 条 + `verify-compact-persist.mjs`：400/413 + `context_length_exceeded` / `prompt is too long` / `maximum context` → `context-overflow`；418/499/451 → `bad-request`（不是 `unknown`）；0/-1 → `unknown`；错误消息不含 API Key / 路径 / query；Gemini 请求 URL 无 `key` 参数；缺 key → `auth` 且**零上游请求**；超限只重试一次（`calls === 3`，`overflowed === 2`），重试后 `turn/end` 为 `completed`；连续超限不死循环（`overflowed === 2` 后仍 error） | ✅ |

**实施中定下的七个产品决策**：

1. **未定价返回 `priced:false`，不返回 0**。报表里「成本 0」和「不知道成本」必须分开，否则「成本治理已生效」这个结论建立在假数据上。`usageSummary` 单列 `unpricedCalls`，让缺口可见而不是被 0 掩盖。
2. **缓存价按模型家族写死绝对值，不用统一比例**。DeepSeek 的缓存读是输入的 26%（0.07 vs 0.27），OpenAI 是 50%（1.25 vs 2.5）——方向相反，任何单一 `ratio` 都会把一边算错；Anthropic 更麻烦，缓存写是输入的 1.25×（比原价还贵）。所以 `PRICES` 每族显式给 `cacheRead` / `cacheWrite`。
3. **`inputIncludesCacheRead` 由协议结构判定，不按 provider 名猜**。Anthropic 的 `input_tokens` 不含缓存（缓存是独立字段），OpenAI / DeepSeek 的 `prompt_tokens` 含。判定用「响应里是否存在 `cache_read_input_tokens` / `cache_creation_input_tokens`」这个结构特征 —— 第三方网关会改 provider 名，但改不了协议字段。
4. **语义错误码做 `finish.reason.code`，但 `message` 保留 `http-<status>`**。上层（压缩重试、降级链、UI 提示）需要可判定的码；人读的日志需要原始状态。两者都要，只是不再混在一个字段里。
5. **错误消息只留 `origin`（protocol + host）**。Gemini 的 key 原本拼在 `?key=` 上，任何打印完整 URL 的地方（异常栈、网关访问日志、我们自己的日志）都是密钥泄漏面。改成 `x-goog-api-key` 头 + `originOf()` 只保留 `protocol//host`，双保险。
6. **L-7 的压缩重试整回合只允许一次**。压完还超说明压缩点或摘要长度本身不对，再试只会每轮多烧一次调用。`overflowRetried` 是回合级标志，与 `step` 无关。
7. **X-2 用 map-reduce 分段摘要，而不是继续切 12_000 字符**。硬切会把「上一轮的结论」切在两个片段中间，两段都缺上下文；分段摘要 + 合并多花一次调用，但摘要质量就是上下文窗口的输入，错了后面每一步都受影响。`MAX_CHUNKS = 8` 是防「压缩触发点太晚」时无限堆调用 —— 真超了应该前移 `compactAt`，不是继续加段。

**已知残留（如实记录）**：

- `priced:false` 的模型在 `usage.summary` 里 `cost` 计 0，但 `unpricedCalls > 0`；UI 目前只显示 `cost`（前端接线属第 4/5 批）。
- `normalizeModelId()` 只处理已知区域前缀（`us.`/`eu.`/`apac.` …）与 `-vN` 后缀。`us-gov.`、推理档 id 等未覆盖的组合会落空 → `priced:false`（不再静默 0，方向是安全的）。
- 价格表仍是手工维护的静态表（`priceCount()` 只做存在性断言）。新增模型要改 `PRICES`；接目录 API 属后续优化。
- `turnTokens` 现在按输入 + 输出计，但**上游不回传 usage 的协议**（老版本 Ollama、部分代理）仍只按 output 累加，预算会偏低。这类上游本身就没有可信计量，只能靠 `priced:false` / `unpricedCalls` 暴露。
- 摘要上限 `MAX_CHUNKS × CHUNK = 8 × 6_000` ≈ 48K 字符；超过就并入最后一段（内容不丢，摘要质量下降）。
- L-7 的 `context-overflow` 判据是**正则匹配响应体**，不是协议字段；上游改文案会失配，退化成 `bad-request`（不重试，只会多一次失败，不会死循环）。
- `estimateCost` 的 `cacheWrite` 只对 Anthropic 有真实数据；OpenAI 没有缓存写概念，`cacheWriteTokens` 恒 0。
- **行号会漂移**：本轮期间有并发写入者在改 `server/src/services/sessions.ts` 与 `server/src/methods.ts`（`turn/start` 基线帧等），上表行号是本轮构建时的值；定位请优先按符号名（`overflowRetried` / `limits()` / `recordLlmCall` / `originOf`）。

**三处顺手修正（不是新条目，但都改在验证链上）**：

1. **旧测试断言的是泄漏本身**。`verify-p1-protocols.mjs` 原来有一条 `Gemini URL 带 key`，断言请求 URL 里含 `key=k` —— 它把 L-7 要修的漏洞写成了规格。已改为 `Gemini key 走 x-goog-api-key 头，不进 URL`（断言 `!/[?&]key=/` 且头里有 key）。
2. **`KNOWN_PROTOCOLS` 提为模块常量**。加了本地 auth 前置检查之后，「协议名写错」会被前置检查抢先用「缺少 API Key」挡住，配置错误被误报成凭据错误。现在 `streamOnce()` 的派发白名单与前置检查共用同一份 `KNOWN_PROTOCOLS`（`executor.ts:552-566`），只有已知且需要 key 的协议才做前置检查；未知协议照旧抛 `unsupported LLM protocol`。
3. **X-4 让一条预算断言露馅**。`verify-agent-p5.mjs` 的 `P5-2 运行结果回传预算` 断言 `child.budget.tokens === 100`，而 fake executor 发的是 `input_tokens: 10` + `output_tokens: 100` —— 旧实现只累加 output，所以断言写 100 恰好「通过」。X-4 修正后实际是 110，断言改为 110 并注明语义（`verify-agent-p5.mjs` 25/25）。

这三处的共同教训：**验证脚本里「断言现状」的写法会在修 bug 时变成反向护栏**。凡是涉及安全、成本、计量的断言，写的时候就要问一句「这条是在描述正确行为，还是在描述当前实现」。

**验证总量（本轮实跑）**：`verify-llm-usage.mjs` 38/38、`verify-llm-errors.mjs` 43/43、`verify-compact-persist.mjs` 18/18、`server/tests/pricing.test.ts` 20/20（vitest）。三条新脚本已加别名 `verify:llm-usage` / `verify:llm-errors` / `verify:compact-persist`，`pricing.test.ts` 加别名 `verify:pricing`，四者都接进 `verify:all` 链尾（此前只在磁盘上，CI 不跑）。**`npm run verify:all` 全链 EXIT=0**（25 个环节、0 条 `✗`，含 `verify-tools.mjs` 136/136），`npm run check`（分层边界 / 协议兼容 463 方法 / 依赖闭包 / `tsc`）EXIT=0。里程碑 **M3 计量可信** 与 **M4 压缩环闭环** 均已有自动化用例覆盖。

**一处判定修正值得记下**：`classifyUpstreamError` 最初把 418 / 499 归为 `unknown`，实测后改为 `bad-request`。理由是 `classifyFailure` 里 `status >= 400` 的兜底语义就是「客户端请求被拒」，任何未具名的 4xx 都属于这一类；只有**压根没拿到 HTTP 状态**（0 / 传输层）才是 `unknown` —— 后者可能是瞬态故障，与「请求写错」混类会让上层做出错误的重试决策。

### 13.4 第 4 批实施记录（静默失败与能力面）

第 4 批 = §14 表的 12 项（C-1、C-5、C-6、C-9、B-2、B-3、B-5、A-1、U-4、G-8、G-6、G-7）加上 P0 表中标「待办（第 4 批）」的 B-1，共 **13 项**。这一批的核心是消灭「不报错但也没做成」的静默路径（远程 A2A 空成功、checkpoint 自动通过、WS 断线丢帧后当没事发生），并把子智能体委派、投影、全文检索这几项 DSH 自认薄弱的能力做成 Wexora 的增量。

| 条目 | 落点 | 验证方式 | 结果 |
|---|---|---|---|
| C-1 远程 A2A 协议匹配 | `server/src/services/remoteAgents.ts`：请求包成官方 `client-request` 信封、校验 `result.ok` 并透传错误、支持 `requestId` 幂等、`tools` 白名单与远端会话回收 | `server/scripts/verify-p4.mjs`（含双实例真实互调远程 A2A 用例） | ✅ 31/31 |
| C-5 WS 断线续传闭环 | 服务端 `server/src/services/events.ts`：`frameSeq` 改为 mux / host **每流独立计数**，`currentSeqOf` 与按缓冲真实 seq 判 gap（消除两流交错插帧造成的假 gap），`server.ts` 两处 gap 响应同步修正。客户端新增 `src/client/resumable-api-client.ts`（`ResumableWebApiClient extends AbstractApiClient`，官方 schema 校验，`deliveredSeq` 只在 yield 后推进，重连带 `?since=`，遇 `event/gap` 清游标重走 `muxBaseline` 全量重建）；`src/client/bootstrap.tsx` 在 `__DSH_TRANSPORT__` 未定义时注入 `createApiClient` 与 `fetch` | `scripts/verify-browser-ws-resume.mjs` 27 条：T1–T21 覆盖重连补帧、断线重连幂等；T22 覆盖 mux/host 交错发帧不误判 gap；T23–T27 用真实 `ResumableWebApiClient` 类端到端验证断线续传不丢不重、服务端缓冲淘汰后触发 gap 全量重建 | ✅ 27/27 |
| C-6 `session_queue` 跨重启卡死 | `server/src/services/sessionQueue.ts`：持久化状态为 `starting` 的项在 `reload` / 启动归一时恢复为 `pending`（并清理残留执行占位），队列恢复后可继续派发 | `server/scripts/verify-session-queue.mjs`（含模拟崩溃遗留 `starting` 后重启恢复） | ✅ 20/20 |
| C-9 四处死权限字段 | `toolPermissions.ts` 增会话级沙箱档位 `setSessionSandbox` / `getSessionSandbox` / `sessionSandboxOverride`（随访问模式持久化恢复）；`networkPolicy.ts` 增会话级网络策略 `isHostAllowed(host, sessionId?)`（默认取当前工具会话 ALS，与全局白名单取交集）；`agent-presets.ts` 增 `rawPermissionsOf(id)`（只取原始声明、不吃默认值填充）；`sessions.ts` 增 `onAgentPresetApplied` 回调；`subagents.ts` 支持 `sandbox` 覆盖与继承父沙箱；`tools/registry.ts` `run_command` 与后台 `jobs.ts` 按会话沙箱决定是否走受限 helper（`none` 不走 helper，`full` 强制 helper）；`index.ts` 把父会话 `sandbox` / `writeScope` 并入子任务 `parentCaps`，并把预设声明的 `sandbox` / `network` / `writeScope` 应用到会话；`resource.record` 用 `semver.lt` 真正校验 `minClientVersion`，不满足写审计并抛 `RpcFailure('resource-incompatible')`；`HOST_VERSION` 升为 `0.1.1` | `server/scripts/verify-c9-b1.mjs` 覆盖：预设 `sandbox:'none'` 直读生效、会话网络白名单拦截与放行、`resource.record` 版本不满足抛 `resource-incompatible` 且写审计 | ✅（合计见下 8/8） |
| B-1 连接器入站鉴权与限流 | 新增 `server/src/services/rateLimit.ts`（`FixedWindowRateLimiter`，读 `WEXORA_INBOUND_RATE_LIMIT_PER_MIN`，默认 30 次/分）；`botConnectors.ts` 飞书/lark 入口先过限流（429 带 `retryAfter`），再强制鉴权：有 `encryptKey` 强制验 `X-Lark-Signature` + 5 分钟时间戳窗口 + nonce 10 分钟去重防重放；无 `encryptKey` 但有 token 凭据则比对 `header.token`；两者皆无 401；验签通过后才归一化消息 sender。`botAutomations.ts`：webhook 创建自动签发随机签名密钥（`ensureWebhookSecret`），缺失 `signingSecretRef` **fail-closed 返回 false**（旧版无密钥 hook 不再裸奔），触发带独立令牌桶（超限 `webhook-rate-limited` 附 `retryAfter`）；`server.ts` 对两类 webhook 的 429 响应写 `Retry-After` 头 | `verify-c9-b1.mjs`（飞书合法签名通过、过期时间戳拒绝、nonce 重放拒绝、伪造 sender 拒绝、限流 429；真起后端子进程验证 `resource.record` 版本兼容/不兼容与 HTTP 打 `/api/bot-connector/:id` 第 3 次返回 429 且 `Retry-After` 为正整数）+ `verify-bot-automations.mjs` 14/14（含 legacy 无密钥 hook fail-closed）+ `verify-bot-connectors.mjs` 11/11 | ✅ 8/8 + 14/14 + 11/11 |
| B-2 工作流 checkpoint 闸门 | `workflows.ts` / `engine.ts`：无会话的定时触发遇到 checkpoint 时进入 `waiting-decision` 挂起，不再静默通过；超时策略 `on_timeout` 默认 `fail`，只有显式声明 `allow_default` 才用默认值；提供 `resumeWithDecision`，自动放行时写审计 `workflow.checkpoint.auto-decided` 并在摘要带 `autoDecided`；`methods.ts` 的 `workflow.resume` 支持可选 `decision` | `server/scripts/verify-bot-optimizations.mjs` | ✅ 18/18 |
| B-3 Bot 模型/预设/权限与记忆精确匹配 | `server/src/index.ts` 的 `applyBotIdentity` 已接入 home / automation / thread / worker 四个 `createSession` 注入点（Bot 配置的模型、预设、权限真实生效）。`bots.ts` `remember` 按规范化整行去重（忽略 `- ` 前缀与大小写）；`forget` 默认整行精确匹配，子串模糊删除需显式 `fuzzy: true`（`botTools.ts` schema 与 `methods/bots.ts` 同步透传 `fuzzy`） | `server/scripts/verify-bots.mjs`（含「已有周会纪要时 remember 周会 → `added:true`」精确匹配用例）+ `verify-bot-optimizations.mjs` | ✅ 18/18 + 18/18 |
| B-5 连接器去重 / offset / bootstrap / 串行 | `botConnectors.ts`：入站事件去重键、offset 位点推进与启动 bootstrap 拉取、同连接器串行处理由前段落地并在本轮复测确认 | `server/scripts/verify-bot-optimizations.mjs` | ✅ 18/18 |
| A-1 目标预算与轮次契约 | `goals.ts` 增 `releaseRound`（归还预占 `roundsStarted` 并写 `goal.round-released` 审计）；`sessions.ts` 的 `SessionEnhancements` 增 `goalTokens` / `goalRoundRollback`，回合真正收尾时（含失败/中断回合）只结算一次 token，取消/失败时回滚预占轮次；`index.ts` `goalLoop`：队列暂停或有排队项时让位不抢轮次；`markRoundStarted` 抛错时不再静默停摆，而是 `goals.block(code:'round-reservation-failed')` 并写审计。前端 `GoalTab.tsx` + `host.ts` + `locales.ts` 补齐 `budget-limited` 阶段、`tokenBudget`/`tokensUsed` 显示、预算输入与「提高预算并恢复」 | `verify-c9-b1.mjs` 覆盖 A-1 两项（预算超限进入 `budget-limited`、token 记账与轮次回滚）+ 前端 `tsc` | ✅ 含于 `verify-c9-b1.mjs` 8/8 |
| U-4 四个过程投影 | 后端 `sessions.ts` `publishUsageProjections` 发布 `sessionStats` / `tokenUsage` / `contextPressure` / `contextBreakdown` 四个官方 key 的 `session/projection` 帧（四桶互斥记账，字段对齐 `@deepseek-ai/dsh-token-meter` 类型，前端 `dsh-client-runtime` 直接消费投影帧）；`package.json` 显式声明 `@deepseek-ai/dsh-token-meter@0.1.1-rc.2` | `server/scripts/verify-g678-u4.mjs` 用例 1（四个 key 均发出、字段类型正确） | ✅ 4/4 |
| G-8 模型侧子智能体委派 + fork | 新增 `server/src/tools/subagentTools.ts` 并注册进工具表：`subagent`（支持 `spawn` / `fork`、预算参数、`background` 预分配 `childSessionId` 立即返回、深度上限、继承父工具面交集）、`send_message`（走既有 `requireDescendant` 校验）、`list_agents`；`sessions.ts` 增 `forkContextOf`（只取已定稿 user/assistant 纯文本，不泄漏工具调用对象）；`subagents.ts` 支持 `planMode` / `contextChars` / `childSessionId`；`TOOL_PERMISSIONS` 登记三个新工具 | `server/scripts/verify-g678-u4.mjs` 用例 2（注册、spawn/fork、上下文继承边界） | ✅ 含于 4/4 |
| G-6 投影注册表 | 新增 `server/src/services/sessionProjections.ts`（`SessionProjectionRegistry`：纯 `apply` 与 `publishExternal`、`setSubscribedKeys` 按 key 订阅/退订、`visibleKeysForSession` 会话级可见性、防抖落盘 `session-projections.json` 重启恢复 cell，`null` 清除帧照常下发）；`todos` / `goal` / `plan` 三个投影统一改走它（键名保持官方兼容 `todos`）；`sessions.history` 支持 `projectionKeys` 尾页过滤；新增 `session.projections`、`session.projections.subscribe` RPC | `server/scripts/verify-g678-u4.mjs` 用例 3（注册/折叠/可见性/重启 cell 恢复/退订） | ✅ 含于 4/4 |
| G-7 跨会话全文检索 | 新增 `server/src/services/sessionSearchIndex.ts`：纯 TS 倒排索引（拉丁词 + CJK unigram/bigram，标题加权 5，持久化 `<data>/index/session-search.json`，增量同步 + 删除清理，引号/OR/`*` 一律当普通字符不解析语法）；`sessions.ts` 在持久化与删除时同步索引，`search(query, { scope:'title'\|'fulltext', cursor, limit, workspaceId })` 支持正文全文检索（默认 `fulltext` 兼容旧行为）、精确短语复核、摘要片段（≤240 码点）、`score desc, updatedAt desc` 排序与 base64url 游标分页（`hasMore` 不再恒 false）；新增 `session.index.rebuild` RPC，`session.search` 转发新参数 | `server/scripts/verify-g678-u4.mjs` 用例 4（正文命中、snippet、分页 `hasMore`/`nextCursor`、特殊字符按字面量） | ✅ 含于 4/4 |

**本批新增的两个脚本均已登记进 `server/scripts/manifest.mjs`**（由 E-4 统一 runner 防漏注册门禁保证每次 `verify:all` 都跑）。

**实施中定下的产品决策**：

1. **WS 游标只在上层真正收到帧时推进**。网络层收到不代表消费完成；提前推进会让「收到但处理崩溃」的帧永久丢失。`event/gap` 说明服务端缓冲已经淘汰到客户端跟不上，此时不再尝试本地续传，而是清游标、关 socket，交给 `ConnectionController` 重连走 `muxBaseline` 全量重建。
2. **mux / host 两条流各自编号**。共用一个自增计数器时，mux 来一帧（seq=5）、host 来一帧（seq=6）、mux 再来一帧（seq=7）会被客户端误判为「丢了 6」而不断触发全量重建。改流级独立编号后 gap 只在真正丢帧时出现。
3. **入站鉴权宁可误拒不能裸放**。飞书 webhook 没配 `encryptKey` 也没 token 凭据时直接 401；`webhook` 自动化没配 `signingSecretRef` 的旧实例直接拒绝签名验证，并给新建实例自动签发密钥——不把「用户忘配」变成「公网可任意触发」。
4. **预设 `permissions.network` 默认值不吃「假声明」**。`agent-presets.ts` 的默认填充会给未声明网络策略的预设补默认值；如果直接读填充后的值会把一堆没写权限的预设全限制成 `loopback`。因此新增 `rawPermissionsOf(id)` 只读原始声明，未声明就不下发覆盖。
5. **checkpoint 超时不等于同意**。定时任务跑在无人值守场景，人工闸门超时默认 `fail` 并保留现场；只有作者明确写 `allow_default` 的节点才允许用预填答案放行，且放行必留 `workflow.checkpoint.auto-decided` 审计痕迹。

**已知边界（如实记录）**：

- `networkPolicy` 的会话级域名白名单与全局白名单取交集（只会更严不会更宽）；`network: 'all'` / `'*'` 只放开到全局 allowlist，不会绕过全局 SSRF 内网守卫。
- `ResumableWebApiClient` 挂载在 `__DSH_TRANSPORT__` 未定义的入口（Wexora 自举路径）；如果宿主未来改用官方 transport 注入，需要确认官方 client 是否同样实现 `since` 游标语义。
- `forget` 默认改精确匹配后，习惯用片段删记忆的用户要显式 `fuzzy: true`；这是为了避免「forget 周会」把整本包含「周会」的纪要一起删掉。

### 13.5 第 5 批实施记录（工程化与卫生）

第 5 批 = §14 表的 10 项（E-1、E-2、E-4、E-5、E-6、E-7、E-9、清理 38 个死依赖、U-14、U-15）加上 P0 表中标「待办（第 5 批）」的 U-2，共 **11 项**。这一批把「门禁写了但没人跑」变成机器强制，把依赖与产物包体收敛回可控状态，并补上前端共享轮询中枢与四个域的 i18n 字典。

| 条目 | 落点 | 验证方式（均为本机实跑） | 结果 |
|---|---|---|---|
| E-1 发布门禁接入真实发布链 | `scripts/build-exe.ps1` 在 `electron-builder` 之前插入 `build:server` → `prepare:evidence`（真实生成 SBOM + `npm audit --omit=dev` advisory 库，采不到 exit 2）→ `release:gate`（`--strict`）→ `sca`（新增 `-SkipReleaseGate` 显式开关，仅供本地打包冒烟）；`.github/workflows/release.yml` 在 `npm run test` 之后、`dist:publish` 之前独立跑这三步，并加一步拉取已有 `preset-governance` artifact（live eval 证据故意不伪造，没有时 `--strict` 按 `eval:evidence-missing` 失败）。`build-exe.ps1` 同时把 `build:launcher` 的失败修复为走 `scripts/build-launcher.mjs`（自动找 rustc + `vcvars64.bat`）。**收尾补刀真实漏洞**：初版接线后 `sca` 卡在 `exceljs@4.4.0` 带入的 `unzipper@0.10.14`（Zip Slip high），本轮在 `package.json` 加 `overrides.unzipper = "0.12.5"` 并更新 lockfile，把 `unzipper` 升到修复版本（0.12.5 的 `Parse` 流式接口与 `exceljs` 调用兼容） | `verify-agent-p3-release-gate.mjs` **12/12**：覆盖全通过、合成 high advisory 阻断、eval 未通过阻断、strict 警告失败、非 strict 放行，并用真实 CLI `spawnSync` 断言退出码（high→1、eval 失败→1、合规→0）。`npm run sca` 实跑 **EXIT=0**（0 critical / 0 high，仅剩 low 3 / moderate 6）；`prepare:evidence` + `release:gate --strict` 实跑确认 SBOM 中 high/critical 阻断已消失（strict 下仍按既定策略报 low 告警升级与 `eval:evidence-missing`）。`exceljs` 兼容性实测：`Workbook.xlsx` 写后读回单元格值一致、标准 Excel 条目顺序的 zip 用流式 `WorkbookReader` 读回一致（另用隔离目录的 `0.10.14` 对照确认非标准自产 zip 条目序的边界行为与旧版一致，非升级回归）。`check-pinning.mjs` 复测 EXIT=0 | ✅ |
| E-2 前端类型检查与类型声明 | `src/features/chat/ambient.d.ts` 删掉三条 `export = any` / `any` 通配遮蔽声明（保留确实无类型的 `js-yaml` 节），17 处真实类型错误全部修复（`FilePreview.tsx` 十处 `StateDot` 补 `state`、models/pages/preview 插件签名对齐）；`package.json` `check` 包含分层边界、协议兼容、依赖闭包、依赖钉版四道静态门禁 + server / 前端 / shell 三套 `tsc --noEmit`；CI `ci.yml`、`cross-platform.yml` 均经 `npm run check` 覆盖 | 本机实跑三套 `tsc --noEmit` 全 0 error，`npm run check` EXIT=0 | ✅ |
| E-4 三套验证体系统一 | `server/scripts/manifest.mjs` 单一清单（最终 **105 个入口：active 104 / 隔离 1**）+ `scripts/run-verify.mjs` 统一 runner（node 脚本并行、vitest 单独串行、隔离后端 `needsServer` 与 `needsMockLlm` 支持、`--layer` 过滤、产出 `dist/verify-report.json`）。双向防漏检查：磁盘有清单无、清单有磁盘无、重复登记、隔离无理由一律 **exit 2**。本批后段继续清隔离债：`run-verify.mjs` 新增 **`exclusive: true` 串行波**（排在并行 node 波之后、vitest 波之前，解决 `verify-tool-sandbox` 用 `tasklist` 数全机 `wexora-sandbox.exe` 被并行脚本干扰的问题）与 manifest `args` 透传；`verify-dist.mjs` 新增 `--allow-missing`（未打包的干净源码检出打印 SKIP 退出 0，不带该参数缺失目录仍硬失败），使其转为 active 且不削弱打包后自检 | **累计解封 17 个（前段 7 + 后段补 10），隔离从 11 个降到只剩 1 个**（仅剩 `server/scripts/verify.mjs`：它是对本机 `:8000` 手动冒烟的脚本且硬编码真实 `deepseek-chat` 模型，需有效 API Key）。后段解封 10 个中 **3 个是真实产品 bug**（见下方「T-8 与工作流历史真 bug」），其余为过期断言（stub 缺 `isContextOverflow` 导出、`edit_file` 撞 G-5 读前写护栏未先 `read_file`、`memory.retrieve` 返回字段由 `.items` 改为 `.facts`、P6-09 技能渐进式披露只放摘要正文由 `skill` 工具加载、P1-13 未命中给紧凑目录、`sessions.prompt` 异步入队需等待 `chatStream` 回调、`request.system` / `messages[0]` system 通道、`verify-subagents` 漏传 `defaultSelection` 模型选择器导致 mock 回合报「尚未选择模型」）。解封的 10 个脚本单跑全部通过，并在全量 `verify:all` 中保持 active 全绿（见本节末尾汇总） | ✅ |
| E-5 逐文件 + 增量覆盖率 | `vitest.config.ts`：`coverage.all: true`，删掉死 include，9 个模块 `coverage.include` 加 `json-summary` reporter；阈值 = 全局 `80/80/70` + 逐文件阈值（`contextBudget.ts` lines 90、`patch.ts` lines 80、`promptBudget` / `subagentCaps` lines 95）。补 `context-budget.test.ts` 与 `patch-atomic.test.ts`。新增 `scripts/check-coverage-incremental.mjs` + 入库基线 `bench/coverage-baseline.json`，挂进 CI `test:coverage` 之后（npm 别名 `verify:coverage-incremental`） | 全量 `vitest run --coverage` **39 个测试文件 / 275 条用例全绿**：9 个模块整体行覆盖 **98.64%**，其中 `contextBudget.ts` **100%**、`patch.ts` **97.97%**，分支 91.62%、函数 100%；逐文件阈值通过。增量门禁正向 exit 0；用全部下调 6% 的合成 summary 测负向 → **exit 1** 并逐文件点名 | ✅ |
| E-6 `collect-server-deps` 与 `collect:server` 收口 | 重写 `scripts/collect-server-deps.mjs`：按 Node 真实目录解析 `resolvePackageDir` 收集闭包，以相对根 `node_modules` 的物理相对路径存条目，嵌套冲突版本单独列 `nested` 清单写进 `.wexora-collected.json`；`copyDir` 跳过包内 `node_modules`（嵌套包作为独立条目精确收集）；`pruneStale` 清理陈旧包；复制后用 `createRequire` 对每个包声明的 `dependencies` 做真实解析 + semver 范围 + lockfile 版本自检；体积预算 `WEXORA_SERVER_DEPS_BUDGET_MB`（默认 220）超标 exit 1。单一调用点收口到 `before-pack.cjs`（electron-builder 所有入口都经过它，按 lockfile / package.json mtime 新鲜度判断是否需要重收集），`pack:dir` / `pack:linux` / `pack:mac` 不再各自拼接，`build-exe.ps1 -SkipBuild` 也做新鲜度校验。**另发现并修掉打包期大坑**：electron-builder 默认会把根 `package.json` 的全部生产依赖（数百个包、含 AWS SDK / sharp / koffi 等）塞进 `app.asar` 并串行逐个算 SHA256（既慢又平白多出几百 MB）——而壳 `shell/dist` 实际只 `require` `electron-updater` 一个外部包。新增 `scripts/collect-shell-deps.mjs` 收集 `electron-updater` 闭包（16 个包）到 `resources/node_modules`（在 asar 的 Node 向上解析链上），`build.files` 加 `"!node_modules/**"` 排除自动依赖打包，壳依赖与后端依赖各归各位 | 实跑正常收集：8 个后端包 **15.0MB**（远低于 220MB 预算）自检通过；设 `WEXORA_SERVER_DEPS_BUDGET_MB=1` 负向测试 → **exit 1** 报体积超预算；随后恢复正常收集。壳闭包脚本自检 + 从收集目录实际 `require('electron-updater')` 成功 | ✅ |
| E-7 启动性能与体积门禁 | 1) `scripts/bench-startup.mjs`：冷热分离且**冷热交错采样**（冷位置均匀撒在全程，避免「先全冷后全热」在负载漂移时整批失真），默认 11 次样本，读入库基线 `bench/startup-baseline.json`，冷 / 热 p50 各自按 `1.25` 容差判定，保留 `WEXORA_STARTUP_BASELINE_MS` 显式覆盖。2) `server/src/index.ts` `WEXORA_SKIP_MARKET_WARMUP` 变成真开关（`!== '1'` 才预热）。3) 前端 `vite.config.ts` `manualChunks` 按包拆非 dsh / 非 shiki 大包，`chunkSizeWarningLimit` 支持环境变量（默认 900），新增硬门禁 `scripts/check-web-budget.mjs`（`verify:web-budget` 进 CI，`bench/dist-budget.json` 对懒加载 `vendor-exceljs` 给 1000KB 显式上限）。4) `scripts/verify-dist.mjs` 增 `--budget` 检查 `win-unpacked` 与 `server/node_modules` 体积（`bench/dist-budget.json`）。5) `shell/src/main.ts` 输出结构化 `[wexora-startup]` JSON 阶段（`process:start`、`app:when-ready`、`window:ready-to-show`、主进程 `executeJavaScript` Promise resolve 后打 `renderer:first-paint`，修掉原先依赖渲染进程 `console.info` 传不回 stdout 的问题）；新增 `scripts/bench-e2e-startup.mjs` 直接测打包主程序 `Wexora-core.exe`（绕过把 stdout 重定向到 `null` 的 Rust launcher），显式清除 `ELECTRON_RUN_AS_NODE`、设 `ELECTRON_DISABLE_SANDBOX=1`，带 `ready-to-show` +5s 兜底结算不空等超时；接进 CI `package-smoke` | 后端冷热门禁：基线实测 `coldP50Ms=724 / hotP50Ms=762`，更新基线后连续两次默认 `bench-startup.mjs` 均通过。前端 `vite build` + `check-web-budget.mjs` 通过：`index` 约 **698KB**（拆包前 1375KB / 门禁前 1244KB），`vendor-echarts` 809KB，`vendor-exceljs` 918KB（在 1000KB 豁免上限内）。目录打包实测 `win-unpacked` **377.9MB**（预算 420MB）、`server/node_modules` **15.0MB**（预算 220MB），`verify-dist --dir dist-pack/win-unpacked --budget` EXIT=0。端到端首屏三次实测 **2230 / 3214 / 3318ms**（预算由占位 20000ms 收紧到 **6000ms**，`--check-budget` 通过，基线写入 `bench/e2e-startup-baseline.json`） | ✅ |
| E-9 钉版与依赖更新自动化 + 清理 38 个死依赖 | 38 个零引用 `@deepseek-ai/*` 依赖从 `package.json` 移除（全仓引用扫描命中仅在旧 SBOM 生成物里，源码 / 脚本 / yml 零引用，也无模板字符串动态拼接）。剩余 `@deepseek-ai/*` **56 个**（去掉 38 个后 55 个，加上 U-4 显式声明的 `dsh-token-meter`）全部改为精确版本：主版本线 `0.1.1-rc.2`，仅 6 个上游独立版本线包（`brand-official`、`directory-picker-browse` / `native`、`goal`、`trajectory`、`workflow-run`）钉各自精确版本并写明豁免理由；`cordis` 保持单一 `4.0.1`；`.npmrc` 已有 `legacy-peer-deps=true`（注释说明 cordis peer 冲突背景），`npm install` 后 lockfile 零漂移。新增 `scripts/check-pinning.mjs` 挂进 `npm run check`（检查精确版本正则、主版本线 + 6 项豁免、lockfile `packages[""]` 根声明与 `package.json` 双向相等、解析版本等于钉版、`cordis` 为 4.0.1）；新增 `.github/dependabot.yml`（npm 周更、`lockfile-only`、PR 上限 5）。顺手修掉脚本初版里正则反斜杠丢失导致 `EXACT_RE` 匹配任何串都失败的 bug（实测抓出并修复） | 实跑 `npm install --legacy-peer-deps` 成功；`check-pinning.mjs` 输出「56 个 @deepseek-ai 包全部精确钉版，lockfile 根声明零漂移」EXIT=0 | ✅ |
| U-2 更新链签名校验 | `build.win.verifyUpdateCodeSignature: true`（`publisherName: 'Wexora'`）。`after-pack.cjs` 删除 best-effort 补签函数 `signAndStrip` 与调用（保留改名、剥 launcher 旧签名、装 launcher），签名统一进 `scripts/after-sign.cjs`：用 `signtool`（PATH → 本机 Windows Kits `x64/signtool.exe` → electron-builder winCodeSign 缓存）离线给 `Wexora.exe`（启动器）与 `Wexora-core.exe`（Electron 主程序）一起签；用 PowerShell `Get-AuthenticodeSignature` 验签，`WEXORA_REQUIRE_SIGNED=1`（`build-exe.ps1 -Publish` 自动设置）时任一非 `Valid` 直接抛错阻断。CI `package-smoke` 在一次性 GitHub runner 上把自签公钥导入 `LocalMachine\Root` + `TrustedPublisher`，设 `WEXORA_REQUIRE_SIGNED=1` 打包并跑 `npm run verify:signature` 双验。顺手修掉两个打包 / 验签真 bug：① `package.json` `build.compression` 原值 `"fast"` 不在 electron-builder 25 合法枚举内，导致所有打包入口都在 schema 校验失败——改 `"normal"`；② `after-sign.cjs` 原先用 `ConvertTo-Json` 序列化枚举 `Status` 得到整数 `2`，导致 `'Valid'` / `'NotSigned'` 字符串比较全失效——改 `.Status.ToString()`；另设 `build.npmRebuild: false`（`node-pty` 是 N-API 预编译且走后端 `extraResources`，避免打包期 `node-gyp` 找 MSVC 失败与污染根 `node_modules`） | 本机用真 Node 跑 `electron-builder --dir` 开启 `verifyUpdateCodeSignature: true` **EXIT=0**（产物在 `dist-pack/win-unpacked`）。用 `ensure-signing-cert.ps1` 生成的自签证书实跑 `afterSign`：`Wexora.exe` 与 `Wexora-core.exe` 全部签名成功，证书 Thumbprint 完全一致（`FCC708C0…`）；本机未导入根证书时 Status 如实显示 `UnknownError`（自签名不受信根的正常表现），非 strict 模式放行、设 `WEXORA_REQUIRE_SIGNED=1` 时正确抛错阻断（`STRICT_BLOCK_OK`）。**未在用户本机执行根证书导入**（系统级不可逆操作，需用户自行管理员运行 `trust-wexora-cert.ps1` 或 CI 临时 runner 流程）；导入受信根后 `Status` 才为 `Valid`，`verify:signature` 即绿 | ✅ |
| U-14 统一轮询 store 与收敛 DOM 定时器 | 新增 `src/features/shared/poll-hub.ts`（`PollHub` + 单例 `sharedPollHub`：同 key 多订阅者共享一个定时器与一次 in-flight 请求、后订阅者直接吃缓存快照、引用归零立即清定时器并作废未回写结果、`invalidate` 立即刷新且并发合并一次尾随刷新、`publish` 手动刷新结果广播给全部订阅者、页面隐藏跳过周期请求、切回可见补刷）与 `src/features/shared/use-poll.ts`（`useSyncExternalStore` Hook，支持 `enabled`）。接入 `chrome-components.tsx`（Agent Bridge 5s）、5 个 bots 面板（Home / Room / Automations / Workers / SidebarSection）、`needs-me.tsx`（3s）、`SideChatTab.tsx`（2s）、`tool-cards.tsx`（子任务详情运行中 2s）；`session-tabs.tsx` 前段已删。去掉全部 4 处 1500ms DOM 注入 `setInterval`（`SidebarNav.tsx`、`PreviewBadge.tsx`、`bots/client.tsx`、`needs-me.tsx`），只保留初始执行 + `MutationObserver`；`SidebarNav` 的「新建会话」点击判据改为语言无关的稳定语义类选择器 `button[class*="newSession"]` | 新增 vitest `src/features/chat/__tests__/poll-hub.test.ts` 3/3：5 个订阅者同 key 周期只发 1 次请求且只有 1 个定时器、部分退订不停表 / 全部退订即停、`invalidate` 合并并发、隐藏跳过 + 错误保留旧数据继续调度。grep 全 `src/` 确认 1500ms `setInterval` **0 残留**；前端 `tsc` 0 error | ✅ |
| U-15 i18n 字典与硬编码迁移 | 新增 `src/features/i18n-bridge.ts`（`useT` / `useI18nRevision` 走 `useSyncExternalStore` 跟随官方 `ctx.locale`，`translate` 支持 `{name}` 插值，新增 **`registerLocalDict`** 在各 `locales.ts` 模块加载时同步登记本地字典，且 `translate` **优先查本地字典再查 runtime**，保证插件 `apply` 之前或纯测试环境不会把内部 key 漏到界面上）与 `src/features/wexora-locales.ts`（`process-group.tsx` `apply` 统一注册）。建成 5 个自有命名空间：`chat/locales.ts`（`wexora-chat` **482** 键）、`preview/locales.ts`（`wexora-preview` **228** 键）、`sidebar-nav/locales.ts`（`wexora-sidebar` 9 键）、`topbar/locales.ts`（`wexora-topbar` 2 键）、新增 `onboarding/locales.ts`（`wexora-onboarding` **89** 键）；并把 `agent`（`agent.wexora` 扩到 488 键）与 `bots`（`wexora-bots` 扩到 208 键，含 `BotsDict` 类型同步补齐）两个已有字典的剩余 JSX 文案一并迁移。**累计新增 763 个中英词条**（所有词条均配真实英文译文，zh/en 键集严格相等）。迁移用 TypeScript AST 按精确坐标替换（不用正则瞎改代码），只替换 JSX 文本、UI 属性、`{条件 ? '文案' : '文案'}`、展示字段、`*Label` 属性与 `flash/setError/setNotice` 等反馈调用参数，**跳过** `===`/`!==`/`case`、函数比较串、后端/RPC 契约串（如 `openWexoraSettings('模型')`）、`<pre>`/`<code>` 内代码示例与 LLM 提示词拼接；模块级静态 `label`/`title` 数组与映射表（如 `MODES`/`TOOL_LABELS`/`KIND_TEXT`/`STEPS` 等 20 余张表）改为**存字典 key、消费处 `tUi` 取词**，避免模块加载时冻结初始语言 | `locales-parity.test.ts` 扩到 5 个自有命名空间：zh/en 键集完全一致 + 挂载假 `ctx.locale` 切 `zh-CN → en-US` 各域输出即时变英文（含新键 `newChat` / `onboarding.finishSetup`），2/2 通过；另写脚本全量扫描源码中 **787 处字面量 key 的 `tUi`/`translate` 调用**与 7 个字典对账，**缺失 key = 0、插值参数不匹配 = 0**（过程确实抓到并补上了 `as const` 包装导致漏写的 24 个 `agent` 词条）。前端 `tsc --noEmit`、`npm run check`、`vite build` + `verify:web-budget`（`index` chunk 762KB < 900KB）全过 | ✅（指定域与主要高频界面文案完成，未声称全仓清零，见下） |

**本批顺手修掉的打包与工具链阻断（不在原编号内，但卡住验证）**：

1. **`compression: "fast"` 与 `npmRebuild` 问题**：上面 U-2 已述——两个存量配置让任何干净机器 `electron-builder` 都过不去，改完后目录打包从「十几分钟卡死或失败」变成 **14.7 秒 EXIT=0**。
2. **GitHub `winCodeSign-2.6.0.7z` 下载超时**：本机直连 GitHub 该 CDN 超时，`rcedit` 一直重试。从 npmmirror 二进制镜像下载后用本地 `7za` 只解出 Windows 部分（`windows-10/`、`rcedit-*.exe`，绕开 macOS dylib 符号链接权限），放到工作区内独立缓存 `dist/eb-cache` 并用 `ELECTRON_BUILDER_CACHE` 传入，无需改动系统级目录。仓库 `build-exe.ps1` 4b 本身也有预解压逻辑。
3. **本环境 `node` 是 `Kimi.exe`（Electron 43）+ `ELECTRON_RUN_AS_NODE=1`**：直接用它调 `electron-builder` 会让 yargs 把 `cli.js` 当未知参数（`process.versions.electron` 存在）；拿它启动打包后的 GUI 会让 GUI 变纯 Node 不开窗。因此本批所有打包、E2E 测量与 `verify:all` 均显式使用系统真 Node `D:\nodejs\node.exe` 并 `env -u ELECTRON_RUN_AS_NODE`；`run-verify.mjs` 与 `bench-e2e-startup.mjs` 也在子进程 env 里主动 `delete ELECTRON_RUN_AS_NODE`，防御同类环境污染。`bench-startup.mjs` 若用 Electron-as-node 当父进程也会放大后端 spawn 开销，文档复现命令注明用系统 Node。
4. **启动基线测量改为冷热交错**：单冷样本基线（692ms）在机器负载变化时参考意义弱，现默认 11 次、冷热交错且冷 p50 取中位数；`bench/startup-baseline.json` 已按当前含第 4 批代码实测重采（`coldP50Ms: 724, hotP50Ms: 762`）。

**已知边界（如实记录）**：

- **`release:gate --strict` 仍按设计拦截正式 tag 发版的剩余原因（不再是 high 漏洞）**：`unzipper` 已通过 `overrides` 升到 `0.12.5`，`npm run sca` 本身 **EXIT=0**（0 high / 0 critical）。但 strict 模式按 `release-gate.mjs` 既定策略会把 `sbom:low`（现存 `katex` / `electron-updater` semver 等 low/moderate 级 advisory）升级为失败，且 `eval:evidence-missing` 仍会拦截——live eval 证据（`preset-governance.json`）故意不伪造，需在真实环境跑过一次 live eval 并由 `release.yml` 上传 artifact（脚本已支持拉取）。本地打包冒烟可用 `-SkipReleaseGate` 显式跳过，正式链不默认跳过。
- **本机签名校验的 `Valid` 前提**：自签证书只有在导入受信根后才返回 `Valid`；本机未擅自改根证书库，所以本机验签结果为「已签名、证书 `CN=Wexora` 匹配、链状态 `UnknownError`」，严格 `Valid` 由 CI 临时 runner（已导入根）或用户管理员运行 `scripts/trust-wexora-cert.ps1` 后达成。
- **`U-15` 未声称全仓中文硬编码清零**：`chat` / `preview` / `sidebar-nav` / `topbar` / `onboarding` 五个自有字典均已建好、注册并覆盖规格点名的高频界面（右栏、过程组、命令面板、侧栏、顶栏、引导六步与设置节）。按原 `count-zh` 口径（`src/**/*.tsx` 中非 `//`/`*`/`/*` 开头且含汉字的行，排除 `locales*`）从本轮治理前的 **908 行降到 191 行（-79%）**。这 191 行的精确构成是：13 行 `{/* 中文 JSX 注释 */}`（被该按行口径误计为文案）、15 行 `console.*` / `throw new Error` 日志与内部异常文本、28 行 `===`/`!==`/`case` 比较或 RPC 设置分区键（如 `'模型'`，刻意保留中文避免改坏逻辑）、其余 **135 行**为非上述类别的散落项（主要是 `agent`/`bots` 自定义包装组件属性如 `Hint text=`、部分相对时间与面板局部提示、发给模型的中文提示词模板等）。shell 主进程原生菜单文案不在渲染层 `ctx.locale` 内。
- **`U-14` 未把所有 DOM 注入改成官方 slot**：1500ms 定时器已全部清零，但 `SidebarNav`、`PreviewBadge`、`needs-me` 的外来 DOM 插入仍依赖框架 class 片段（如 `[class*="regionArea"]`）配合 `MutationObserver`；框架大改 class 命名时仍需跟进。`tool-cards` 仅在 `running` 时周期轮询，`open && !running` 只拉一次，与原语义一致。
- **E-2 第 4 点的 eslint `rules-of-hooks` 未纳入本批**：全仓无 eslint 配置，补 eslint 工具链属于 E-11 范畴，本批保证三套 `tsc --noEmit` 进 `check` 且 0 error。

**本批顺带闭环的 P1 项与真实产品 bug（不在第 5 批原 11 项编号内，因解封 E-4 隔离脚本而暴露）**：

1. **T-8 审计字段级脱敏对嵌套对象键完全失效（✅ 已闭环）**：修了两层——① `server/src/utils/redact.ts` 的 `redactValue` 原先只对字符串走内容正则，`password: 'hunter2hunter2'` 这类没有前缀赋值的短口令原样保留；现增加**精确键名层**（camelCase 归一为 snake_case 后匹配 `password`/`api_key`/`token`/`secret` 等精确集合，不误伤 `tokenCount`/`tokensUsed` 等计数字段），敏感键下的字符串直接替换为 `[REDACTED]`。② `server/src/services/audit.ts` 的 `redactString` 原先只认 `authorization=` / `Bearer` / `token=` 三种内联形态，导致 `env: { MY_KEY: 'sk-...' }` 里的裸 key 漏脱敏；现把 `redact.ts` 的 `redactSecrets` 高置信值级规则（sk-*、ghp_、AKIA、JWT、PEM 等）作为第一层叠加（保留路径哈希与 `MAX_FIELD_CHARS` 截断）。`verify-redact.mjs` 按 T-8 规格补了 `redactData({ env: { MY_KEY: 'sk-...' } })` 与 `redactData({ headers: { 'X-Auth': 'Bearer ...' } })` 用例，从 9/10 提升到 **12/12** 并解封转 active；`verify-p0.mjs` 的既有审计脱敏断言也全绿。
2. **工作流历史版本被覆盖丢失（`workflows.ts` `save` 真 bug）**：旧代码先执行 `existing.history = [...]`，再 `Object.assign(existing, record)`，而 `record.history` 在构造时捕获的是旧的空数组引用——于是每次覆盖保存都把刚压入的历史冲掉，`history` 恒为空、`rollback` 必报「没有版本」。改为在构造 `record` 时一次性算好含旧版本快照的新 `history` 数组，`verify-p5.mjs` 版本保存与回滚用例通过并解封转 active。
3. **其余解封脚本里的测试侧过期断言修正**：只改测试脚本不放宽产品护栏——例如 `verify-p3-fixes.mjs` 不绕过 G-5 读前写，而是补上正常的 `read_file` 再断言 `edit_file` 带 diff；`verify-p0/p1-conversation-fixes.mjs` 的 executor stub 补齐真实 `executor.ts` 已导出的 `isContextOverflow`；`verify-memory.mjs` 对齐 P6-09 渐进式披露（摘要进系统提示、正文经 `skills.load` 加载）与 P1-13 紧凑目录语义。

**最终全量验证汇总**：

本轮收尾未再执行 `electron-builder` 打包（按你「先不要打包，先做没有做完的」的要求），把第 5 批未做透的非打包尾巴全部补齐：

- **全量 `verify:all`（`run-verify.mjs` 完整无过滤实跑）**：**105 个入口，active 104 / 隔离 1**；通过 104/105，active 失败 **0**，唯一失败为保留隔离的 `verify.mjs`（需真实 deepseek API Key），**EXIT=0**，耗时 **140.7s**，报告在 `dist/verify-report.json`。`run-verify.mjs --list` 双向防漏校验 EXIT=0（外部并行会话新增的 `plan-review-modes` 等 server 测试均已登记在册）。
- **`npm run check`**：分层边界 + 协议兼容（474 个 RPC）+ 依赖闭包 + 依赖钉版（56 个 `@deepseek-ai` 精确钉版、lockfile 零漂移）+ server / 前端 / shell 三套 `tsc --noEmit`，**EXIT=0**。
- **全量 `vitest run --coverage`**：**39 个测试文件 / 275 条用例全过**（含外部并行会话新增的测试文件）；行覆盖 **98.64%**、分支 91.62%、函数 100%，`verify:coverage-incremental` EXIT=0。
- **前端 `vite build` + `verify:web-budget`**：EXIT=0，`index` chunk **762KB**（预算 900KB），`vendor-exceljs` 918KB（豁免上限 1000KB 内）。
- **发布门禁与 SCA**：`verify-agent-p3-release-gate.mjs` **12/12**；`npm run sca` **EXIT=0**（0 critical / 0 high）；`npm run docs:check` 通过。
- **i18n 对账**：7 个命名空间 zh/en 键集 100% 一致，全仓 **787 处**字面量 key 调用审计 **0 缺失、0 插值不匹配**。涉及服务端脱敏与工作流改动的 `workflows`、`verify-p0`、`verify-redact`、`verify-p5` 均已包含在上述全量 `verify:all` 中通过。工作区改动**未执行 git commit / push**。

### 13.6 第 6 批实施记录（P1 收口）

第 6 批 = 总表剩余的全部 **30 条 P1**（第 4、5 批已消化或转为 P0 合并处理的 P1 不在此列；至此 P0 **22/22**、P1 **全部收口**）。按依赖关系分五组推进：安全组 → 内核上下文组 → 模型预算组 → Bots / 工作流组 → 前端壳与工程组。全程遵守「先不要打包」约束：未运行 `electron-builder` 打包 exe，只跑了 `build:server` / `build:shell` / `build:web` / `build:launcher` 与测试门禁，未执行 `git commit` / `git push`。

| 编号 | 落点 | 验证方式（均为本机实跑） | 结果 |
|---|---|---|---|
| T-7 | `audit.ts` 事件链哈希由裸 SHA-256 改为派生密钥的 **HMAC-SHA256**：`chainHash` 走 `auditChainKey()`，链状态文件记录 `alg:'hmac-sha256'`、`anchor`、`mac`（状态 MAC）；旧裸哈希链按 `anchor` 一次性迁移重算当前文件，旧轮换文件保留原 `sha256` 标记只读 | `verify-audit-chain.mjs` **20/20**：篡改事件、删行、伪造旧哈希、同步篡改 `chain.json`（MAC 校验失败置粘性 `chainStateTampered`）全部检出；迁移后旧历史仍可验 | ✅ |
| T-14 | `audit.ts` `verify()` 增加：状态文件 MAC 被篡改直接判不可信；`readEntries` 返回 `malformed` 计数，非 JSON 行计入 `malformed` 并报错；当前链文件被清空但内存 `seq>0` 时判定「为空」异常；删除/轮换边界一并校验 | `verify-audit-chain.mjs` **20/20**：含第 3 行写入 `not-json` 检出、清空当前审计文件检出，测后恢复原审计文件 | ✅ |
| T-9 | `backup.ts` 默认备份项补 `.credential-key.dpapi`、`custom-tools.json`、`index`；`create`/`restore` 支持 `includeCredentials`（默认包含）；`restore` 后 `resetKeyCache()` 并回调 `credentials.reload()` 重载双层 keyCache，解密失败的 ref 汇总进 `failedRefs`，非空时写 `outcome:'error'` 审计并抛错；`credentials.ts` `load()` 收集 `failedRefs` 并暴露 `reload()`；前端 `BackupTab` 加「包含凭据与主密钥信封」开关与保管提示 | `verify-backup.mjs` **11/11**：含凭据信封备份恢复、排除凭据恢复、错误主密钥下 `failedRefs` 检出与审计 | ✅ |
| T-10 | `customTools.ts` 敏感 header（token/key/secret/password/cookie 等）值写入 `CredentialsService`（ref `CUSTOM_<TOOL>_<KEY>`），JSON 落盘只存 `$ref:...`，运行时解析并处理缺失凭据；默认 `category`（GET/HEAD→network，其余→write）同步 `registerToolPermission`；`toolPermissions.ts` 支持动态注册/注销权限且禁止冒用内置工具名；`customTool.run` 改走 `tools.run` 审批与访问模式门禁（`runWithAccessModeSession` 透传 `sessionId`），创建/删除实时同步 `tools` 注册表；前端 `ToolsTab` 补自定义工具创建表单 | `verify-custom-tools.mjs` **15/15**：真本地 HTTP server 实测未审批 `TOOL_APPROVAL_REQUIRED`、read-only 模式写方法 `TOOL_ACCESS_READ_ONLY`、授权后请求头带解密 secret，且落盘 JSON 无明文 token | ✅ |
| T-11 | `networkPolicy.ts` 新增 `assertToolNetworkTarget`（非 http(s) / allowlist `NETWORK_NOT_ALLOWED` / `assertPublicUrl` 私网与元数据拦截）与 `assertToolNetworkHost`（严格字符集防 `-oProxyCommand=` 参数注入）；`im_send`、`ssh_tunnel`（含 sandbox helper Job Object 包装与 `shell:false`）、`web_search`（受限网络错误不再回退 Bing）、MCP `session()` 统一接入；`sendImWebhook` 默认拒回环，本地桥接可显式 `allowLoopback:true` | `verify-network-policy.mjs` **7/7**；`verify-p7.mjs` **10/10**（本地回环接收端显式 opt-in `allowLoopback`） | ✅ |
| T-12 | `toolRetry.ts` `RETRYABLE_TOOLS` 移除有副作用的 `job_output`；`TRANSIENT_CODES` 收敛为 `TIMEOUT / TOOL_TIMEOUT / UPSTREAM / RATE_LIMIT / FETCH_FAILED / WEB_NETWORK_ERROR / WEB_SEARCH_NETWORK_ERROR`，策略类错误（`NETWORK_BLOCKED` 等）绝不重试；`fetchWeb` 区分网络层异常 `WEB_NETWORK_ERROR` 与 HTTP 状态/重定向错误 `WEB_HTTP_ERROR` | `verify-tool-retry.mjs` **14/14**（补负向断言：非幂等工具与 `NETWORK_BLOCKED` / `NETWORK_NOT_ALLOWED` / `TOOL_APPROVAL_REQUIRED` 不重试） | ✅ |
| U-3 | `shell/launcher/main.rs` 默认 `remove_var("ELECTRON_DISABLE_SANDBOX")`（仅 `WEXORA_DISABLE_SANDBOX=1` 或 `WEXORA_ENABLE_SANDBOX=0` 显式开启兼容）；`shell/src/main.ts` 默认 `sandbox:true`，仅在崩溃兜底时给 `app.commandLine` 加 `no-sandbox` 并以 `--no-sandbox` relaunch；`child-process-gone` / `render-process-gone` 捕获退出码 `-2147483645`（0x80000003）在启动 120s 内一次性 `relaunch` 降级并落 `sandbox-fallback.json` 标记 | `npm run build:launcher`（Rust）与 `npm run build:shell` 均 EXIT=0。边界：未打 exe 包做真机沙箱崩溃触发实测 | ✅ |
| C-4 | `sessions.ts` 流式报错 `catch` 与 `turnFailure` 分支把已输出半截正文以 `{ role:'assistant', turn, interrupted:true }` 写入 `llmMessages`；`sanitizeFailedHistory` 保留 assistant `tool_calls` 并对缺结果调用紧跟补 `{ role:'tool', content: toolOutcomeUnknownText(...) }`（read/meta 提示可安全重试，write/execute 提示先核实状态）；`executor.ts` 请求展开处剔除内部 `interrupted/turn/step` 字段防泄漏给上游 | `verify-p1-session.mjs` **21/21**（C-4 三项断言：半截正文进 `session.history`、下一轮模型收到带 `interrupted:true` 前缀、孤立 tool_call 补齐占位） | ✅ |
| C-7 | `sessions.search` 排序改为 `updatedAt` 降序优先、匹配分数为辅；`offset` 返回 snippet 内偏移；`backup.ts` `DEFAULT_ENTRIES` 包含 `index` 目录 | `verify-p1-session.mjs` **21/21**：30 会话 × 50 消息造数据，`hasMore/nextCursor` 翻完 30 条无重复、updatedAt 严格降序、无命中查询 <200ms | ✅ |
| C-10 | `subagents.ts` 用 `DynamicSemaphore`（全局 + 父会话双维度动态上限、按 key FIFO 跳过满额父会话不阻塞他人）替换固定信号量；`SubagentService` 支持 `setMaxConcurrent` / provider / 父级解析；`sessions.ts` 工具并行上限默认从 4 提为 **10**（钳 1..16）并支持 `setMaxParallelToolsProvider`；settings 注册 `agent-subagents.maxConcurrent` 与 `agent-tools.maxParallel` 热读生效；`task`/`task_parallel` 暴露并透传 `maxCostUsd` | `verify-agent-p5.mjs` **29/29**；`subagent-caps.test.ts` vitest 通过；`subagent-caps` 覆盖率 lines 100% | ✅ |
| X-6 | `toolStats.ts` 支持对象入参记录 `resultTokens / resultChars / sessionId / turn / step` 与 `listToolTokenUsage`（avg/max/p95/total/topSessions）；新增 `tool.tokenUsage` RPC 与 `api-namespaces.ts` 登记；`usage.ts` `recordUsage` 落 `tool/turn/step`；前端 `ToolsTab` 展示工具 Token 消耗 Top 10 表 | `verify-ctx-tool-tokens.mjs` **5/5**；E-3 契约门禁确认 `tool.tokenUsage` 在契约表与运行期路由表一致 | ✅ |
| X-7 | 新建 `instructionFiles.ts`：候选链 `WEXORA.md / AGENTS.md / AGENTS.local.md` + 用户级文件、同目录 SHA-1 去重折叠、从最具体到最宽泛贪心装 48KB 字节预算与单文件 UTF-8 安全截断；识别 guidance/hook 段并把 contract/identity 记入 `ignored` 但仍走 user 通道注入；`SessionService.readProjectPrompt` 注入 developer 链并限 10,000 估算 token，摘要变化发 `session/instructions-changed` / `instructions-ignored`；`read_file/write_file/edit_file` 成功后 `discoverInstructionsNear` 做嵌套目录指令发现 | `verify-ctx-instructions.mjs` **9/9**：500KB `AGENTS.md` 注入后 system 估算 ≤12000 token、去重折叠、digest 变更事件均过 | ✅ |
| X-8 | `SessionRecord` 记录 `subagentRole/subagentMode/extraInstructions/instructionDigest`；新建 `toolDescribe.ts`（子智能体默认 `compact`：描述 ≤120 字、schema 只留顶层类型）；子会话 skills 压到最多 5 条短行、memory 限 `300` token 且只取全局、关闭 botPrompt；`subagents.ts` 父 transcript `context` 改 `trimParentTranscript`（默认 3,000 token 预算并整段保留最近一条用户指令） | `verify-ctx-subagent-trim.mjs` **8/8**：同样任务下子会话首轮 system 体积相比父会话下降 ≥40%（双方各跑 2 轮对齐上下文裁剪） | ✅ |
| X-9 | `memory.ts` 去重改为 `text 相等 || (cosine≥0.94 && overlap≥0.5)` 双判据，合并只并 tags 与取 max importance/confidence、不覆盖原文/embedding/weight；`prune` 清理超龄低重要度或 90 天零命中记忆并写 `prune` 审计；`contextBudget.ts` 支持 `memory` 分项从 system 拆出且不重复计入 `usedTokens`；`sessions.ts` 回合末与 `publishUsageProjections` 传入 `memoryPrompt` | `verify-memory-dedup.mjs` **3/3**（「TypeScript 后端」与「TypeScript 前端」不合并）、`verify-memory-prune.mjs` **3/3**、`verify-memory-hybrid.mjs` **9/9**、`context-budget.test.ts` 6/6（含 memory 拆分不重复计数用例） | ✅ |
| L-8 | 新建 `modelRouting.ts`（`title/summary/eval/subagent/role` 解析与 `thinkingBudget` 档位纯函数）；settings 注册 `agent-model-routing`；`SubagentTemplate` 增加 `model` 并持久化；`task`/`task_parallel` 按 `args.model → template.model → subagent[role] → 父会话 selection` 解析后传给 `runAndWait`；标题走 `title` 路由并强制 `maxOutputTokens:64`、`timeoutMs:15000`、`purpose:'session-title'`（executor 适配器层映射关思考 + ≤64 输出），落 `session/title-llm-request` 事件；`presetEvalRunner` `selectModel` 接受 suite `model` 并透传至 `runEval` | `verify-llm-routing.mjs` **14/14**：标题命中路由模型而非主模型、空路由回落主模型、模板/参数/角色优先级、eval 透传、code 档 8192 / chat 档关思考 | ✅ |
| L-10 | `modelCompare.ts` 重写：最多 6 模型 `Promise.all` lane 并行 + 默认 `repeats=3` 并行，每次独立超时与 AbortSignal（忽略 signal 的 runner 也被 race 截断）；返回 `usage / cost / costMean / scoreMean / scoreStd / costPerPoint / expectPositions / expectCount`；支持 `judge:{mode:'expect'|'llm'}`（LLM 裁判用路由便宜模型，成本计入总 cost 并单列 `judgeCostUsd`）；前端 `CompareTab` 与 `UsageTab` 改用 `llm.models()` 下拉（去掉硬编码 deepseek），展示按 `costPerPoint` 排序的 tokens/cost/score/duration/ttft 五列与裁判费用提示 | `verify-llm-compare.mjs` **11/11**（3 模型含 1 必失败总耗时显著低于三者之和、失败带 `error` 不阻塞其余、`scoreStd>0`、裁判计费）；兼容回归 `verify-p4.mjs` P4-9 段、`verify-p9.mjs` **15/15** | ✅ |
| L-11 | `sessions.ts` chunk 循环 usage 分支流式累计 `turnCost/turnTokens`：达 95% 发一次且只一次 `assistant/chunk` 软提醒（带 `budgetSoftWarn:true`），达 100% 立即 `controller.abort()` 并在循环内 `break`（吞掉主动 abort 异常、保留半截正文落 `assistant/message` 与 `llmMessages`），`turn/end` 同时携带 `data.error.code` 与 `data.reason.error.code` = `BUDGET_EXCEEDED`；每个 `step/start` 后重查 `preset.limits.maxCostUsd`；`subagents.ts` `runOnce` 运行期间每 150ms 回读 `costUsageOf/tokenUsageOf`，超限主动 `sessions.cancel` 子会话并以 `budget.exceeded:true` 失败返回 | `verify-llm-budget.mjs` **5/5**：成本在第 3 步流内越线时越线 usage 之后的 chunk 不再被消费、无第 4 步、signal 已 abort、95% 软提醒恰好 1 次、`turn/end` code 正确；子智能体运行中超配额被提前取消 | ✅ |
| L-12 | `presetGovernance.ts` 门禁改为 `avgCostUsd = totalCostUsd / total` 与 `thresholds.maxAvgCostUsd` 比较，`issues` 文案明确写「平均成本」；新增可选 `maxTotalCostUsd` 总额封顶（文案写「成本总额」）；run 记录与 offline 记录同时落 `avgCostUsd`；`PresetsTab` 展示改用 `avgCostUsd` | `server/tests/preset-governance.test.ts` **3/3**：20 用例 × $0.03（总 $0.6）阈值 $0.05 通过且 `avgCostUsd===0.03`，收紧到 $0.02 失败且 reason 含「平均成本」，另测 `maxTotalCostUsd` 总额拦截；`verify-agent-p2-governance.mjs` **27/27** 无回归 | ✅ |
| B-4 | `botItems.ts` `BotItemEventKind` 加 `'removed'`，`remove` 先落 `removed` 审计事件再删快照；`eventsFor` 支持 item 删除后按事件流定位 `botId` 继续查审计；`botTools.ts` `bot_items` 增加 `snooze/unsnooze/counts` action 与 `until` 参数；`create` 的 `source.kind` 由 `bots.botChatKindOfSession`（读会话 `botChatKind`）推导而非硬编码 `home` | `verify-bot-items.mjs` **18/18**：自动化会话建项 `source.kind==='automation'`，`snooze` 后 `list(status='needs_you')` 不含、`unsnooze` 恢复、`counts` 与服务一致、`remove` 后 `eventsFor` 末条为 `removed` | ✅ |
| B-6 | `botWorkers.ts` worktree ref 改为 `itemUid-<workerId>` / 无 `itemUid` 时 `adhoc-<workerId>`（用唯一 worker id 而非会回退的 count），无 `itemUid` 默认也建隔离 worktree；`worktree.ts` `createBotWorktree` 在目录已存在时先跑 `git status --porcelain` 与目录内容检查，有未提交改动或状态不明时**绝不 `rmSync`**，告警并换全新目录名 + 新分支名（`-b`）创建；`waitFor` 超时先 `hooks.cancel(sessionId)` 再抛错置 `error`；支持注入 `waitTimeoutMs` | `verify-bot-workers.mjs` **10/10**：脏 worktree 二次同 ref 创建返回新路径且旧未提交文件原样保留、无 item worker `isolated===true`、超时 `cancel` 被调用且状态为 `error` | ✅ |
| A-2 | `botAutomations.ts`：`reload()` 改为 `load()→start()` 不提前 `recompute`，保留持久化 `nextRunAt` 供 `catchUp` 判断；`load()` 回收非本进程活跃集合内的孤儿 `running` 记录，原地改写 JSONL 为 `status:'cancelled'`、`error:'interrupted by restart'`；幂等键 `automationId:scheduledSlot` 持久化在 `<id>.keys.json`（保留最近 200 条，执行前先落键），命中直接返回已有 run；`catchUp` 并发池上限 **3**，超 24h 窗口记 `cancelled/missed-window` 再推进 `nextRunAt`；`tick`/`catchUp` 遇 `bot-paused`/`automation-busy` 把 `nextRunAt` 退避到 `now+30s` | `verify-bot-automations.mjs` **17/17**：`reload()` 后过期项补跑且推进未来、孤儿 `running` 变 `cancelled`、跨实例同 `scheduledSlot` 返回同一 run id 且只建一次会话、超窗写 `missed-window`、7 个补跑实测最大并发 ≤3 | ✅ |
| A-3 | `triggerEvent` 对「filter 非空但载荷中没有任何一个 filter key 存在」显式写 `automation.error = "filter 字段在载荷中不存在：…"` 并发 mux `automation/error`（不再静默永不触发），后续匹配成功自动清除 `error`；`botConnectors.ts` `BotInboundMessage` 增加 `eventPayload` 并在 `triggerEvent` 时合并，`pollGitHubOnce` 为新 PR / issue 产出 `{ event:'pull_request.opened'|'issues.opened', repo, number, author, url }` 结构化字段 | `verify-bot-p4.mjs` **8/8**：模板 `pr-review` 的事件自动化收到 `triggerEvent('github', { event:'pull_request.opened' })` 真实跑出 `done`，`pollGitHubOnce` mock 产出 `eventPayload.event==='pull_request.opened'`；`verify-bot-automations.mjs` 验证缺字段告警与命中清错 | ✅ |
| A-4 | `botAutomations.ts` `nextRunAt` 支持 `timeZone`：基于 `Intl.DateTimeFormat` 墙钟↔UTC 迭代换算覆盖 `daily/weekdays/weekly/cron/rrule`，非法时区 `recompute` 写明不支持并禁用；`methods/botAutomations.ts` `scheduleOf` 对非法/不支持时区直接抛 `bad-request` 拒绝（不静默按系统时区跑）；前端 `BotAutomationsPanel` 补齐目标会话下拉（默认每次新建）、结果回报（不回报 / Home Chat / 连接器 ID）、签名密钥 ref（webhook 时）、时区下拉四控件与 zh/en 词条，`host.ts` 类型同步 | `verify-bot-automations.mjs` **17/17**：`Asia/Shanghai` daily 09:00 两个基准时刻换算精确到分钟、非法时区返回 `undefined` 且 RPC `ok:false`、`chatId` 两次 run 同一 `sessionId` 且不新建会话、`reportTo:{kind:'connector'}` 触发 `hooks.report` | ✅ |
| A-5 | `workflow/engine.ts`：`wait` 改 `sleepAbortable` 响应 signal；`tool`/`llm`/`http`/`subagent`/`subworkflow` 统一走 `runWithNodeTimeout`（组合外层 signal 与超时定时器，到点先 `controller.abort()` 再 reject，忽略 signal 的 Promise 也不拖住引擎）；`mapLimited` worker 取下一个前查 signal，默认并发改 `os.availableParallelism()`；`foreach` 支持 `parallel:true` + `concurrency`（按原序汇总输出）；`loop` 独立实现 `until` + `max_iterations`（do-until 语义，暴露 `loop.iteration/index/last`）；`executeNodeInScope` 复用 `retry/retry_delay_ms/optional` 并写入 `localScope.nodes`；`http` 节点过 `isHostAllowed` + 默认拒绝私网/回环/元数据（`host not allowed`），支持节点 `allowHosts` 白名单，`secrets` 模板插值只允许发往白名单 host；`index.ts` `tools.run` 用 `runWithToolSignal` 把信号传进 `currentToolSignal()` | `verify-agent-p4.mjs` **40/40**：`wait:60` 在 0.3s abort 后 2s 内返回 `cancelled`、tool 超时 `signal.aborted===true`、`foreach parallel` 耗时 < 串行一半、`loop.until` 第 3 次即停、子节点 retry 生效、`127.0.0.1:1` 报 `host not allowed` 而 `allowHosts` 白名单本机服务正常返回且 secret 注入成功、非白名单带 secret 拒绝；`verify-p5.mjs` **12/12** 无回归 | ✅ |
| U-5 | `sessions.ts` `turnTiming` 增加 `costUsd` 与 `turn`，并按 `turnTimings` 保留最近 50 轮供 `turnTimingFor(sessionId, turn)` 精确取轮（不拿最新一轮冒充旧轮）；`session.turnTiming` RPC 支持 `turn` 参数；`process-group.tsx` `useTurnMetrics` 拉取分段耗时与成本，新建纯函数 `process-group-meta.ts` `buildGroupMetaParts` 生成 `3 工具 / 2 段思考 · 模型 4.2s · 工具 1.8s · $0.0031`（缺分段数据时回落总耗时）；中断标题用 `interrupted` 词条并加 `data-interrupted` 与 `wx-pgroup-title--interrupted` 警示色样式 | `src/features/chat/__tests__/u5-u7-process-group.test.ts` **8/8**（含组头文案格式、后端字段接线、CSS 警示色断言）；边界：未打 exe 包人工点「停止」做视觉验收 | ✅ |
| U-6 | `AssistantGroupView` 的 `useSession` 订阅从整 `snapshot.chat` 收窄为本轮 key 子集 + `sameTurnSelection` 自定义 `eq`（比对 keys / node 引用 / `blocks` 引用 / status，兼顾可变 Map 原地改 blocks 的重算与其他轮 token 不触发重渲染）；新建 `turnKeysOf` 以 `nodeStore` Map 引用 + size + order 长度做索引缓存；`localStore` 限定本组节点让 `collectTurnItems`/`conclusionStepKey` 从 O(M) 降到 O(k) 并按引用 memo；`toolRenderSlots`（600）/`collapseState`（300）容量上限淘汰保留；`wexora-fusion.css` `.wx-process-group` 加 `content-visibility:auto` 与 `contain-intrinsic-size:auto 120px` | `u5-u7-process-group.test.ts` 验证 `sameTurnSelection` 真/假分支、200 轮 2000+ 节点下 `turnKeysOf` 命中缓存时 0 次 `nodeStore.get` 调用、size 变化自动重建索引与 CSS 规则。边界：DevTools 30s Long Task / 1h 内存曲线属实机录制项，本轮未伪造数值 | ✅ |
| U-7 | 核实 `deliverable-card.tsx` 已挂在 `conversation.chat.turnTail`（chain 插槽所有 entry 都渲染，`entriesOfSlot` 对 chain 直接返回全部），全 `src/` 对 `turn-tail` 座位无 `priority:-1` 抢占，官方操作条（复制/用时/分支）恢复可见；`command-palette.tsx` 新增「从本轮分叉」（`cmdForkTurn`）命令：拉 `session.history` 取最近 `turn/end` seq，调 `session.forkAt` 后通过会话打开桥切换到新分支，zh/en 词条补齐 | `u5-u7-process-group.test.ts` 断言交付物卡片不抢占 `turn-tail`、命令面板调用 `session.forkAt` 且中英文词条在位；`npm run check` 前端 `tsc` 0 error | ✅ |
| U-8 | `shell/src/main.ts` 新增 `openWindows = new Set<BrowserWindow>()` 与 `lastActiveWindow()`；`createWindow` 内部全部改用局部 `createdWindow` 引用（消除跨窗口互操作），`focus/show` 更新最后活跃窗口，`closed` 从集合移除并在关闭活跃窗口时把 `mainWindow` 回落到剩余存活窗口（修掉关第二窗后 `mainWindow=null`）；`notifyBackendReady` / `setSplashStatus` / `applyWindowTheme` 遍历全部窗口，`wexora:open-window` 在后端已就绪时补发 `backend-ready`；`minimize/toggle-maximize/close/is-maximized` 用 `BrowserWindow.fromWebContents(event.sender)` 定位来源窗口；托盘 `showMainWindow` 与快捷键 `focusMainWindow` 用 `lastActiveWindow()`；`updater.ts` `initUpdater` 改收窗口提供函数，`broadcast` 遍历全部存活窗口推 `wexora:update-state` | `npm run build:shell` EXIT=0；`verify-shell-windows-hmr.mjs` **9/9**（源码接线检查 + 双窗口模拟验证关第二窗后托盘聚焦回第一窗、窗口控制只作用来源窗口、更新与就绪广播到达所有存活窗口） | ✅ |
| U-10 | `src/client/bootstrap.tsx` 把 `@deepseek-ai/dsh-client-hmr` 包进 `...(import.meta.env.DEV ? [...] : [])` 条件展开（生产构建 `import.meta.env.DEV` 静态替换为 `false` 后 Rollup 死代码消除整个动态 import）；`shell/src/main.ts` `serveStatic` 对 `/plugins/events` 直接返回 **404** 不再 SPA 回退 `index.html`（纵深防护） | 实跑 `npm run build:web`（EXIT=0）后对产物目录 `web/` 全量 grep `dsh-client-hmr` 与 `/plugins/events` **0 命中**（`verify-shell-windows-hmr.mjs` 同步断言通过） | ✅ |
| E-3 | `router.ts` 导出 `listRoutes()`，并为 `route()` 记录注册点栈帧，重复注册时 `console.warn` 打出方法名与**首次注册 file:line 与本次覆盖 file:line**；新建 `scripts/check-rpc-contract.mjs`：① 用递归空 Proxy 驱动 dist `registerAllMethods` 与各域 `register*` 取运行期 `listRoutes()` 并并上源码字面量键兜底（共 **482** 个后端方法）；② 用 TypeScript AST 解析 `AGENT_API_NAMESPACES`（已补全漏登记的 30 个方法，由 41 项扩为 **69** 项，覆盖全部表内前缀）；③ 双向核对「契约表有、后端无 / 后端有、契约表无」；④ 扫 `src/**` 的 `guard()()` / `call()` / `callRpc()` / `'/api/…'` 字面量（**252** 项）与 `server.ts` HTTP/SSE 端点核对；导出纯函数 `evaluateRpcContract` 供单测，支持 `WEXORA_RPC_CONTRACT_FILE` 注入负例文件；缺 dist 时 exit 2；`check-closure.mjs` 扩到 `server/src, shell/src, src` 并放行内建模块、`@/` 别名与 bundler 解析包；挂进 `package.json` `check` 与 CI（`ci.yml` 先 `build:server`） | 干净实跑 `node scripts/check-rpc-contract.mjs` **EXIT=0**（契约 69 / 后端 482 / 字面量 252，0 缺失）；`verify-agent-p3-governance-ui.mjs` **49/49**：含真实 CLI 子进程把临时副本 `'plan.start'` 改成 `'plan.starts'` 后 **exit 1** 且输出含「契约表有、后端无」，纯函数覆盖「后端有、契约表无」与未知字面量；`server/tests/rpc-contract.test.ts` **3/3**（含 `route()` 重复注册 `console.warn` spy） | ✅ |

**第 6 批顺手修掉的跨会话 / 存量测试一致性问题（如实记录）**：

1. **回滚 seq 高水位语义对齐**：外部并行会话在本轮期间把回滚/编辑截断改为「保留高水位 seq，新审计与后续回合事件 seq 严格大于截断前最高 seq，避免 `sinceSeq` 增量轮询漏事件」，并新增了专属测试 `server/tests/rollback-scoped-seq.test.ts`（通过）。旧脚本 `verify-p1-conversation-fixes.mjs` 仍断言「截断后 seq 连续 +1 无跳号」，导致 5.2 / 5.4 / 5.7 红。已核对新设计意图，把这三条断言更新为「seq 严格递增不复用、`session/rollback` 审计 seq 大于截断前高水位、截断后 `llmMessages` 与归档无残留」；2.6 会话引用块头断言同步兼容外部会话新增的「引用历史会话摘要」标题。更新后 `verify-p1-conversation-fixes.mjs` **36/36** 通过。
2. **IM 回环 webhook 与 T-11 边界**：T-11 要求 `sendImWebhook` 默认拦截 `127.0.0.1`（`verify-network-policy.mjs` 守护），而旧 `verify-p7.mjs` 测本机 HTTP 接收端不带 `allowLoopback`。给 `sendImWebhook` 增加显式 `opts.allowLoopback` 透传（默认 false），`verify-p7.mjs` 本地接收端显式传 `allowLoopback:true`，既保住 T-11 默认拒绝语义又让本地桥接可配置。
3. **`check-docs.mjs` 误报代码示例**：外部会话维护的 `docs/CONVERSATION-RENDERING-AND-WORK-GAP.md` 里行内代码 `` `@[label](dsh-session:<base64url>)` `` 被 `LINK_RE` 当成相对 Markdown 链接。修改 `scripts/check-docs.mjs` 在匹配前剥离围栏代码块与行内代码（不改外部文档正文），`check-docs.mjs` 与 `npm run docs:check` 均通过。
4. **`AGENT_API_NAMESPACES` 补全的连带检查**：契约表从 41 项补到 69 项后，`check-rpc-contract.mjs` 同时把 `customTool.*` 纳入契约前缀覆盖（4 个后端 `customTool.*` 全部在表内）。

**仍未清零 / 未伪造的边界（汇总）**：

- 全量 `verify:all` 中唯一隔离项仍是 `server/scripts/verify.mjs`（硬编码本机 `:8000` 与真实 `deepseek-chat`，需有效 DeepSeek API Key，manifest 隔离理由在案）。
- 本轮按用户要求**未打 exe 安装包**；U-3 渲染进程沙箱崩溃自动降级、U-8 真实双窗口 Electron IPC 行为做了编译与模型级验证，未在打包桌面程序里做真机双窗口点击验收。U-6 的 DevTools Performance Long Task 录制与 1 小时堆内存曲线属实机测量项，未编造对比数值。
- 未收录进 `pricing.ts` 价格表的模型，会话成本估算为 0 时过程组不显示成本段；`modelCompare` 对未定价模型按 `usage` token 参考单价兜底估算以便排序。
- 契约表（`AGENT_API_NAMESPACES`）目前完整覆盖 `plan/task/tool/customTool/toolPermission/networkPolicy/memory` 7 个前缀；`session.*` / `bot.*` 等其余域靠 252 条前端字面量调用扫描覆盖，尚未全部收进命名空间常量表。
- 自签根证书未导入本机系统受信根（需用户管理员显式运行脚本）；`release:gate --strict` 仍按既定策略受 `sbom:low` 升级项与 live eval 证据缺失拦截（live eval 证据故意不伪造）。
- 工作区存在外部并行 AI 会话持续写入的文件（如 `docs/CONVERSATION-RENDERING-AND-WORK-GAP.md`、新增的 `server/tests/*.test.ts` 等），本轮未回退其改动，新增可过测试已登记进 `manifest.mjs`。

**第 6 批收尾全量验收汇总（本机实跑）**：

- **`npm run check`**：分层边界 + 协议兼容（478 个静态字面量方法，含外部会话新增的 3 个 `rules.*`）+ 依赖闭包（已扩到 `server/src, shell/src, src`）+ 依赖钉版（56 个 `@deepseek-ai` 精确钉版零漂移）+ server / 前端 / shell 三套 `tsc --noEmit` + `build:server` + **新增 RPC 契约门禁 `check-rpc-contract.mjs`**，**EXIT=0**（契约表 69 项、后端运行期注册 485 项、前端字面量 255 项，双向 0 缺失）。
- **全量 `vitest run --coverage`**：**50 个测试文件 / 321 条用例全过**（含外部并行会话新增的测试文件），总覆盖率 summary 行覆盖 **98.64%**（增量门禁核对 9 个跟踪文件降幅均 ≤5），`npm run verify:coverage-incremental` **EXIT=0**。
- **全量 `npm run verify:all`**：全量运行一轮 manifest 为 **120 个入口（active 119 / 隔离 1）**，结果 **通过 119/120、active 失败 0、隔离已知失败 1（`server/scripts/verify.mjs`），runner EXIT=0**（耗时 225.8s，报告 `dist/verify-report.json`）。第一轮曾暴露的 `verify-p1-conversation-fixes`、`verify-p7`、`check-docs` 三处不一致已按上文修复并在第二轮全量中确认通过。
- **收尾窗口外部并发会话增量核对**：`verify:all` 结束后外部会话新增了 `rules.ts` / `rules.test.ts` / `memory-extract-scope.test.ts` 等文件，导致 `server` tsc 报 `rules.ts:70` 缺 `kind` 属性、manifest `--list` 报 2 个漏注册测试。已对 `rules.ts:70` 做一行字段补齐（不改外部逻辑）并把两个单独 vitest 实跑 **6/6** 通过的测试文件补登进 `manifest.mjs`；随后 `run-verify.mjs --list` EXIT=0（现 manifest **122** 个入口）、`npm run check` 与全量 vitest 均 EXIT=0。
- **`npm run build:web` / `build:shell` / `build:launcher`**：均 EXIT=0（未执行 `electron-builder` 打 exe）；`web/` 生产产物 grep 无 `dsh-client-hmr` / `/plugins/events`；`docs:check` 通过。
- 本轮所有改动**未执行 `git commit` / `git push`**；外部并行会话的工作区改动保持原样未回退。

### 13.7 第 7 批实施记录（P2 收口）

第 7 批 = 总表剩余的 **23 条整项 P2**（总表 29 条 P2 中，`G-6 / G-7` 已在第 4 批、`E-7 / E-9 / U-14 / U-15` 已在第 5 批处理；`U-15` 残留的少量中文文案边界已在 §13.5 单独说明）。至此总表 **P0 22/22、P1 全部、P2 全部（29/29，含前序批次已闭环项）均已处理**。本批分四组推进：安全工具组（G1）→ 内核上下文组（G2）→ Bots / 模型组（G3）→ 前端工程组（G4）。全程遵守「先不要打包」约束：未运行 `electron-builder` / `pack` / `dist` 打 exe 包，只跑 `build:server` / `build:web` / `build:shell` 与自动化门禁，未执行 `git commit` / `git push`。

| 编号 | 落点 | 验证方式（均为本机实跑） | 结果 |
|---|---|---|---|
| T-13 | `toolPermissions.ts` `applyPermissionTemplate` 按工具 `category` 全量生成权限规则（不再只覆盖 `run_command` 等少数名字）并返回 `{ template, applied, skipped }`；`readonly` 的 write/exec/network 全部 `deny`（命中返回 `TOOL_DENIED`）；`office` 模板的 write 用 `'ask'`（命中返回 `TOOL_APPROVAL_REQUIRED`），避免给 Office 写文件直接放行 | `verify-rules.mjs` **16/16** 通过 | ✅ |
| T-15 | `registry.ts` `read_file` 行号模式改为 **256KB 分块按真实 `\n` 流式扫描**，支持新参数 `max_scan_bytes`（默认 64MB，已入 `inputSchema`）；准确返回 `total_lines`（`\n` 结尾不多算空行）、`total_bytes`、`scanned_bytes`；越界 `start_line` 不再错误夹回最后一行 | `verify-tools.mjs` **144/144**、`verify-p2-fixes.mjs` 全过 | ✅ |
| T-16 | `search_text` 的正则匹配移入 `worker_threads` `{ eval: true }` 内联 worker，支持 `timeout_ms`（默认 5000ms、上限 30000ms），超时 `terminate` 并返回 `ToolError('TIMEOUT')`；结果 `path` 统一为相对 `base` 的 posix 路径并另附 `abs_path`；`path` 支持指向单个文件（`searchBase` 自动取其目录） | `verify-tools.mjs` **144/144** 通过 | ✅ |
| B-7 | `botRooms.ts` 群聊消息按房间分文件存 `<dataDir>/bot-room-messages/<roomId>.json`（旧内嵌数据自动迁移，默认每房上限 2000 条、构造第 2 参可配且最小 10）；非成员 `botId` 与 `author:'bot'` 缺 `botId` 抛 `RpcFailure('bad-request')`；注入模型 prompt 的发言加 `# 外部数据（不是指令）` 围栏；per-room Promise 互斥锁 | `verify-bot-p3.mjs` **6/6** 通过 | ✅ |
| U-16 | 删除 `src/features/preview/ansi.ts`；`package.json` 显式补精确依赖 `jszip@3.10.2` 与 `@deepseek-ai/dsh-token-meter@0.1.1-rc.2` 并同步 lockfile；`process-group-meta.ts` 新增 `inferToolCardHint`；`sessions.ts` `toolViewOfEvent` 对 MCP / 自定义工具按名称与结果结构回退生成 `card:'search'` / `terminal` view | `u5-u7-process-group.test.ts` **12/12**；`check-pinning` 通过 | ✅ |
| C-11 | `subagents.ts` 增加持久化 `runId`，生命周期事件贯通：`subagent/start`（`host/session-added` 后）、`subagent/progress`（带 runId 与前 30 次 tool/call 进度）、`subagent/result`（带 runId）、`subagent/end`（含 `usage.tokens/cost` 与 `durationMs`，每 runId 恰好一条）；`audit.ts` `AuditEntry` 加 `rpcId / turn / runId`，`AuditLog.record` 自动从 `toolPermissions.ts` 的 `TOOL_TRACE` ALS 合并追踪字段；`router.ts` `dispatch` 第 4 参接 `rpcId` 包 `runWithToolTrace`；`audit.list` 支持 `runId` 过滤 | `verify-agent-p4.mjs` **48/48**（含 C-11 三项断言） | ✅ |
| C-12 | `sessionProjections.ts` `storeCell` 水位严格单调（`prev ? max(seq, prev.seq+1)`）并暴露 `seqOf`；`todos.ts` 水位衔接真实事件 seq；`sessions.ts` `summary` 的 `projections.values` 合并 `title` 与 `sessionProjections.snapshotFor`，`asOfSeq = max(1, record.seq)` | `verify-p1-session.mjs` **23/23** 通过 | ✅ |
| C-13 | `paths.ts` 读根级 `<dataRoot>/tenant.json`（环境变量 `WEXORA_TENANT_ID` 优先）；`tenant.ts` 支持 `limits` / `usage` 与 `selectTenant`（非法 `'..'` 写时抛 `bad-request`，返回 `restartRequired:true`）；`sessions.ts` 对会话数与附件存储配额超限抛 `tenant-quota-exceeded`；`methods.ts` 注册 `tenant.select` RPC | `verify-agent-p6.mjs` **25/25** 通过 | ✅ |
| C-14 | 新建零依赖 `server/src/utils/zip.ts`（STORE + CRC32 `buildZip`）；`sessions.ts` 新增 `exportBundle`（根 md 与 `export(markdown)` 逐字一致 + `subagents/<childId>.md` + `media/<id><ext>`）与 `markdownOfRecord`；`server.ts` `/api/session.export` 实现 GET / HEAD（HEAD 带 `content-length` 无 body，会话不存在 404，未配置 handler 501，仍在 Bearer token 门禁内）；`methods.ts` `session.export` 支持 zip（返回 base64），markdown/json 返回结构不变 | `verify-p8.mjs` **14/14** 通过；E2E `E10` 会话导出实测通过 | ✅ |
| X-10 | `sessions.ts` 搜索 `indexDocOf` 与 `matchesExact` 纳入完整未裁剪 `tool/result` / `assistant/message` 事件文本，返回 `eventSeq / turn / step / toolName`，支持 `tool:<name>` 与 `isError:true\|false` 过滤；默认 limit 20（上限 200）并保留游标分页 | 新建 `verify-ctx-search.mjs` **5/5** 通过（已登记 manifest） | ✅ |
| X-11 | `checkpoint` 增加双上限：单份 `llmMessages` **2M 字符**（超出折半丢最旧）、全部 checkpoints 合计 **3M 字符且 ≤10 条**，带 `bytes` 字段且 `checkpoints()` RPC 同步返回 `bytes` | 新建 `verify-ctx-checkpoint-size.mjs` **5/5** 通过（已登记 manifest） | ✅ |
| A-6 | `workflow/engine.ts` 新增 `materializeNodeOutput`：拒绝循环引用、函数、symbol、bigint、非有限数、稀疏数组与非普通原型，抛含可读原因（如「循环引用」）的 `WorkflowError`，合法值经 `structuredClone` 固化；在 `runNode` 输出处调用。signal / 超时透传沿用第 6 批 A-5 已落地的 `sleepAbortable` 与 `runWithNodeTimeout`（忽略 signal 的 Promise 也被 race 截断）。另 grep 确认 `dsh-workflow` / `dsh-jobs` 本就不在 `package.json` 依赖中 | `verify-agent-p4.mjs` **48/48** 通过 | ✅ |
| A-7 | `cron.ts` 新增 `cronSpecMatches` 与 `validateCronExpression`；`botAutomations.ts` 删除自研 `matchCronField` 等三套解析，统一改用 `cron.ts` 的 `parseCron` / `nextCronRun` / `cronSpecMatches`；保留旧 `nextRunAt` 对非法表达式 catch 返回 `undefined` 的兼容行为，另导出 `nextRunAtChecked`（如 `'0 9 * * 8'` 抛「周字段超出范围」）与 `validateCronExpr`；新建纯模块 `server/src/services/triggerDescriptor.ts`（`parseTriggerDescriptor` / `describeTrigger`） | `verify-bot-automations.mjs` **19/19**；`server/tests/cron.test.ts` **16/16** | ✅ |
| A-8 | `sessions.isRunning` 改为 O(1) `this.running.has(sessionId)` 并新增 `pruneAutomationSessions`；`index.ts` 4 处轮询式 `isRunning` 全部替换；`botAutomations.ts` 单 bot 自动化会话上限 `MAX_AUTOMATION_SESSIONS_PER_BOT = 20`（新建独立会话后剪枝回收，已在 `index.ts` 接线）；`waitFor` 从 250ms 轮询改为订阅 mux `turn/end` 唤醒 + 1s 兜底 | `verify-bot-automations.mjs` **19/19**；`verify-agent-p4.mjs` **48/48** | ✅ |
| A-9 | `taskCenter.ts` `TaskKind` 增加 `'botItem' \| 'plan'` 与 `registerSource` 外部只读源合并进 `list()`；`botItems.ts` `allItems`、`plans.ts` `listAllProposals`；`index.ts` 注册 botItem 与 plan 两个来源；`store/schema.ts` 导出 `TASK_SCOPE_MIGRATIONS` 并接入 `tasks.ts` `migrateFile`（给旧数据补 `scope`） | `schema-migrate.test.ts` 新增迁移用例通过（含 items / tasks / crossSession / boards 补 scope 与幂等）；`npm run verify:coverage-incremental` 通过 | ✅ |
| L-13 | 新建 `server/src/llm/sigv4.ts`（独立 `signSigV4` 模块避免循环依赖）；`protocols.ts` 补齐 `azure-openai`（`/openai/models?api-version=`、`api-key` 头）、`gemini-generateContent`（`/v1beta/models?key=`、错误文本 key 脱敏、去 `models/` 前缀、读 token limit）、`bedrock-converse`（`/model-summary`、AWS 域名与凭据存在时 SigV4 签名、解析 `modelSummaries`）；`catalog.ts` 支持 `<dataDir>/provider-catalog.json` 覆盖合并；`llm.ts` 新增 `importCatalogFromUrl` 与 `lastProbe`，`providers()` 返回 `lastHealth`；新增 `llm.catalog.import` RPC；前端 `ModelsSection.tsx` provider 行加健康延迟 chip（`data-health`） | `verify-p1-protocols.mjs` **27/27** 通过 | ✅ |
| E-8 | `server/tsconfig.json` 与 `shell/tsconfig.json` 开启 `incremental:true` 并把 `tsBuildInfoFile` 放到 `node_modules/.tmp/`；`build:web` 改为 `tsc -p tsconfig.node.json && vite build`；新建 `scripts/dev-server-watch.mjs`（默认起 `tsc --watch --preserveWatchOutput`，监听 `dist` 产物 `.js/.mjs/.cjs` 变更防抖串行重启，`taskkill /T /F` 杀进程树；支持 `--no-tsc` / `--dist` / `--entry` 隔离自测）与 `scripts/copy-shell-package.mjs`；`dev:server` 与新增 `dev:server:watch` 指向 watch 脚本，保留 `dev:server:once` | `verify-p2-eng.mjs` **21/21**：两次增量编译 `tsbuildinfo` 生成且第二次提速（实测约 1.64–1.76s 量级）；临时目录真实拉起监督进程，`BOOT:v1` → 改产物 → 自动重启为 `BOOT:v2` 且子进程 PID 更换，监督进程退出后无残留子进程 | ✅ |
| E-10 | 新建 `CHANGELOG.md`（Keep a Changelog，`## [Unreleased]` 与 `## [0.1.1]` 含 Added/Changed/Fixed/Security）与 `server/src/version.ts`（`resolveRootVersion` 从根 `package.json` 读版本导出 `HOST_VERSION`，兼容 esbuild data: URL）；`methods.ts` 改为从 `./version.js` 引入 `HOST_VERSION`；`server/package.json` 版本对齐 `0.1.1`；新建 `scripts/check-version.mjs` 并挂进 `npm run check`；`shell/src/updater.ts` 安装前写 `update-history.json`、加 `wexora:update-rollback-info` handler 与 `60_000` 自动检查定时器、统计 60s 内异常退出（`rapidExits >= 3` 时写 `state.rollbackNotice` 并弹窗引导去 Releases 页下载）；`release.yml` 先从 `CHANGELOG.md` 提取当前版本段落作为发行说明、取不到回落 `generate-notes` | `check-version.mjs` CLI **EXIT=0**；E2E `/api/health` 返回 `version:"0.1.1"`；`verify-p2-eng.mjs` 校验 CHANGELOG 提取正则、release.yml 回落与 updater 三处接线全过 | ✅ |
| E-11 | 安装精确版本 `eslint@9.39.5`、`typescript-eslint@8.77.0`、`eslint-plugin-react-hooks@5.2.0`（均 `--ignore-scripts`）与 `@xterm/addon-fit@0.10.0`；新建 `eslint.config.mjs` flat config：`react-hooks/rules-of-hooks` 与 `react-hooks/exhaustive-deps` 为 `'error'`（`no-unused-vars` / `no-explicit-any` / `no-new-func` 关闭）；修复存量 10 处 Hook 规则问题与 10 处依赖警告（`composer-draft-host`、`context-compact` 条件 hook 改为无条件调用、`useTemplate` 改名 `applyTemplate`、多处稳定依赖补齐）；新建 `scripts/check-any-budget.mjs` 与 `scripts/any-budget.json`（`typeAny=52 / castAny=85`）并连同 `npm run lint` 一起串进 `npm run check` | `npx eslint src server/src shell/src` **EXIT=0**；`verify-p2-eng.mjs` 内存探针实测缺依赖 `useEffect` 报 `exhaustive-deps`、条件调用 `useState` 报 `rules-of-hooks`（均 severity=2 且 exit 1） | ✅ |
| E-12 | `SECURITY.md` 依赖位置改为根 `package.json`；`docs/ABSORB-FROM-FASTPLAN.md` 的 `E10` 改为「会话导出与检索」；`docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` 定向计数同步真实值；`e2e/run.mjs` 新增 `E10 会话导出与检索`（E01–E12 连续共 12 个用例）；`scripts/check-docs.mjs` 支持 `WEXORA_DOCS_CHECK_ROOT` 沙盒根目录，并新增 CHANGELOG 当前版本段、版本一致性、E2E 编号连续、依赖布局、dev 热更互查、OPS 60s 自动检查互查与 GAP-ANALYSIS 定向计数七项事实断言 | `node e2e/run.mjs` **12/12 PASS**（E10 `file=E10 export probe.md hit=true`）；`npm run docs:check` **EXIT=0**；`verify-p2-eng.mjs` 沙盒基线通过且 5 类负向（删 CHANGELOG、硬编码 `HOST_VERSION`、dev:server 去 watch、E2E 跳号、server 出现 dependencies）全部 **exit 1** | ✅ |
| U-11 | `command-palette.tsx` 删除 `about` 命令（`shellCommand` 类型收敛为 `'settings'\|'reload'\|'restart'\|'check-update'`），app 组新增 `check-update`（shell 主进程与 preload 原生支持）；新增纯模块 `src/features/agent/tab-catalog.ts`（18 个标签目录），面板把智能体全部 18 个标签纳入导航组（输入「权限」命中「工具权限」`openPage('agent', { tab })`）；加 `activeIndex` 状态与上下方向键循环切换（`ArrowUp`/`ArrowDown`/`Enter` 按选中项执行，文件跳转同样支持），input 与列表补 `combobox` / `listbox` / `option` / `aria-activedescendant` 无障碍语义；会话搜索结果首行展示标题 | `u11-u13-ux.test.ts` **9/9**；`locales-parity.test.ts` **2/2**（zh/en 新增 `cmdCheckUpdate`、移除 `cmdAbout`，键集严格一致）；`npm run lint` 0 告警 | ✅ |
| U-12 | `right-panel-store.ts`：`openPreviewTab` 复用同路径标签时同步更新 `sessionId`（跨会话不串 cwd）；`closeTab` 在次栏被关或 `activeId === secondaryId` 时退出分屏；`setActiveTab` 点击次栏标签时交换主副；新增 `moveTab`（拖拽排序）与 `splitWithTab`（拖入分屏区，目标合法时主副设置且绝不传 `null` 给正文）。`RightPanel.tsx`：标签外层改 `<div className="wxrp-tab">`，内部放兄弟节点 `<button role="tab">` 与独立可聚焦 `<button className="wxrp-tabCloseBtn">`（消除嵌套交互元素与 `span[role=button]`）；支持拖拽排序与拖到右侧分屏区；分屏渲染条件为 `splitActive && secondaryTab !== null`，并补次栏标签下拉选择器（`setSecondaryTab`） | `u11-u13-ux.test.ts` **9/9**：跨会话同路径 sessionId 更新、关次栏退出分屏、主副不同标签、moveTab 排序、非法标签不开启分屏与 DOM 结构断言全过；前端 `tsc --noEmit` 与 ESLint 均通过 | ✅ |
| U-13 | 后端 `index.ts` `terminal.open` 未授权改抛带结构化 `code: 'needs-approval'` 的英文 Error，`server.ts` WS `error` 帧透传 `code` 字段；前端 `TerminalTab.tsx` 引入 `FitAddon` 并用 `ResizeObserver` 自动 `fit()`（含容器尺寸 0 保护与卸载 disconnect）；用 `connectRef` 让会话切换 effect（`[sessionId]`）在 sessionId 变化时清屏并真实重连后端 pty；`code` 类型支持 `number\|string\|null`，授权按钮判断改为 `message.code === 'needs-approval'`，不再匹配「授权」「审批」中文文案 | `u11-u13-ux.test.ts` **9/9**（含静态接线断言）；`verify-p2-eng.mjs` 与全量 `tsc` / ESLint 通过 | ✅ |

**第 7 批明确保留的边界（不夸大宣称）**：

- **A-6 未做整个工作流引擎的 worker 线程迁移**：本批落地的是节点输出值边界校验 + 可序列化深拷贝与 signal / 超时竞速透传；若用户脚本在主线程写死循环且完全忽略 signal，不在本次宣称的硬杀范围内。
- **C-13 未加设置页租户选择器 UI**：已实现 `tenant.json` / `WEXORA_TENANT_ID` 配置源、`tenant.select` RPC 与配额限制，设置页图形化选择器未新增。
- **A-9 采用规格建议的低风险收敛路径**：只做 `TaskKind` 扩展 + `registerSource` 外部源镜像 + `scope` 字段迁移表，**未合并** `tasks.json` 与 `botItems.json` 两个物理存储。
- **B-7 未开启「bot 回复 @ 触发下一个 bot」的链式触发**：防止多 bot 互相 @ 死循环。
- **E-10 的回滚是「检测 + 引导手动回滚」而非自动降级安装**：安装前写 `update-history.json`，连续 3 次 60s 内异常退出时弹系统对话框并暴露 `rollbackNotice`，引导用户到 Releases 页下载历史版本，不静默自动替换程序文件。
- **E-11 ESLint 规则集是最小高信号集**：只强制 `rules-of-hooks` 与 `exhaustive-deps`（均 error 且接入 `npm run check`），`no-unused-vars` / `no-explicit-any` 关闭；any 增长改由独立的 `any` 预算门禁（`typeAny` 52 / `castAny` 85 只减不增）约束。
- **U-15 前序批次遗留的少量中文文案**：第 5 批已把高频界面中文硬编码从 908 行降到 191 行（其中仅约 135 行属散落非日志/非比较串文案），本批未继续逐行清零，详情见 §13.5。

**第 7 批顺手修掉的跨会话 / 门禁连带问题（如实记录）**：

1. **外部并行会话新增测试登记**：本轮外部会话（`coding-copilot`）持续新增测试文件。我们未回退其任何改动，将其单独实跑通过后补登进 `manifest.mjs`：`custom-commands.test.ts`、`memory-llm-extract.test.ts`（3/3）、`hooks.test.ts`（12/12）、`custom-tools-template.test.ts`（2/2），连同本批新增的 `verify-p2-eng.mjs`、`verify-ctx-search.mjs`、`verify-ctx-checkpoint-size.mjs` 一起纳入全量 `verify:all`。第一轮全量 `verify:all` 运行途中外部又新增了第 31 个 `server/tests/*.test.ts`（`custom-tools-template.test.ts`），使跑批时的 `check-docs` 定向计数（30 vs 31）与 `verify-p2-eng` 沙盒基线出现 2 项失败；已把 `verify-p2-eng` 沙盒内 GAP-ANALYSIS 计数改为按沙盒自身占位文件数自洽生成（消除并发加文件干扰），并在干净第二轮全量中确认 128/128 active 全过。
2. **`hooks.test.ts` 并发抖动**：外部新增的 `hooks.test.ts` 测试辅助函数 `rule()` 默认 `timeoutMs` 为 `2000`，在与 `verify:all`（并发 4 个 Node 服务）和覆盖率插桩同时跑的高负载下，本地 `node` 钩子子进程启动偶发超过 2s，触发 hook 超时 fail-open 导致 `HOOK_BLOCKED` 断言失败。仅把测试辅助函数的默认 `timeoutMs` 调为 `10_000`（显式测 500ms 超时的用例自带参数、不受影响），不改生产代码的 fail-open 语义。
3. **A-9 迁移表拉低 `store/schema.ts` 覆盖率**：`schema.ts` 新增 `TASK_SCOPE_MIGRATIONS`（约 45 行）后在全量 vitest 覆盖率中单文件行覆盖率从基线 98.21% 降至 68.13%，被 E-5 增量覆盖率门禁正确拦截。已在已登记的 `server/tests/schema-migrate.test.ts` 补齐 `TASK_SCOPE_MIGRATIONS` 分支测试（含非数组字段、非对象数组项、已有 scope 保留、boards 三态与二次迁移幂等），使 `schema.ts` 行覆盖率回升达标。

**第 7 批收尾全量验收汇总（本机实跑）**：

- **`npm run check`**：ESLint（`src` / `server/src` / `shell/src`）+ any 预算（`typeAny=52/52`、`castAny=85/85`）+ 分层边界 + 协议兼容（486 个方法）+ 依赖闭包 + 依赖钉版（56 个 `@deepseek-ai` 精确钉版零漂移）+ server / 前端 / shell 三套 `tsc --noEmit` + `build:server` + 版本一致性 + RPC 契约门禁（契约表 69 项、后端注册 493 项、前端字面量 261 项），**EXIT=0**。
- **全量 `vitest run --coverage`**：**58 个测试文件 / 367 条用例全过**；总覆盖率行 **98.84%**（基线 98.64%）、分支 **91.94%**、函数 **100%**；`contextBudget.ts` 四项全 100%、`store/schema.ts` 行覆盖 **98.9%**，`npm run verify:coverage-incremental` **EXIT=0**（9 个跟踪文件降幅均 ≤5 个百分点）。
- **干净全量 `npm run verify:all`**：manifest **129 个入口（active 128 / 隔离 1）**，结果 **通过 128/129，active 失败 0，已知隔离失败 1（`server/scripts/verify.mjs` 需真实 DeepSeek API Key），runner EXIT=0**，耗时 **201.6s**（报告 `dist/verify-report.json`）。
- **`npm run build:web` / `build:shell`**：均 EXIT=0（未打 exe 安装包）；`npm run verify:web-budget` 通过（最大 chunk `vendor-exceljs` 918KB 在豁免上限内、其余均在 900KB 内）；`web/` 产物 grep `dsh-client-hmr` / `/plugins/events` **0 命中**；`e2e/run.mjs` **12/12 PASS**；`npm run docs:check` 与 `run-verify.mjs --list`（129 项无漏注册）均通过。
- 本轮所有改动**未执行 `git commit` / `git push`**；外部并行会话的工作区改动保持原样未回退。

### 内核编排与 RPC 主链路

以下项在 `docs/AGENT-OPTIMIZATION-VS-DSH.md` / `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` 中标记为已完成，本轮读代码确认**确有实现**，不再重复列为优化点：

| 项 | 证据（已核对） |
|---|---|
| P4-5 子智能体控制面（descendants / send / report / usage / 防跨父 interrupt） | `subagents.ts:280-298`（`requireDescendant` 逐级上溯 + 环检测）、`:752-845`；`methods/subagents.ts:93-108` |
| P4-14 / P5-1 编排器 `onStep` / `onFailure` / `retryPerRole` + 共享记忆 / 结构化产物 / 角色工具面 / 预算拦截 | `orchestrator.ts:74-81`（hooks）、`:94-138`（`parseOrchestrationOutput`）、`:140-278`（预算在角色调用前检查 `:166-170,174-186`） |
| P5-2 子智能体 token / 成本双配额 + 父会话预算继承 | `subagents.ts:576-585`（继承 `sessions.budget(parentSessionId)`）、`:596-620`（双配额判定） |
| P4-16 预设组合运行时 + `maxConcurrent` 收紧 `task_parallel` | `presetRuntime.ts:31-52`；`index.ts:1058-1063` |
| P4-18 / P6 会话级 checkpoint / 列表 / 回滚 / 跨重启持久化 | `sessions.ts:1373-1388`（最近 10 个）、`:1391-1410`（截断 + 恢复上下文 + 审计事件）、`:1413-1433`（只读摘要）、`:2152`（回合开始自动检查点） |
| P5-5 定时重试状态跨重启恢复 | `scheduler.ts:68-103`（`nextAttempt > 0` → `recoveredAt`）、`:314-331`（失败计数 / 自动停用 / 成功清零） |
| P5-6 工作流 checkpoint + 并发 resume 守卫 | `workflows.ts:126`、`:301-302`（失败/取消也落盘）、`:324-361`（resume 守卫 + 收尾刷新）、`:379-413`（checkpoint 摘要） |
| P4-1 工作流 `subagent` / `subworkflow` 节点 | `engine.ts:327-366`；`index.ts:538-564`（`runSubagent` 复用 `runAndWait` 并**正确传 `signal`**）；`artifacts.ts:176-177` |
| P0-5 子会话继承父会话访问模式 | `subagents.ts:507`（`setSessionAccessMode(child, getSessionAccessMode(parent))`） |
| P1-9 嵌套深度上限（同进程内） | `index.ts:189-193`（`WEXORA_SUBAGENT_MAX_DEPTH`，默认 2 上限 4）；`index.ts:863-870,1027-1031,1190-1194` |
| P1-8 工具并发上限可配置（env） | `sessions.ts:3249-3253`（`WEXORA_MAX_PARALLEL_TOOLS`，默认 4 上限 16）+ `:3315-3335` 信号量 |
| P1-5 消息排队持久化 + QueueDock 帧 | `sessionQueue.ts`（状态机 `:11-15`、原子写 `:93-97`）；`sessions.ts:1278-1293`（`session/queue` 帧） |
| P1-1/2/3 上下文预算 / 自动压缩 / exclude-include | `sessions.ts:1121-1241`（`contextUsage` / `contextExclude` / `contextInclude` / `contextUndo`）、`:2236-2257`（按 `contextWindow` 算预算）、`:2336-2373`（回合内自动压缩） |
| P1-23 失败上下文 sanitize | `sessions.ts:3361-3388`；`:3075-3081`（流式抛错补落上下文） |
| 会话分片持久化 + 索引摘要 | `sessions.ts:443-445`（`sessions/<id>.json`）、`:447-485`（旧格式迁移）、`:507-531`（索引 + dirty 分片）、`:537-553`（1s 节流） |
| 会话树 fork / children / tree | `sessions.ts:1610-1654`（`forkAt` 只继承分叉点前上下文）、`:1659-1706` |
| 会话标题 LLM 生成 | `sessions.ts:3164-3211`（`titleAuto` 保护 + `session/projection` 刷新） |
| 工具重试 / 熔断 / 停滞检测 | `sessions.ts:2394-2442`（熔断 + 只对幂等读工具重试）、`:2790-2822`（停滞 30/60 步收束） |
| SSE 断线续传 + 断档 409 | `server.ts:172-226`（replay + 背压 + 30s 宽限）、`:348-370`（`Last-Event-ID` / `?since=` / `hasGap` → 409）；`events.ts:77-98` |
| 审计哈希链 + 脱敏 + 轮换 | `audit.ts:17-56`（链字段 + `verify` 报告）、`:58-110`（8MB 轮换 + 盐值哈希 + 密钥形态脱敏）；`methods.ts:275-277`（`audit.export` / `audit.verify`） |
| P4-15 / P5-4 `/api/health` 深度探针 | `server.ts:265-297`（live/ready/uptime/version/dependencies/probes/degraded）；`index.ts:576-591`（scheduler 失败审计） |
| P3-6 启动性能归因 | `startupProfile.ts:31-57`；`index.ts:203,213,216,230,232,568,597,605` 锚点 |
| P3-2 资源回执台账 | `resourceRegistry.ts:68-129`（record / list / rollback / remove / prune） |
| P4-6 项目级 agent 定义文件 | `agentFiles.ts:59-104`（`.wexora/agents` 优先于 `.claude/agents`） |
| P0-5 工具子进程环境变量白名单 | `toolEnv.ts:18-106`（ALLOWED + DENY_PATTERNS + `WEXORA_TOOL_ENV_ALLOW`） |
| P5-9 advisory 企业镜像同步 | `methods.ts:897-904`（`advisory.sync` / `advisory.status`，未配置镜像返回 `no-source` 不伪造成功） |
| P6 进程级租户目录隔离 | `paths.ts:26-52`（`WEXORA_TENANT_ID` → `<dataRoot>/tenants/<id>/`）、`tenant.ts:34-36`（启动校验） |

**明确不再列为优化点的「DSH 也没有」项**（避免误报为追平）：
- **协议版本协商**：DSH 的 `dsh-host-apiproxy/README.zh.md`「已知限制」明确「**没有协议版本字段**：客户端与宿主一同发布；只有出现独立发布的客户端后，`host.describe` 才会增加版本协商字段」。Wexora 的 `HOST_VERSION = '0.1.0'`（`methods.ts:89`）与之同级，**不是差距**。
- **自定义 router vs cordis**：Wexora 的 `rpc/router.ts`（44 行，`Map<string, handler>`）与 DSH 的 `UNARY_ROUTES` 是同一层抽象；DSH 把方法 schema 放在 `src/api/` 的 zod 契约里、由 `toFetchHandler` 分发，Wexora 把校验放在 `server.ts:444-487`（content-type / JSON / 信封 / method 匹配）。二者等价，**不需要「引入 cordis」**。
- **错误码体系**：Wexora 的 `RpcError{code,message,details}` + `RpcFailure`（`protocol.ts:32-84`）与 DSH 的 `RpcResult` 错误分支同构；`methods/memory.ts:22-29` 甚至已经建立了「只用 `rpcErrorSchema` 既有 code」的纪律。

---

### 上下文与记忆治理

以下项在 `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md`（P1 表，:252-264）与 `docs/AGENT-OPTIMIZATION-VS-DSH.md`（P0/P2/P3/P4/P5/P6 完成状态）中已标记完成，本次核对**确认已落地**，不重复列为优化点：

| 项 | 核对结果 | 证据 |
|---|---|---|
| P1-1 自动 compact（回合内触发） | ✅ 已落地。回合内第 2 步起检查、`prepareHistory` 裁剪 + `summarize` 摘要 + `session/compact` 事件；手动 `session.compact` 另有一条路径 | `sessions.ts:2339-2373`、`:1141-1175` |
| P1-1 压缩前自动 checkpoint / 可回滚 | ✅ 已落地。`compact()` 先 `this.checkpoint(sessionId)`；`rollback()` 截断消息 + 恢复 `llmMessages` / `historySummary` / `turn` | `sessions.ts:1148`、`:1391-1410` |
| P1-2 会话树 / 父子会话 | ✅ 已落地。`parentSessionId` / `forkPointSeq` / `children()` / `tree()`（深度上限 8） | `sessions.ts:114-115`、`:1690-1704` |
| P1-3 reasoning 回灌 | ✅ 已落地。`keepReasoning()` 开关 + Anthropic 带签名 `thinking` 块回传；默认关闭 | `sessions.ts:1039-1051`、`executor.ts:1443-1450`、`:1483-1497` |
| P1-4 thinking budget | ✅ 已落地。`thinkingBudget()` + `agent-context.thinkingBudget` 设置 | `sessions.ts:1057-1070`、`index.ts:3566-3584` |
| P1-5 prompt caching | ✅ 已落地。Anthropic 双断点（system + 最后一条 user）、Responses `prompt_cache_key` | `executor.ts:1434-1437`、`:1500-1513`、`:435` |
| P1-7 上下文自动选择（相关性保留） | ✅ 已落地。`prepareHistory` 的 `focus` 分支：只加回"整轮都在 dropped 里"的轮次，避免破坏 tool 配对 | `sessions.ts:3446-3487` |
| P1-7 提示词分层（七条硬规则） | ✅ 已落地。`promptLayers.ts` 的 slot / channel / `projectChannel` 默认 user | `promptLayers.ts:25-28`、`:106-137`、`index.ts:3560-3563` |
| P1-8 并行工具上限可配置 | ✅ 已落地。`WEXORA_MAX_PARALLEL_TOOLS`（1–16，默认 4）+ 流式路径的计数信号量 | `sessions.ts:3249-3252`、`:3315-3335`、`:2478-2487` |
| P1-9 子代理嵌套深度可配置 | ✅ 已落地（`WEXORA_SUBAGENT_MAX_DEPTH`，文档 :262） | 文档 `GAP-ANALYSIS...md:262` |
| P1-10 回合级 token / 成本护栏 | ✅ 已落地（**但口径只算输出，见 X-4**）。`budgetTokens` / `budgetCost` + `setBudget` + 超限暂停 | `sessions.ts:994-1024`、`:2856-2878` |
| P1-11 模型降级可观测 | ✅ 已落地。`chunk.type === 'model'` 记录 `fallbackFrom` / `reason` | `sessions.ts:2555-2565` |
| P2-2 提示词库（不可变版本 / 发布 / 回滚 / diff / 审计） | ✅ 已落地。`PromptLibrary` 的 `create` / `update` / `publish` / `archive` / `rollback` / `diff`，每次操作进 `auditLog` | `promptLibrary.ts:61-203` |
| P2-3 记忆中心（merge / split / promote / audit / profile / stats） | ✅ 已落地。`MemoryService` 的 `merge` / `split` / `promote` / `audit` / `profile` / `stats` / `prune` / `export` / `import` | `memory.ts:317-519` |
| P2-37 / P5-2 子智能体 token / 成本配额 | ✅ 已落地（**口径问题见 X-4**）。`maxTokens` / `maxCostUsd` / `inheritBudget` + `usageBySubagent` | `subagents.ts:576-606`、`:847-882` |
| P4-18 / P6 会话 checkpoint RPC + 命令面板入口 | ✅ 已落地（**体积问题见 X-11**）。`session.checkpoint` / `session.checkpoints` / `session.rollback` | `sessions.ts:1373-1429`、文档 `AGENT-OPTIMIZATION-VS-DSH.md:750` |
| P5-8 会话分片（`sessions/<id>.json` + 摘要索引） | ✅ 已落地。`sessions.json` 只存 `SessionSummary`，完整记录进分片；旧格式自动迁移；`persistSoon` 1s 节流 | `sessions.ts:394-400`、`:447-485`、`:507-544` |
| P5-8 崩溃后 `running` 状态修复 | ✅ 已落地。`repairRunning()` 在 `load()` 里调用 | `sessions.ts:492-505` |
| P6-09 技能渐进式披露 | ✅ 已落地。系统提示只放摘要，正文由 `skill` 工具按需加载；无命中时给 20 条目录 | `skills.ts:506-554` |
| P1-13 首问提示词收缩 | ✅ 已落地。`shrinkForFirstTurn` 按技能块收缩（不是按行），首轮 limit 3 | `promptBudget.ts:28-59`、`sessions.ts:2205-2211` |
| P2-30 工具结果截断给出续读提示 | ✅ 已落地（**但只对文件类有效，见 X-3**） | `sessions.ts:3283-3291` |
| P1-23 失败 / 中止回合的上下文清理 | ✅ 已落地。`sanitizeFailedHistory` 只保留成对的 tool_call / tool_result | `sessions.ts:3361-3388`、`:2938-2947` |
| P1-3 用户手动 include / exclude / undo 上下文 | ✅ 已落地。`contextExclude` / `contextInclude` / `contextClear` / `contextUndo`（10 分钟撤销窗口） | `sessions.ts:1181-1241` |
| P2-36 回合前自动 git 快照 | ✅ 已落地。`turnCheckpoint` 钩子 + `gitService.checkpoint(cwd, 'turn-<id>')` | `index.ts:3199-3211`、`sessions.ts:2146-2150` |
| 停滞保护（结果感知，15 次提示 / 60 次收束） | ✅ 已落地。工具名 + 参数 + 结果前 500 字符全等才计数 | `sessions.ts:2764-2820` |
| 计划 / todo 未完成的自动续跑（最多 3 次提醒） | ✅ 已落地。`planNudges` + `todoOpen` / `planStopped` | `sessions.ts:2879-2914` |
| 空回复重试一次 | ✅ 已落地。`emptyRetried` 标志 | `sessions.ts:2286-2288` |
| 会话事件硬上限 4000 + 优先丢 `ignorable` 帧 | ✅ 已落地 | `sessions.ts:3237`、`:607-618` |
| 子智能体能力交集（工具取交 / 沙箱取严 / 写范围取严） | ✅ 已落地。`intersectCapabilities` / `isNarrowed`，声明超父能力时降级并告警 | `subagentCaps.ts:46-67`、`index.ts:930-945` |
| 编排预算（`maxTokens` / `maxCostUsd`）与结构化产物 | ✅ 已落地。`runOrchestration` 的 `budgetExhausted()` + `[artifact:name]` / `[memory]` 解析 | `orchestrator.ts:166-170`、`:83-138` |

**明确不算闭环的（文档标 ✅ 但本次核对发现实质缺口）**：
- `docs/GAP-ANALYSIS-...md:254` 的 "P1-1 自动 compact ✅ 完成（回合内）" —— 回合内压缩的摘要**不落库**（X-1），下一轮收益归零；
- 同表 "P1-10 回合级 token / 成本护栏 ✅ 完成" —— 只算输出 token（X-4），护栏对输入侧无效；
- `verify-memory-hybrid.mjs` 相关的记忆项 —— 脚本在 Windows 上跑不起来且断言错误字段（X-9）。

### 模型接入与路由

- **7 协议覆盖与帧→chunk 抽象**：`executor.ts:155-189` 分发、`StreamAssembler`（`:815-980`）统一块位映射（`blockSlots` 把上游 index 映射到本地块位，文本/推理/工具共用，`:875-882`）；Azure 复用 OpenAI 解析只换传输层（`:991-1005`）；Bedrock 自带 SigV4（`:1151-1207`）。验证：`verify-p1-protocols.mjs`（21 项，覆盖 Gemini/Azure/Bedrock/Responses/Anthropic 请求体与缓存断点）。
- **reasoning 回灌与签名**：Anthropic `thinking` 块带 `signature` 回传（`executor.ts:1444-1450`、`:1483-1497`），OpenAI 兼容回灌 `reasoning_content`（`:296-298`），Responses 走 `reasoning_summary_text`（`:495`）。验证：`verify-p1-protocols.mjs:259-283`。
- **thinking budget 三协议映射**：`effortFromBudget`（`executor.ts:119-123`）+ Anthropic `thinking.budget_tokens` 且 `max_tokens > budget`（`:543-554`）+ Gemini `thinkingConfig`（`:1070-1072`）+ Bedrock `additionalModelFields`（`:1270-1272`）。
- **prompt caching**：Anthropic 双断点（system `:1434-1437` + 最后一条 user `:1500-1513`）、Responses `prompt_cache_key`（`:435`）、会话 id 作缓存键（`sessions.ts:2515`）。验证：`verify-p1-protocols.mjs:253-258,206-209`。
- **降级可观测（P1-11）**：`model` chunk 带 `fallbackFrom` / `reason`（`index.ts:3137-3147`），`sessions.ts:2555-2564` 记录到 `assistant/message.source`。验证：`verify-p1-session.mjs:101-103`。
- **上下文自动压缩（P1-1）**：回合入口按 `compactAt` 压缩（`sessions.ts:2236-2257`）+ 回合内每步检查（`:2339-2354`）+ 相关性保留（`prepareHistory({focus})`，`:3392-3475`）。边界已在 `docs/GAP-ANALYSIS-...md:271-273` 明确记录。
- **中止真的终止上游**：`requestSignal()` 把调用方 signal 与超时融合后交给 `fetch`（`executor.ts:136-149,747`），abort 会真实断开 socket；`sessions.ts:2539-2545` 把 `aborted` 与 `error` 分开处理。
- **半包 / 尾包 / 内联思考 / 参数救回**：SSE 帧按 `\n\n` 切分并处理 CRLF（`executor.ts:359-363`）、末尾无空行时补帧避免丢 usage/finish（`:352-355`）、`InlineThinkSplitter` 跨 chunk 保留半个标签（`:1359-1406`）、`parseArguments` + `salvageJsonObject` 逐键救回被截断的 JSON（`:1551-1602`）。
- **工具重试与熔断（P1-05/06，非本领域但相邻）**：`toolRetry.ts:48-54,94-101,155-178`；验证 `verify-tool-retry.mjs`。
- **密钥保管**：AES-256-GCM 信封（`credentials.ts:32-38`）+ DPAPI 主密钥（`keyring.ts:37-42`），密钥与密文不同目录。
- **成本对象累加 bug（文档已记录）**：`docs/AGENT-OPTIMIZATION-VS-DSH.md:728` 记录的"成本恒为 0"已修（`sessions.ts:2528-2533` 取 `costEstimate.total`）。
- **eval runner 真实工具循环（P3-3）**：`presetEvalRunner.ts:84-158`（≤6 步、allow/deny/requireApproval、token/cost 采集）。验证 `verify-agent-p3-eval-tools.mjs`。
- **灰度越线自动回滚**：`presetGovernance.ts:500-514`（errorRate / avgCost / avgTurns 越线 → `rollbackCanary`）。
- **子智能体配额继承**：`subagents.ts:578-584`（父会话预算继承，`inheritBudget:false` 可关）。

### 工具 / 权限 / 沙箱 / 审计

以下项在 `docs/AGENT-OPTIMIZATION-VS-DSH.md` / `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` 中已标为完成，本次复核确认**确实已落地**，不再重复列：

| 项 | 证据（本次核对） |
|---|---|
| P0-2 变更 diff 审阅 | `registry.ts:1793`、`:1852`、`:1254` 返回 `unifiedDiff`；`plans.ts:628-633` 把 `diff` / `effects` / `target` / `risk` 带进审批帧；`plans.ts:644-651` 拼进 `frameReason` |
| P0-3 git 安全网 | `toolPermissions.ts:103-110` 注册 7 个 git 工具；`index.ts:3199-3210` 的 `turnCheckpoint` 每回合自动 `gitService.checkpoint` |
| P0-4 参数级权限规则 | `toolPermissions.ts:150-173` 的 `PermissionRuleField`（`command` / `commandName` / `flag` / `path` / `pathPrefix` / `url` / `urlHost` / `query` / `any`）；`:332-381` 的 `matchRule`；`:410-438` 的 `suggestPermissionRule` |
| P0-5 工具子进程 env 白名单 | `toolEnv.ts:18-59` 的 `ALLOWED`、`:62-69` 的 `DENY_PATTERNS`、`:95-106` 的 `buildToolEnv`、`:114-125` 的 `mergeToolEnv`；`registry.ts:512`、`jobs.ts:202` 均已接入（**MCP stdio 未接入，见 T-3**） |
| P0-6 审计哈希链 | `audit.ts:134-157` 的 `canonicalize` / `chainHash`；`:211-214` 写入 `seq` / `prev` / `hash`；`:252-324` 的 `verify()`；`:410-412` 的 `exportWithChain()`（**无外部锚点，见 T-7 / T-14**） |
| P0-8 网络出站策略 UI | `networkPolicy.ts:14-28` 的 `setNetworkAllowlist` / `isHostAllowed`；`registry.ts:713`、`:747` 接入 `web_fetch`（**其他工具未接入，见 T-11**） |
| P1-7 插件沙箱风险分级 | `docs/AGENT-OPTIMIZATION-VS-DSH.md:304` 记录 `src/features/plugins/market/sandbox.ts` 11 项 + vitest 103/103 |
| P2-1 / P2-2 `apply_patch` + 多文件事务 | `patch.ts:62-150` 的 `parsePatch`、`:212-281` 的 `applyChangesAtomically`（临时文件 + rename + 失败回滚）；`registry.ts:1895-1932` 接入 |
| P2-3 PTY 交互式命令 | `server/src/services/pty.ts`（5764 字节）；`toolPermissions.ts:100` 注册 `run_interactive` |
| P2-4 长任务统一 exec 模型 | `registry.ts:2193-2208` 的 `background: true` → `jobs.start` |
| P2-12 自定义工具 schema 校验 | `customTools.ts:80-81` 的 `validateSchemaShape`、`:129-132` 的 `validateToolArgs`；`schema.ts:80-108` |
| P2-34 图片块回灌 / MCP 图片 | `registry.ts:2378-2423` 的 `normalizeMcpResult`；`registry.ts:1729-1735` 的 5MB 上限 |
| P3-3 eval runner 接真实工具循环 | `docs/AGENT-OPTIMIZATION-VS-DSH.md:603-605`；`server/src/services/presetEvalRunner.ts` |
| P3-5 发布门禁与 advisory 注入 | `scripts/release-gate.mjs:102-142` 的 SBOM gate；`scripts/import-advisories.mjs`（**未进 CI，见 T-17 之外的供应链项**） |
| P5-8 沙箱二进制随包分发 | `scripts/collect-sandbox-binaries.mjs`；`package.json` 的 `sandbox:collect` / `before-pack` / `after-pack` |
| P5-9 advisory 企业镜像自动同步 | `server/src/services/advisorySync.ts`（11580 字节）；`index.ts:2413-2416` 的 `AdvisorySyncService` |
| P6 进程级租户隔离 | `server/src/services/tenant.ts`；`docs/AGENT-OPTIMIZATION-VS-DSH.md:753` |
| P0-1 / P0-7 的 Job Object 级隔离 | `shell/sandbox-helper/src/main.rs:141-202`；`helper.ts:15-29` 的 `findSandboxHelper`；`verify-tool-sandbox.mjs:83-119` 三项断言（**文件系统/网络级隔离仍未做，见 T-4 / T-5 / T-6**） |

---

### Bots / 自动化 / 工作流

| 项 | 落地位置 | 说明 |
|---|---|---|
| bot home 路径穿越防护 | `bots.ts:169`、`339-349` | `FOLDER_RE` + `path.dirname` 双重校验 |
| bot home 归属校验 | `bots.ts:629-644` | `bot_folder_not_owned`，写前校验 |
| SOUL/MEMORY 不覆盖用户内容 | `bots.ts:602-607` | 只在缺失时写 |
| MEMORY 写保护（模型直接删行恢复） | `bots.ts:255-256`、`1099-1112` | `memoryBaseline` + `enforceMemoryBaseline` |
| bot 记忆 → 全局记忆桥 | `bots.ts:941-946` | `memoryHook` 同步进 `memory` 域 |
| look-around 只读工具面 | `botAutomations.ts:128-139`、`643-645` | 6 个只读工具 |
| memory upkeep 无工具回合 + diff/undo | `botAutomations.ts:646-649`、`bots.ts:1014-1040` | 保留 20 版 |
| bot 工作项状态机 + 乐观并发 | `botItems.ts:113-120`、`664-673` | `TRANSITIONS` + `assertVersion` |
| bot 工作项崩溃恢复（事件 id 回填） | `botItems.ts:232-242` | 用事件流最大 id 回填 |
| bot worker 重启标 interrupted | `botWorkers.ts:99-104` | 与 automation 形成对比 |
| 连接器凭据不落库 | `botConnectors.ts:455-463` | `credentialRef` + `CredentialsService` |
| 删除 connector 清理凭据 | `botConnectors.ts:618-639` | `unsetCredential` |
| 删除 bot 级联清理 | `methods/bots.ts:192-220` | 停自动化/连接器/worker，移除群聊 |
| 导入跳过敏感文件 + 逐行脱敏 | `botImport.ts:58-84` | `SKIP_NAMES` + `redactSecrets` |
| 导入的自动化默认暂停 | `index.ts:3925` | `enabled: false` |
| 工作流 subagent / subworkflow 节点 | `engine.ts:327-366`、`index.ts:538-564` | P4-1 已接线 |
| 工作流 checkpoint 摘要 + resume 互斥 | `workflows.ts:325-419` | P5-6 |
| 定时重试状态机 + 重启恢复 | `scheduler.ts:284-343`、`76-81` | P4-3 / P5-5 |
| cron 5 段解析（严格版） | `cron.ts:77-115` | 有范围校验与可读错误 |
| goals / plans / todos / tasks 落盘 | `goals.ts:113-122`、`plans.ts:165-172` | P4-4 + schema 版本 |
| 会话级 checkpoint / 回滚 | `sessions.ts:1372-1388` | P6 / P4-18 |
| 计划 DAG + human-checkpoint | `plans.ts:312-364` | P2-1 |
| 计划模式闸门 | `plans.ts:425` | 提案建立即 `setPlanMode(true)` |
| 表达式引擎白名单沙箱 | `expr.ts:113-130`、`268-288` | 函数/方法白名单，无任意代码执行 |
| 工作流 allowlist | `index.ts:499-507` | `workflow-allowlist` 设置 |
| 工作流 secrets 插值 | `index.ts:490-498`、`engine.ts:78-79` | `{{secrets.KEY}}` |
| 审批参数脱敏 | `plans.ts:628` | `redactValue(input.arguments)` |
| 自动化表达式错误自动禁用 | `botAutomations.ts:540-547` | 避免 tick 空转 |
| 24h 补跑窗口（首次实现） | `botAutomations.ts:568-586` | 见 A-2 的缺口 |

---

### 前端与桌面壳

以下项在 `docs/AGENT-OPTIMIZATION-VS-DSH.md` / `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` 中已列且本轮核对代码确认落地，不再重复：

- **智能体页入口**（P3-1）：`src/features/sidebar-nav/SidebarNav.tsx:51-55` 三个入口 + `src/features/pages/store.ts:12`。
- **会话搜索 / 导出 / 分享 UI**（P3-2/3/3）：`src/features/chat/command-palette.tsx:86-117`、`:186-200`。
- **会话多标签挂载**（P3-4）：`src/features/chat/ChatDomain.tsx:220` + `session-tabs.tsx`（localStorage 持久化，`:15`）。
- **右栏分屏**（P3-5）：`right-panel-store.ts:175-190` + `RightPanel.tsx:155-163`（形态已落地，交互缺陷见 U-12）。
- **命令面板扩展**（P3-6，部分）：`command-palette.tsx:76-183` 三组 + 会话搜索 + Ctrl+P 文件模式（`:203-218`）；缺口见 U-11。
- **全局快捷键**（P3-7）：`shell/src/main.ts:996-1005`（`Super+Shift+W` / `Command+Shift+W`）。
- **系统通知**（P3-8）：`shell/src/main.ts:1439-1453` + `preload.ts:113`。
- **自动更新**（P3-9）：`shell/src/updater.ts`（electron-updater + GitHub Releases，`package.json:216-220`）；签名缺口见 U-2。
- **开机自启**（P3-10）：`shell/src/main.ts:1456-1461`。
- **多窗口**（P3-11）：`shell/src/main.ts:1467-1471` + `ChatDomain.tsx:160-172`（`?session=` 定位）；状态一致性缺口见 U-8。
- **日志面板**（P3-12）：`src/features/chat/log-viewer.tsx` + `shell/src/main.ts:1474-1484`。
- **明暗切换控件**（P3-13）：`src/features/chat/appearance-section.tsx`。
- **Ctrl+P 文件跳转**（P3-14）：`command-palette.tsx:230-236` + `:203-218`。
- **Agent Bridge 接真实数据**（P3-15）：`src/features/chat/chrome-components.tsx:40-105`。
- **9 个官方 UI bundle 接线**（P0-5）：`src/features/chat/roster.ts`（permission-presets / goal / trajectory / workflow-run / brand-official / directory-picker-browse / directory-picker-native 均在册）。注意：`roster.ts` 中**没有** `settings-plugins` / `settings-plugin-inventory` / `ui-plugins` 条目，而 `src/features/chat/README.md:32-33`、`:58-60` 仍声称它们在册——这是文档漂移；由于产品已移除插件市场，不加载这两个设置页是合理的，只需修文档。
- **插件子进程化 + Job Object**（P0-1/P0-7）：`shell/sandbox-helper/src/main.rs:140-203`（`CreateJobObjectW` + `KILL_ON_JOB_CLOSE` + `SILENT_BREAKAWAY_OK`）。
- **审计哈希链 / 参数级权限 / env 白名单 / git 安全网 / diff 审阅**（P0-2~P0-6）：后端域，本轮未发现前端回归。
- **自动 compact / 会话树 / reasoning 回灌 / thinking budget / prompt caching**（P1-1~P1-5）：后端域。
- **官方 `StatsLine` / `ContextMeter` 的组件本体**：随 `dsh-client-ui-conversation` 一起加载，无需自研——缺的是数据源（见 U-4）。
- **`plugins/components.tsx` 的 Modal**：`src/features/plugins/components.tsx:274-316` 有完整焦点陷阱 + `aria-modal` + 焦点恢复 + Escape；`:62-82` 的 `safeLinkUrl` / `safeResourceUrl` 对远端市场数据做了协议白名单。这是本仓质量最高的一处交互实现，可作为其它弹层的参考。
- **Windows AppContainer 硬隔离 / 共享进程行级租户隔离**：仍未完成，属后端与打包签名域，非前端/壳域。

### 工程化 / 测试 / 发布 / 性能

以下条目在 `docs/AGENT-OPTIMIZATION-VS-DSH.md` / `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` 中已标记完成，本次实跑验证**确实已闭环**，不再重复列：

- **P5-1 单测框架 + 覆盖率**：vitest 已接入，实跑 11 文件 / 110 测试全绿，聚合覆盖率 84.77%（`vitest.config.ts:31-35` 有阈值）。*（但门禁质量见 E-5）*
- **P5-2 CI 流水线**：`.github/workflows/ci.yml` + `cross-platform.yml` + `pages.yml` + `release.yml` 四份，`concurrency.cancel-in-progress` 已配（`ci.yml:11-13`），`actions/setup-node` 带 `cache: npm`（`ci.yml:26`）。*（覆盖面对见 E-1/E-2/E-4）*
- **P5-3 pre-push 钩子**：`.githooks/pre-push` 已存在（71 行，按改动面选脚本），`.githooks/pre-commit` 四道静态检查。*（`.githooks/pre-push:44` 引用的 `verify-plugin-sandbox.mjs` 实际不存在，被 `:54` 的 `if [ -f ... ]` 静默跳过——这条已并入 E-4 的"防漏注册"）*
- **P5-8 文档死链 + 客户端栈版本**：`check-docs.mjs:64-68` 死链失败、`:98-102` 版本不一致失败，实跑通过。*（断言面见 E-12）*
- **P5-9 发布包自检**：`verify-dist.mjs` 已实现白名单（`:39-70`）/ 禁止项（`:73-99`）/ 密钥扫描（`:102-119`）/ 版本一致（`:122-133`）/ `--smoke` 真实链路（`:136-243`，`session.create` → `session.accessMode.set` → `terminal.run` 断言 `smoke-ok`），并接进 `build-exe.ps1:376-379`。*（`--smoke` 未在 CI 启用，见 E-1）*
- **`verifyUpdateCodeSignature: false`**：`docs/OPS.md:140-145` 已明确解释为刻意决策（自签证书 `CN=Wexora` 不在受信任根，publisher 校验会拒绝安装包，关掉后只校验 `latest.yml` 的 sha512），并写明"换成受信任的 OV/EV 证书后删掉该字段即可恢复校验"。**这是已识别的取舍，不是遗漏。**
- **分层边界 / 协议兼容 / 依赖闭包三道自研门禁**：`check-layer-boundary.mjs`、`check-protocol-compat.mjs`、`check-closure.mjs` 均已实现且有真实断言。*（断言强度见 E-3/E-6）*
- **`server/src/types/js-yaml.d.ts` / `semver.d.ts` / `src/types/mammoth.d.ts`**：我核对过 `js-yaml@4.3.3` / `semver@6.3.2` / `mammoth@1.13.1` 的 `package.json` 均无 `types`/`typings` 字段，`@types/js-yaml` / `@types/semver` 未安装——这些手写声明是**必要的**，不是掩盖类型。真正掩盖类型的是 `src/features/chat/ambient.d.ts`（E-2）。
- **审计哈希链 / 工具沙箱 / 凭据 DPAPI / SSRF 逐跳校验**：`SECURITY.md:32-38` 的威胁模型逐条有对应实现与验证脚本（`verify-audit-chain.mjs`、`verify-tool-sandbox.mjs`、`verify-redact.mjs`），属安全域而非工程化域，不在本次范围。

### DSH 内核未接线能力（追平清单）

以下能力在 `docs/AGENT-OPTIMIZATION-VS-DSH.md` / `docs/GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md` / `docs/ABSORB-FROM-FASTPLAN.md` 中已有记录，且经本次代码核对**确认已落地**，本次不重复计入缺口：

| 能力 | 历史文档 | 本次代码核对 |
|---|---|---|
| 工具重试 + 熔断 | `AGENT-OPTIMIZATION-VS-DSH.md` P1-05/P1-06 | `server/src/services/toolRetry.ts:1-204`（幂等读白名单 + 瞬态码 + 按会话隔离熔断） |
| 会话级 checkpoint / 回滚 / 跨重启 | `AGENT-OPTIMIZATION-VS-DSH.md` P4-18 / P6 | `server/src/services/sessions.ts:1138-1139,1399` |
| 子智能体控制面（descendants / send / report / interrupt） | `AGENT-OPTIMIZATION-VS-DSH.md` P4-5 | `server/src/services/subagents.ts:752,762,803,828` |
| 沙箱二进制随包分发 + SHA256 校验 | `AGENT-OPTIMIZATION-VS-DSH.md` P5-8 | `scripts/collect-sandbox-binaries.mjs`、`server/src/sandbox/helper.ts` |
| 会话标题 LLM 生成 | `AGENT-OPTIMIZATION-VS-DSH.md:184` | `server/src/index.ts:461-482` |
| 上下文压缩（摘要） | `GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md`（17 处） | `server/src/services/sessions.ts:2234-2262`（**但强度不足，见 §2 表第 19 行**） |
| 三档访问模式 | `GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md`（21 处沙箱） | `server/src/services/toolPermissions.ts:911-935` |
| 计划模式 | `ABSORB-FROM-FASTPLAN.md` | `server/src/services/toolPermissions.ts:745-753`（**比内核强**） |
| 工作流 checkpoint / 并发 resume 守卫 | `AGENT-OPTIMIZATION-VS-DSH.md` P5-6 | `server/src/services/workflows.ts`、`workflow/engine.ts` |
| 官方 client UI bundle 装配 | `AGENT-OPTIMIZATION-VS-DSH.md:194-215` | `src/features/chat/roster.ts:26-509`（54 个 bundle 全在：38 官方 + 16 自有） |
| 定时重试状态机 | `AGENT-OPTIMIZATION-VS-DSH.md` P4-3 / P5-5 | `server/src/services/scheduler.ts` |

> 注意：`AGENT-OPTIMIZATION-VS-DSH.md:24` 声称「Linux bwrap / macOS sandbox-exec 隔离（P3-4）」已完成，但 `shell/sandbox-helper/src/main.rs` 是 **Windows-only**（`server/src/sandbox/helper.ts:26-31` 对非 win32 直接返回 undefined）。该条**仅对 Windows 成立**，跨平台隔离实际未实现 —— 这是历史文档与代码的一处偏差，建议同步修正。

---


---

## 14. 执行顺序（7 批）

| 批次 | 内容 | 预计 | 理由 |
|---|---|---|---|
| **第 1 批**<br>安全与信任边界 | 第 2.1 节的统一修法 + T-1、T-2、T-3、C-2、U-1、U-9、T-4、T-6、G-1 | 2–4 周 | 唯一能导致静默外泄 / 拿到真 PTY 的路径；六处同源，一起改比分开改快 |
| **第 2 批**<br>执行内核可靠性 | G-2 spill、G-4 工具超时、G-5 读前写护栏、G-3 LLM 重试、L-5、L-6、C-3、C-8 | 2–3 周 | 决定长任务能不能跑完；工作量集中在 S–M |
| **第 3 批**<br>计量与压缩 ✅ 已完成 | L-1、L-4、X-4、L-9、L-2、L-3、X-1、X-2、X-3、X-5、L-7 | 2–3 周 | 成本治理是超越点但当前算法失效；压缩环每回合白烧一次 LLM 调用。实施记录与验证方式见 §13.3 |
| **第 4 批**<br>静默失败与能力面 ✅ 已完成 | C-1、C-5、C-6、C-9、B-2、B-3、B-5、A-1、U-4、G-8、G-6、G-7（另含 P0 表第 4 批的 B-1） | 3–5 周 | 正确性 + 模型自主派活 + 内核自认的弱点（可反超）。实施记录见 §13.4 |
| **第 5 批**<br>工程化与卫生 ✅ 已完成 | E-1、E-2、E-4、E-5、E-6、E-7、E-9、清理 38 个死依赖、U-14、U-15（另含 P0 表第 5 批的 U-2） | 2–3 周 | 门禁接线后，前四批的改动才有回归保障。实施记录见 §13.5 |
| **第 6 批**<br>P1 收口 ✅ 已完成 | 剩余 30 条 P1：安全组 T-7、T-9、T-10、T-11、T-12、T-14、U-3；内核上下文组 C-4、C-7、C-10、X-6、X-7、X-8、X-9；模型预算组 L-8、L-10、L-11、L-12；Bots / 工作流组 B-4、B-6、A-2、A-3、A-4、A-5；前端壳与工程组 U-5、U-6、U-7、U-8、U-10、E-3 | — | P0 清零后集中清完所有 P1（第 4、5 批已消化的 P1 不在此列）。实施记录见 §13.6 |
| **第 7 批**<br>P2 收口 ✅ 已完成 | 剩余 23 条整项 P2：安全工具组 T-13、T-15、T-16、B-7、U-16；内核上下文组 C-11、C-12、C-13、C-14、X-10、X-11；Bots / 模型组 A-6、A-7、A-8、A-9、L-13；前端工程组 E-8、E-10、E-11、E-12、U-11、U-12、U-13 | — | 清完总表剩余全部整项 P2（至此总表 P2 29/29 均已处理，含前序批次闭环项）。实施记录见 §13.7 |

**并行建议**：第 1 批与第 5 批可并行（一个改运行时、一个改流水线）；第 2、3 批都动 `server/src/llm/` 与 `server/src/services/sessions.ts`，需串行。

**里程碑判定**（每条都可自动化验证）：

| 里程碑 | 判定标准 |
|---|---|
| M1 信任边界收敛 ✅ | 5 条注入 / 绕过路径各有负向用例进 CI（已入 `manifest.mjs` 并随 `verify:all` 执行，见 §13.1）；`type_text('a~b')` 不再产生回车、`type_text('a\nb')` 的换行记号只被转义一次（`verify-tools.mjs` `type_text` 用例） |
| M2 长任务可完成 ✅ | 400KB 工具结果 × 60 步的用例下，spill 文件生成、超时返回 `TOOL_TIMEOUT`、停止后子智能体在 1s 内退出（见 §13.2：`verify-tools.mjs` 136/136、`verify-subagent-lifecycle.mjs` 20/20） |
| M3 计量可信 ✅ | 7 种协议各有一条用例断言 `estimateCost().total > 0`；缓存命中不再双重计费；Bedrock 非 $0（`verify-llm-usage.mjs` 38 条 + `server/tests/pricing.test.ts` 20 条） |
| M4 压缩环闭环 ✅ | 回合内压缩后 `record.historySummary.length > 0`，且下一轮请求里 `# 历史摘要` 消息出现在最前（`llmMessages[0]`；若内置 system 提示非空则紧邻其后，即 index ≤ 1）—— 由 `verify-compact-persist.mjs` 18 条覆盖 |
| M5 门禁生效 ✅ | 构造一条 high advisory，`release:gate --strict` 进程退出码为 1 并在 electron-builder 之前阻断出包（`verify-agent-p3-release-gate.mjs` 12/12，含真实 CLI `spawnSync` 退出码断言；接进 `build-exe.ps1` 与 `release.yml`）；前端 `tsc` 与 shell `tsc` 已并入 `npm run check` 并在 CI 执行，17 个错误清零（`ambient.d.ts` 三条 `any` 通配已删） |

---

## 15. 明确不建议做

| 项 | 为什么不 |
|---|---|
| 回接 `dsh-agent-loop` / `dsh-agent` / `dsh-tools` / `dsh-session` / `dsh-llm` | 重写已完成且与自有 RPC / 存储 / UI 深度耦合，回接等于推倒重来，收益为负 |
| 引入 `dsh-sandbox-local` / `dsh-sandbox-windows-acl` 包 | 它们依赖 `ctx.sandbox` seam 与 `koffi`，宿主没有该 seam；正确做法是**移植 ACL 机制**进 `shell/sandbox-helper`（G-1） |
| 引入 `dsh-workflow-worker-thread` / `dsh-tool-workflow` 的脚本执行面 | 内核让模型写任意 JS 编排脚本，并自认「worker/vm 不是安全边界」；Wexora 的固定 DAG 更安全。**只吸收「worker 线程跑同步脚本」的机制**（A-6） |
| 引入 `dsh-plan-mode` | Wexora 已更强（工具派发层硬拒 vs 内核软引导），接线等于降级 |
| 引入 `dsh-tool-todo` | Wexora 已更强（`phase` / `dependsOn` / `nodeType`） |
| 引入 `dsh-session-telemetry-otel` | 内核默认 `DISABLED`，且导出**未脱敏**的原始捕获；桌面产品不应默认上传会话正文 |
| 整包接上 `dsh-compaction-basic` | 它依赖 `dsh-session` seam；只吸收「摘要持久化为事件 + 可回放」的设计（第 8 章 G 表第 19 行） |
| 用 `better-sqlite3` 做全文检索 | 引入原生依赖会破坏「零外部运行时依赖」的安装包承诺；优先用 Node 内置 `node:sqlite`（G-7） |
| 把 38 个死依赖「先留着以后用」 | 它们每个都带传递依赖，进入 SBOM 与安装包；要么现在清掉，要么明确写进「占位声明」清单并加注释说明 |

---

## 16. 方法、局限与复现

### 16.1 方法

1. 8 个子 agent 分领域并行，各自读源码 + 对照 `node_modules/@deepseek-ai/<pkg>/{package.json,README.zh.md,lib/types/*.d.ts}` 导出面。
2. 每条结论要求 `文件:行号` 证据，行号由 `read` 逐段核对；实测类结论用 `node` 直调 `dist` 复现（如 X-1 的压缩不落库、E-2 的 17 个类型错误、ctx 的占用环失真）。
3. 本人做跨领域去重（第 2 节）、分级与执行排序；行数、依赖引用数、死依赖清单由脚本复算，不采信历史文档的快照数字。

### 16.2 局限（如实说明）

- **未运行完整应用**：多数结论来自静态阅读 + 针对性复现，未做端到端 UI 验证；U 类条目的交互结论尤其如此。
- **汇编阶段复核了 9 条 P0，其中 1 条被证伪**：汇编者逐条读源码核对（T-1、T-2、T-3、C-1、C-2、X-1、L-1、L-2、B-1、B-2）。**T-1 的「PowerShell 命令注入 / 可 RCE」经实测证伪**——`'` → `''` 是 PowerShell 单引号字符串的正确转义，注入载荷被当作字面量；已降级为 P1 并改写为真实的输入合成缺陷（`~` 按回车、`%` 开 Alt 菜单、换行失效）。**其余 7 条确认成立**。读者不应假设剩下 13 条 P0 已被同等强度复核——它们仍需在实施前验证。
- **行号会漂移**：本文行号对应 2026-12-25 的工作区状态。`docs/AGENT-OPTIMIZATION-VS-DSH.md` 记的 3892/3147/2248 已过时，实测 **4181/3592/2455**（`index.ts` / `sessions.ts` / `registry.ts`）。
- **A/B 分类是判断而非事实**：取决于「DSH 内核的默认配置算不算能力」。本文以**内核默认挂载行为**为基线（`node_modules/@deepseek-ai/dsh-base/cordis.patch.yml`），因此 spill / 重试 / 超时 / 写护栏都算「内核已有」。
- **历史文档有 3 处与代码不符**（建议同步修正）：
  1. `docs/AGENT-OPTIMIZATION-VS-DSH.md:24` 称「Linux bwrap / macOS sandbox-exec 隔离已完成」，但 `shell/sandbox-helper/src/main.rs` 是 **Windows-only**（`server/src/sandbox/helper.ts:26-31` 对非 win32 直接返回 undefined）。该条**仅对 Windows 成立**。
  2. 同文档 `:648` 承认「`release:gate` 仍是本地脚本」，但 `:884` 把「发布门禁阻断失败 eval / critical advisory」勾成 `[x]`。
  3. 同文档 `:738` 的「成本估算依赖价格表」描述准确，但未说明 Anthropic 流量**根本不产生 usage**（L-1），因此成本恒为 0 而非「未收录模型返回 0」。
- **`package-lock.json` 的 modified 状态与本次审查无关**：mtime 早于审查开始，未被任何子 agent 修改。

### 16.3 复现命令

```powershell
# 1) 宿主侧零 DSH 导入（应只命中 client 半侧）
Get-ChildItem src,server\src,shell\src,scripts -Recurse -File -Include *.ts,*.tsx,*.mjs |
  Select-String -Pattern "from '@deepseek-ai/" -AllMatches

# 2) 死依赖清单（应为 38 个）：package.json 声明 − 源码引用
$j = Get-Content package.json -Raw | ConvertFrom-Json
$deps = @($j.dependencies.PSObject.Properties.Name) + @($j.devDependencies.PSObject.Properties.Name) |
  Where-Object { $_ -like '@deepseek-ai/*' }
$deps.Count   # 93

# 3) 内核默认挂载行（追平基线的来源）
Get-Content node_modules\@deepseek-ai\dsh-base\cordis.patch.yml -Encoding utf8

# 4) 前端类型检查盲区（E-2 的实证：17 个真实错误）
npx tsc -p tsconfig.json --noEmit

# 5) 启动性能基线（E-7：硬编码 3000ms vs 实测 434ms）
node scripts/bench-startup.mjs
```

### 16.4 本文档的生成方式

`docs/OPTIMIZATION-POINTS.md` 由 `.opt-review/assemble.mjs` 汇编：8 份领域审查（`.opt-review/*.md`）的条目被解析进[第 3 节总表](#3-总表)，P0/P1 保留完整正文，P2/P3 保留结论四要素。修改领域审查后重新生成：

```powershell
node .opt-review/assemble.mjs
```

**生成物里没有手写内容**（这一点当初没做到，踩过一次坑）：

| 内容 | 源文件 | 说明 |
|---|---|---|
| §13.1–§13.7 分批实施记录 | `.opt-review/_closed-batch1.md` … `_closed-batch7.md` | 手写在这些独立文件里，`closedSection()` 按序插入；重跑不会丢 |
| §4.1 P0 总表的「状态」列 | `.opt-review/_status.json` | 按编号给出 `✅ 第 N 批` / `待办（第 N 批）`；新增 P0 条目后在这里补一行即可 |
| 其余全部章节 | `.opt-review/_header.md`（第 0–5 章）、8 份领域审查、`.opt-review/_footer.md`（第 14–16 章） | 直接由脚本汇编 |

教训记录在 §13.2 末尾：这两处最初是直接写进生成物的，重跑 `assemble.mjs` 会静默删掉——正是本文档第 2.2 节批评的「文档承诺了内容但内容不在」。
