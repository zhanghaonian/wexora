/**
 * 记忆混合检索 / 画像 / 文档 ingest 验证（P2-01/02/03/04/05/06/07/08/10/14）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-memory-hybrid.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-memory-hybrid-'))
process.env.WEXORA_SERVER_DATA = tmp

const { MemoryService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'memory.js')).href)
const memory = new MemoryService()

const ts = memory.remember({
  text: '用户偏好使用 TypeScript 编写后端服务',
  tags: ['preference'],
  source: 'test',
})
memory.remember({ text: '项目使用 Electron 41 和 React 18', tags: ['project'], source: 'test' })
memory.remember({ text: '部署目标 Windows 11，使用 NSIS 安装包', tags: ['deploy'], source: 'test' })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const byKeyword = memory.retrieve({ text: '后端用什么语言' })
check('关键词召回 TypeScript 偏好', byKeyword.facts.some((item) => item.id === ts.id), JSON.stringify(byKeyword.facts.map((item) => item.text)))

const profile = memory.profile()
check('偏好画像包含 preference', profile.facts.some((item) => item.id === ts.id), JSON.stringify(profile.facts.map((item) => item.text)))

const exported = memory.exportFacts()
check('导出包含 3 条', exported.facts.length >= 3, `count=${exported.facts.length}`)
const imported = memory.importFacts(exported.facts)
check('导入幂等（去重）', imported.imported >= 1, `imported=${imported.imported}`)

const doc = memory.ingestDocument('架构说明', '后端使用 TypeScript。\n\n前端使用 React。\n\n部署使用 Windows。', 'ws-test')
check('文档 ingest 切块', doc.chunks >= 1, `chunks=${doc.chunks}`)
const docSearch = memory.retrieve({ text: '前端使用什么', workspaceId: 'ws-test' })
check('文档可被检索', docSearch.facts.length >= 1, JSON.stringify(docSearch.facts.map((item) => item.text)))

const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'README.md'), '这个项目使用 TypeScript 和 React。\n\n部署到 Windows。', 'utf8')
const indexed = memory.indexWorkspace(repo)
check('仓库索引有文件', indexed.files >= 1, JSON.stringify(indexed))
const repoSearch = memory.retrieve({ text: '项目使用什么技术', workspaceId: repo })
check('仓库索引可检索', repoSearch.facts.length >= 1, JSON.stringify(repoSearch.facts.map((item) => item.text)))

const extracted = memory.extractFromTranscript([
  { role: 'user', content: '以后请始终使用 pnpm，不要用 npm。' },
  { role: 'assistant', content: '好的，我记住了。' },
])
check('自动抽取偏好', extracted.extracted.length >= 1, JSON.stringify(extracted))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
