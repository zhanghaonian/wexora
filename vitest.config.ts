import { defineConfig } from 'vitest/config'
import path from 'node:path'

/**
 * 单元测试配置（P5-1 / E-5）。
 *
 * 测纯函数与可隔离的副作用单元（原子补丁回滚、预算计算、轮询中枢等）。
 * 集成测试（RPC 链路 / 工具执行 / MCP 传输）走 `server/scripts/verify-*.mjs`。
 *
 * E-5：覆盖率门禁 = 全局聚合阈值 + coverage.all + 逐文件阈值（防聚合掩盖短板）
 *       + `scripts/check-coverage-incremental.mjs` 增量基线对比（CI 在 test:coverage 后执行）。
 */
export default defineConfig({
  test: {
    include: [
      'server/tests/**/*.test.ts',
      'src/features/chat/__tests__/**/*.test.ts',
      'src/features/preview/*.test.ts',
    ],
    environment: 'node',
    coverage: {
      provider: 'v8',
      all: true,
      reporter: ['text', 'text-summary', 'json-summary'],
      include: [
        'server/src/services/cron.ts',
        'server/src/services/contextBudget.ts',
        'server/src/services/promptBudget.ts',
        'server/src/services/subagentCaps.ts',
        'server/src/tools/patch.ts',
        'server/src/tools/schema.ts',
        'server/src/store/schema.ts',
        'server/src/utils/diff.ts',
        'server/src/llm/pricing.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 70,
        // 逐文件阈值：不允许再靠其它模块的高覆盖率把短板抬过线。
        'server/src/services/contextBudget.ts': { lines: 90, functions: 100, branches: 90 },
        'server/src/tools/patch.ts': { lines: 80, functions: 80, branches: 75 },
        'server/src/services/promptBudget.ts': { lines: 95 },
        'server/src/services/subagentCaps.ts': { lines: 95 },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
})
