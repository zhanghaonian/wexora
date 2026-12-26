/**
 * 会话分片验证（P0-13）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-session-sharding.mjs
 *
 * 写入旧格式 sessions.json（完整记录），构造 SessionService 后断言：
 *   - 生成了 sessions/<id>.json 分片；
 *   - sessions.json 变成摘要索引（不再含 events）；
 *   - 重新构造 SessionService 后记录仍能读回。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-session-shard-'))
process.env.WEXORA_SERVER_DATA = tmp

const now = Date.now()
const record = {
  sessionId: 's-shard',
  title: '分片测试',
  titleAuto: true,
  workspaceId: 'default',
  cwd: tmp,
  messages: [{ role: 'user', content: 'hello', time: now }],
  events: [{ type: 'turn/start', seq: 1, time: now, data: { turn: 1 } }],
  seq: 1,
  updatedAt: now,
  createdAt: now,
  running: false,
  blank: false,
}
fs.writeFileSync(path.join(tmp, 'sessions.json'), JSON.stringify({ sessions: [record] }), 'utf8')

const { SessionService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js')).href)
const service = new SessionService(undefined)
const shardPath = path.join(tmp, 'sessions', 's-shard.json')
const index = JSON.parse(fs.readFileSync(path.join(tmp, 'sessions.json'), 'utf8'))
const service2 = new SessionService(undefined)

const results = [
  ['分片文件已生成', fs.existsSync(shardPath)],
  ['索引不再含 events', index.sessions?.[0]?.events === undefined],
  ['索引保留 running 摘要', index.sessions?.[0]?.running === false],
  ['重新加载后记录仍在', service2.list().items.some((item) => item.sessionId === 's-shard')],
  ['重新加载后事件仍在', service2.history('s-shard').events.length === 1],
]

let failed = 0
for (const [name, ok] of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
