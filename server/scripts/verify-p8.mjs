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
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p8-'))
process.env.WEXORA_SERVER_DATA = tmp

const { SessionService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js')).href)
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

// ------------------------------------------------------------------ C-14 导出下载面（HEAD / ZIP / 后代 / media / 404）
{
  const { createServer } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'server.js')).href)
  const { default: JSZip } = await import('jszip')
  const rootRec = sessions.records.find((r) => r.sessionId === id)
  rootRec.messages.push({ role: 'user', content: '根会话导出正文 C14', time: Date.now() })
  const child = sessions.create({ workspaceId: 'default', cwd: tmp })
  const childRec = sessions.records.find((r) => r.sessionId === child.sessionId)
  childRec.parentSessionId = id
  childRec.messages.push({ role: 'assistant', content: '子任务产出 C14', time: Date.now() })
  const att = sessions.attachment(id, {
    name: 'pixel.png',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  })

  const server = createServer({
    host: '127.0.0.1',
    port: 0,
    token: 'c14-token',
    sessionExport: {
      prepare: ({ sessionId, includeDescendants, format }) =>
        sessions.exportBundle(sessionId, { includeDescendants, format }),
    },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = 'http://127.0.0.1:' + port
  const auth = { authorization: 'Bearer c14-token' }
  try {
    const headRes = await fetch(base + '/api/session.export?sessionId=' + id, { method: 'HEAD', headers: auth })
    const headLen = Number(headRes.headers.get('content-length') ?? '0')
    const headBuf = await headRes.arrayBuffer()
    check('C-14 ① HEAD 返回 200 + content-length 且无 body', headRes.status === 200 && headLen > 0 && headBuf.byteLength === 0, 'status=' + headRes.status + ' len=' + headLen + ' body=' + headBuf.byteLength)

    const getRes = await fetch(base + '/api/session.export?sessionId=' + id + '&includeDescendants=true', { headers: auth })
    const zipBuf = Buffer.from(await getRes.arrayBuffer())
    const zip = await JSZip.loadAsync(zipBuf)
    const names = Object.keys(zip.files)
    const rootFileName = sessions.export(id, 'markdown').filename
    const rootInZip = zip.file(rootFileName)
    const rootText = rootInZip ? await rootInZip.async('string') : ''
    const expectedRootText = sessions.export(id, 'markdown').text
    check(
      'C-14 ② ZIP 含根会话 + subagents/<childId> + media/<attachmentId>',
      getRes.status === 200 && rootFileName.length > 0 && rootInZip !== null &&
        names.some((n) => n.startsWith('subagents/' + child.sessionId)) &&
        names.some((n) => n.startsWith('media/' + att.attachmentId)),
      JSON.stringify(names),
    )
    check('C-14 ④ ZIP 内根 markdown 与 session.export(markdown) 逐字一致', rootText === expectedRootText, 'len=' + rootText.length + ' vs ' + expectedRootText.length)

    const missRes = await fetch(base + '/api/session.export?sessionId=nonexistent-session-404', { headers: auth })
    const missBody = await missRes.json()
    const headMiss = await fetch(base + '/api/session.export?sessionId=nonexistent-session-404', { method: 'HEAD', headers: auth })
    check(
      'C-14 ③ 不存在 sessionId GET/HEAD 均 404 且 message 非「未实现」',
      missRes.status === 404 && headMiss.status === 404 && typeof missBody.message === 'string' && !missBody.message.includes('unavailable') && !missBody.message.includes('not configured'),
      JSON.stringify({ status: missRes.status, body: missBody }),
    )
  } finally {
    server.close()
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
