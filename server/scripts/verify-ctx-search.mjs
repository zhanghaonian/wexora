/**
 * X-10：会话检索覆盖完整工具结果、hasMore / cursor 分页与性能（P95 < 200ms）。
 *
 * 用法（先构建 server）：node server/scripts/verify-ctx-search.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ctx-search-'))
process.env.WEXORA_SERVER_DATA = tmp

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
const result = esbuild.buildSync({
  stdin: { contents: "export { SessionService } from './sessions.ts';\n", resolveDir: path.join(SERVER_ROOT, 'src', 'services'), loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href) },
})
const { SessionService } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail })
const sessions = new SessionService()

try {
  // (a) 30KB tool/result 尾部标记可检索（trim 前的完整事件内容）
  const { sessionId: s1 } = sessions.create({ title: 'tool-marker-source' })
  const marker = 'UNIQUE_MARKER_XYZ'
  const bigText = 'build output line\n'.repeat(1800) + marker
  sessions.appendExternal(s1, 'tool/result', {
    turn: 1,
    step: 1,
    callName: 'run_command',
    message: { role: 'tool', content: [{ type: 'text', text: bigText }] },
    output: { stdout: bigText },
  })
  const hitA = sessions.search(marker)
  const itemA = hitA.items.find((it) => it.sessionId === s1)
  check('X-10 (a) tool/result 尾部 30KB 后标记可检索', itemA !== undefined, JSON.stringify(hitA))
  check('X-10 (a) 命中记录带 eventSeq / toolName 维度', itemA?.toolName === 'run_command' && typeof itemA?.eventSeq === 'number', JSON.stringify(itemA))

  // (b) 30 个匹配会话：默认分页第一页 20 条 hasMore=true，第二页 10 条
  for (let i = 0; i < 30; i += 1) {
    const { sessionId } = sessions.create({ title: `page-target-${i}` })
    sessions.appendExternal(sessionId, 'user/message', { content: `PAGETOKEN_${'Z'} body ${i}` })
  }
  // 上条 content 带下划线，索引与精确子串统一使用查询短语
  // 使用一个所有 30 条都精确包含而其它会话不含的短语
  // 直接通过内部记录写入统一短语并重建索引（纯测试夹具）
  for (const rec of sessions.records) {
    if (rec.title.startsWith('page-target-')) {
      rec.messages.push({ role: 'user', content: `unique_page_phrase 第 ${rec.title} 条`, time: Date.now() })
      rec.updatedAt = Date.now()
    }
  }
  sessions.rebuildSearchIndex()
  const page1 = sessions.search('unique_page_phrase')
  const page2 = sessions.search('unique_page_phrase', { cursor: page1.nextCursor })
  const unionIds = new Set([...page1.items, ...page2.items].map((it) => it.sessionId))
  check('X-10 (b) 默认分页第一页 hasMore=true 且带 nextCursor', page1.items.length === 20 && page1.hasMore === true && typeof page1.nextCursor === 'string', `len=${page1.items.length} hasMore=${page1.hasMore}`)
  check('X-10 (b) 第二页取到剩余 10 条且 hasMore=false', page2.items.length === 10 && page2.hasMore === false && unionIds.size === 30, `p2=${page2.items.length} hasMore=${page2.hasMore} union=${unionIds.size}`)

  // (c) 500 会话 × 500 消息 P95 < 200ms
  const now = Date.now()
  for (let i = 0; i < 500; i += 1) {
    const msgs = []
    for (let j = 0; j < 500; j += 1) {
      msgs.push({ role: 'assistant', content: `普通消息 ${i}-${j} 讨论构建配置与单元测试`, time: now - i })
    }
    msgs.push({ role: 'tool', content: `第 ${i} 个会话末尾 perf_token_${i}`, time: now - i })
    sessions.records.push({
      sessionId: `perf-${i}`,
      title: `perf-${i}`,
      workspaceId: 'default',
      cwd: tmp,
      messages: msgs,
      events: [],
      seq: 1,
      updatedAt: now - i,
      createdAt: now - i,
      running: false,
      blank: false,
    })
  }
  sessions.rebuildSearchIndex()
  // 预热
  sessions.search('perf_token_42')
  const durations = []
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now()
    const r = sessions.search(i % 3 === 0 ? 'perf_token_7' : '单元测试')
    durations.push(performance.now() - t0)
    if (r.items.length === 0) throw new Error('expected non-empty search result')
  }
  durations.sort((a, b) => a - b)
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1]
  check('X-10 (c) 500×500 检索 P95 < 200ms', p95 < 200, `p95=${p95.toFixed(1)}ms max=${durations[durations.length - 1].toFixed(1)}ms`)
} catch (error) {
  check('X-10 脚本执行无未捕获异常', false, error instanceof Error ? error.stack : String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {
  /* ignore */
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)
