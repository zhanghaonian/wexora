/**
 * P8 会话 / UX / 平台验证（搜索、置顶/星标/标签、导出/导入、分享、分叉）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p8.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p8-'))
process.env.WEXORA_SERVER_DATA = tmp

const { SessionService } = await import(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js'))
const sessions = new SessionService(undefined)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const created = sessions.create({ workspaceId: 'default', cwd: tmp })
const id = created.sessionId
sessions.rename(id, 'P8 会话测试')
sessions.tag(id, ['工作', 'P8'])
sessions.pin(id, true)
sessions.star(id, true)

check('会话创建', sessions.list().items.some((item) => item.sessionId === id))
check('置顶 / 星标 / 标签', (() => {
  const meta = sessions.meta(id)
  return meta.pinned === true && meta.starred === true && meta.tags.includes('P8')
})(), JSON.stringify(sessions.meta(id)))
check('全文搜索标题', sessions.search('P8 会话').items.some((item) => item.sessionId === id))

const exported = sessions.export(id, 'markdown')
check('Markdown 导出', exported.text.includes('P8 会话测试') && exported.filename.endsWith('.md'), JSON.stringify(exported))
const json = sessions.export(id, 'json')
check('JSON 导出', json.text.includes('P8 会话测试') && json.filename.endsWith('.json'))

const imported = sessions.importSessions({ sessions: [JSON.parse(json.text)] })
check('会话导入', imported.imported === 1, JSON.stringify(imported))

const share = sessions.share(id, 1)
const shared = sessions.shared(share.token)
check('会话分享', shared !== undefined && shared.markdown.includes('P8 会话测试'), JSON.stringify(shared))
sessions.unshare(id)
check('取消分享', sessions.shared(share.token) === undefined)

const fork = sessions.forkAt(id, 0)
check('从事件分叉', fork.sessionId !== id && sessions.list().items.some((item) => item.sessionId === fork.sessionId))

const trace = sessions.trace(id, 100)
check('会话 trace', trace.events.length >= 1 && trace.events.some((event) => event.type === 'session/renamed'), JSON.stringify(trace.events.map((event) => event.type)))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
