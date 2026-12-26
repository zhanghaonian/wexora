import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Vite 配置：React 18 + TS，产物喂给 Electron 壳内的本地静态服务。
 *
 * 产物布局（与 shell/main.js 的静态映射对齐）：
 *   GET /            -> web/index.html
 *   GET /static/*    -> web/*  （shell 会把 /static 前缀剥掉）
 * 因此 base 必须是 /static/，否则 assets 请求会 404。
 *
 * 后端地址用 VITE_API_TARGET 覆盖（dev server 联调用）。
 */
export default defineConfig({
  base: '/static/',
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5273,
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:8000',
        changeOrigin: true,
        // dev 下行帧走 WebSocket；不开 ws 代理则前端收不到 mux/host 帧
        // （表现为新建会话不实时归组、工具/问答卡片不更新）。
        ws: true,
      },
    },
  },
  build: {
    // 绝对路径：相对写法会按 vite root 解析，容易写到项目外。
    outDir: fileURLToPath(new URL('./web', import.meta.url)),
    emptyOutDir: true,
    // E-7：告警阈值可由 WEXORA_CHUNK_WARNING_LIMIT_KB 控制；真正的硬预算是
    // scripts/check-web-budget.mjs（默认 900KB）在 CI 里阻断超限 chunk。
    chunkSizeWarningLimit: Number(process.env.WEXORA_CHUNK_WARNING_LIMIT_KB ?? 900),
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          // 只拆非 dsh 的第三方库（@deepseek-ai 的 cordis/client 插件模块图保持 Vite 默认装配，
          // 避免破坏动态 client bundle 之间的共享引用）。
          const afterNm = id.split('node_modules/').pop() ?? ''
          const parts = afterNm.split('/')
          const pkg = parts[0]?.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
          if (!pkg || pkg.startsWith('@deepseek-ai/') || pkg.startsWith('@shikijs/') || pkg === 'shiki') return undefined
          return 'vendor-' + pkg.replace(/[^a-zA-Z0-9_-]/g, '_')
        },
      },
    },
  },
})
