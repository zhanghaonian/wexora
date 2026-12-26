/**
 * 崩溃后会话 running 状态修复验证（P0-02）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-session-repair.mjs
 *
 * 直接 import 已编译的 `server/dist/services/sessions.js`，用临时数据目录
 * 写入一条 running:true 的会话，构造 SessionService 后断言：
 *   - 内存里的 running 已翻 false；
 *   - 落盘的 sessions.json 也已翻 false。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-session-repair-'))
process.env.WEXORA_SERVER_DATA = tmp

const now = Date.now()
const record = {
  sessionId: 's-repair',
  title: '修复测试',
  titleAuto: true,
  workspaceId: 'default',
  cwd: tmp,
  messages: [],
  events: [],
  seq: 0,
  updatedAt: now,
  createdAt: now,
  running: true,
  blank: false,
}
fs.writeFileSync(path.join(tmp, 'sessions.json'), JSON.stringify({ sessions: [record] }), 'utf8')

const { SessionService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js')).href)
const service = new SessionService(undefined)
const item = service.list().items.find((row) => row.sessionId === 's-repair')
const persisted = JSON.parse(fs.readFileSync(path.join(tmp, 'sessions.json'), 'utf8'))

const results = [
  ['内存 running 已修复', item?.running === false],
  ['落盘 running 已修复', persisted.sessions?.[0]?.running === false],
]

let failed = 0
for (const [name, ok] of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
