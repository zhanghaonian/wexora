/**
 * 验证入口单一清单（E-4：三套验证体系统一）。
 *
 * ## 为什么要有这个文件
 * 仓库里原先有三套各自为政的验证体系：
 *   1. scripts/verify-*.mjs       —— 出包 / 浏览器 / 前端 HTTP 冒烟
 *   2. server/scripts/verify*.mjs —— 后端逐项验证（77 个）
 *   3. vitest                   —— server/tests/*.test.ts（15 个）+ 前端零散测试
 * 它们的登记靠人手维护 package.json 里的 verify:all 长串，CI 里又另抄一遍，
 * 于是漏注册真实发生过：verify-llm-retry / verify-llm-timeout /
 * verify-subagent-lifecycle 曾只存在于磁盘上——写好了、没人跑、也没人知道。
 *
 * ## 规则（由 scripts/run-verify.mjs 强制执行，违反即 exit 2）
 *   1. 磁盘上每个验证入口都**必须**在本清单登记 —— 漏一个就报错；
 *   2. 清单里每个入口都**必须**真实存在 —— 删了脚本忘了删登记也报错；
 *   3. state: "quarantined" = 「已登记、已知红」：照跑、照报，但不计入
 *      verify:all 的退出码。**每个隔离项必须写 reason**，禁止无理由隔离。
 *
 * ## 新增验证脚本时怎么做
 *   1. 写 server/scripts/verify-xxx.mjs（或 server/tests/xxx.test.ts）；
 *   2. 往下面的 entries 里加一行（漏了会被 run-verify 拦住，不会静默漏跑）；
 *   3. npm run verify:all 本地跑绿再提 PR。
 *
 * 本文件是「验证入口」的唯一事实来源：package.json 的 verify:all 与
 * .github/workflows/*.yml 都只调用 node scripts/run-verify.mjs，不再各自维护清单。
 *
 * ## 边界
 * 前端（src/**）的 vitest 用例不在本清单里 —— 它们由 npm run test（vitest.config.ts 的
 * include）统一跑，CI 里对应 test:coverage 那一步。本清单只覆盖「逐项验证脚本 +
 * server/tests 的 vitest + e2e」，避免同一批前端用例被两条路径各跑一遍。
 */

export const VERIFY_MANIFEST_VERSION = 1

/**
 * 漏注册校验的扫描范围：磁盘上匹配这些 pattern 的文件都必须在 entries 里。
 * kind 决定 runner 怎么执行（node 直跑 / vitest run）。
 */
export const discovery = [
  { kind: 'node', pattern: 'scripts/verify-*.mjs' },
  { kind: 'node', pattern: 'server/scripts/verify*.mjs' },
  { kind: 'vitest', pattern: 'server/tests/*.test.ts' },
  { kind: 'node', pattern: 'e2e/run.mjs' },
]

/**
 * @typedef {Object} VerifyEntry
 * @property {string} file  仓库相对路径（正斜杠）
 * @property {"node"|"vitest"} kind
 * @property {string[]} [args] 额外命令行参数
 * @property {"active"|"quarantined"} [state] 默认 "active"
 * @property {string} [reason] 隔离原因（state="quarantined" 时必填）
 * @property {number} [timeoutMs] 单条目超时，默认 node 300000 / vitest 240000
 */

/** @type {VerifyEntry[]} */
export const entries = [
  { file: 'scripts/verify-browser-http.mjs', kind: 'node' },
  { file: 'scripts/verify-browser-ws-resume.mjs', kind: 'node' },
  { file: 'scripts/verify-dist.mjs', kind: 'node', args: ['--allow-missing'] },
  { file: 'server/scripts/verify-agent-extras.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-loop.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p0.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p1-mcp.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p1.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p2-governance.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p2-sbom.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p3-eval-tools.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p3-governance-ui.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p3-release-gate.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p4.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p5.mjs', kind: 'node' },
  { file: 'server/scripts/verify-agent-p6.mjs', kind: 'node' },
  { file: 'server/scripts/verify-approval.mjs', kind: 'node', needsServer: true, needsMockLlm: true, timeoutMs: 120_000 },
  { file: 'server/scripts/verify-audit-chain.mjs', kind: 'node' },
  { file: 'server/scripts/verify-backup.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-automations.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-connectors.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-items.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-optimizations.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-p3.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-p4.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bot-workers.mjs', kind: 'node' },
  { file: 'server/scripts/verify-bots.mjs', kind: 'node' },
  { file: 'server/scripts/verify-ctx-instructions.mjs', kind: 'node' },
  { file: 'server/scripts/verify-ctx-subagent-trim.mjs', kind: 'node' },
  { file: 'server/scripts/verify-ctx-tool-tokens.mjs', kind: 'node' },
  { file: 'server/scripts/verify-custom-tools.mjs', kind: 'node' },
  { file: 'server/scripts/verify-c9-b1.mjs', kind: 'node' },
  { file: 'server/scripts/verify-compact-persist.mjs', kind: 'node' },
  { file: 'server/scripts/verify-document-text.mjs', kind: 'node' },
  { file: 'server/scripts/verify-git.mjs', kind: 'node' },
  { file: 'server/scripts/verify-g678-u4.mjs', kind: 'node' },
  { file: 'server/scripts/verify-invalidation.mjs', kind: 'node', needsServer: true },
  { file: 'server/scripts/verify-llm-errors.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-retry.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-timeout.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-usage.mjs', kind: 'node' },
  { file: 'server/scripts/verify-mcp-skills.mjs', kind: 'node' },
  { file: 'server/scripts/verify-memory-hybrid.mjs', kind: 'node' },
  { file: 'server/scripts/verify-memory-dedup.mjs', kind: 'node' },
  { file: 'server/scripts/verify-memory-prune.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-routing.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-compare.mjs', kind: 'node' },
  { file: 'server/scripts/verify-llm-budget.mjs', kind: 'node' },
  { file: 'server/tests/preset-governance.test.ts', kind: 'vitest' },
  { file: 'server/scripts/verify-shell-windows-hmr.mjs', kind: 'node' },
  { file: 'server/tests/rpc-contract.test.ts', kind: 'vitest' },
  { file: 'server/tests/rules.test.ts', kind: 'vitest' },
  { file: 'server/tests/memory-extract-scope.test.ts', kind: 'vitest' },
  { file: 'server/scripts/verify-memory.mjs', kind: 'node' },
  { file: 'server/scripts/verify-network-policy.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p0-conversation-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p0-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p0.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1-compact.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1-conversation-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1-protocols.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1-session.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p1.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p2-eng.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p2-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p2-mcp.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p2-scale.mjs', kind: 'node', args: ['--files', '2000'] },
  { file: 'server/scripts/verify-p2-tools.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p2.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p3-delivery.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p3-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p3.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p4-fixes.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p4.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p5.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p6.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p7.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p8.mjs', kind: 'node' },
  { file: 'server/scripts/verify-p9.mjs', kind: 'node' },
  { file: 'server/scripts/verify-plan-mode.mjs', kind: 'node' },
  { file: 'server/scripts/verify-redact.mjs', kind: 'node' },
  { file: 'server/scripts/verify-rules.mjs', kind: 'node' },
  { file: 'server/scripts/verify-ctx-search.mjs', kind: 'node' },
  { file: 'server/scripts/verify-ctx-checkpoint-size.mjs', kind: 'node' },
  { file: 'server/scripts/verify-schema.mjs', kind: 'node', needsServer: true },
  { file: 'server/scripts/verify-session-queue.mjs', kind: 'node' },
  { file: 'server/scripts/verify-session-repair.mjs', kind: 'node' },
  { file: 'server/scripts/verify-session-sharding.mjs', kind: 'node' },
  { file: 'server/scripts/verify-shapes.mjs', kind: 'node', needsServer: true },
  { file: 'server/scripts/verify-subagent-lifecycle.mjs', kind: 'node' },
  { file: 'server/scripts/verify-subagents.mjs', kind: 'node' },
  { file: 'server/scripts/verify-tool-env.mjs', kind: 'node' },
  { file: 'server/scripts/verify-tool-retry.mjs', kind: 'node' },
  { file: 'server/scripts/verify-tool-sandbox.mjs', kind: 'node', exclusive: true },
  { file: 'server/scripts/verify-tool-stats.mjs', kind: 'node' },
  { file: 'server/scripts/verify-tools.mjs', kind: 'node' },
  { file: 'server/scripts/verify-url-guard.mjs', kind: 'node' },
  { file: 'server/scripts/verify-wiring.mjs', kind: 'node' },
  { file: 'server/scripts/verify.mjs', kind: 'node', state: 'quarantined', reason: "脚本内 subagent.prompt / workflow llm 节点硬编码调 deepseek 真实模型，需要有效 API Key（有 Key 环境可手动跑 node server/scripts/verify.mjs <baseUrl>）" },
  { file: 'server/tests/approval-decision.test.ts', kind: 'vitest' },
  { file: 'server/tests/budget.test.ts', kind: 'vitest' },
  { file: 'server/tests/checkpoint-review-rpc.test.ts', kind: 'vitest' },
  { file: 'server/tests/checkpoint-review.test.ts', kind: 'vitest' },
  { file: 'server/tests/context-budget.test.ts', kind: 'vitest' },
  { file: 'server/tests/cron.test.ts', kind: 'vitest' },
  { file: 'server/tests/custom-commands.test.ts', kind: 'vitest' },
  { file: 'server/tests/custom-tools-template.test.ts', kind: 'vitest' },
  { file: 'server/tests/diff.test.ts', kind: 'vitest' },
  { file: 'server/tests/hooks.test.ts', kind: 'vitest' },
  { file: 'server/tests/memory-llm-extract.test.ts', kind: 'vitest' },
  { file: 'server/tests/orchestrator-p5.test.ts', kind: 'vitest' },
  { file: 'server/tests/orchestrator.test.ts', kind: 'vitest' },
  { file: 'server/tests/patch-atomic.test.ts', kind: 'vitest' },
  { file: 'server/tests/patch.test.ts', kind: 'vitest' },
  { file: 'server/tests/plan-review-modes.test.ts', kind: 'vitest' },
  { file: 'server/tests/pricing.test.ts', kind: 'vitest' },
  { file: 'server/tests/prompt-budget.test.ts', kind: 'vitest' },
  { file: 'server/tests/protocols.test.ts', kind: 'vitest' },
  { file: 'server/tests/question-nonblocking.test.ts', kind: 'vitest' },
  { file: 'server/tests/rollback-scoped-seq.test.ts', kind: 'vitest' },
  { file: 'server/tests/schema-migrate.test.ts', kind: 'vitest' },
  { file: 'server/tests/schema.test.ts', kind: 'vitest' },
  { file: 'server/tests/session-reference-summary.test.ts', kind: 'vitest' },
  { file: 'server/tests/steer-queue.test.ts', kind: 'vitest' },
  { file: 'server/tests/subagent-unified-stop.test.ts', kind: 'vitest' },
  { file: 'server/tests/subagent-caps.test.ts', kind: 'vitest' },
  { file: 'e2e/run.mjs', kind: 'node' },
  { file: 'scripts/check-docs.mjs', kind: 'node' },
]
