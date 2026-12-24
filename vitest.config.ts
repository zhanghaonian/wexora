import { defineConfig } from 'vitest/config'
import path from 'node:path'

/**
 * 单元测试配置（P5-1）。
 *
 * 只测**纯函数**：cron 解析、补丁解析、schema 校验、diff、token 估算、
 * 成本估算。这些函数不碰文件系统 / 网络 / 进程，跑得快、断言稳。
 *
 * 集成测试（RPC 链路 / 工具执行 / MCP 传输）仍走 `server/scripts/verify-*.mjs`，
 * 它们需要真实进程与临时目录，不适合放进单测。
 */
export default defineConfig({
  test: {
    include: ['server/tests/**/*.test.ts', 'src/features/plugins/market/sandbox.test.ts'],
    environment: 'node',
    // 覆盖率只统计纯函数模块，避免把 Electron / 网络层算进来。
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary'],
      include: [
        'server/src/services/cron.ts',
        'server/src/services/contextBudget.ts',
        'server/src/services/promptBudget.ts',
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
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
})