/**
 * P7 办公与多模态验证（DOCX/CSV/SVG/ICS/EML、Notebook、OCR、IM webhook）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p7.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p7-'))
process.env.WEXORA_SERVER_DATA = tmp

const { writeDocx, writeCsv, chartSvg, writeSvg, appendIcs, writeEml } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'officeWrite.js')).href
)
const { extractDocumentFile } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'documentText.js')).href)
const { runNotebook } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'notebook.js')).href)
const { runOcr } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'ocr.js')).href)
const { sendImWebhook } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'im.js')).href)
const { parseCsv, evaluateSheet, sheetToCsv } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sheet.js')).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// DOCX 写入 + 读回
const docxPath = path.join(tmp, 'test.docx')
writeDocx(docxPath, [
  { text: '标题', heading: true },
  { text: '第一段' },
  { text: '第二段' },
])
const docx = extractDocumentFile(docxPath)
check('DOCX 写入/读回', docx.kind === 'docx' && docx.text.includes('标题') && docx.text.includes('第二段'), JSON.stringify(docx))

// CSV 写入
const csvPath = path.join(tmp, 'test.csv')
writeCsv(csvPath, [
  ['名称', '数量'],
  ['A', 1],
  ['B', 2],
])
const csv = fs.readFileSync(csvPath, 'utf8')
check('CSV 写入', csv.includes('名称,数量') && csv.includes('A,1'), csv)

// SVG 图表
const svgPath = path.join(tmp, 'chart.svg')
writeSvg(svgPath, chartSvg({ type: 'bar', title: '测试', labels: ['A', 'B'], values: [1, 2] }))
const svg = fs.readFileSync(svgPath, 'utf8')
check('SVG 图表', svg.includes('<svg') && svg.includes('测试') && svg.includes('#4f7cff'), svg.slice(0, 100))

// ICS / EML
const icsPath = path.join(tmp, 'calendar.ics')
appendIcs(icsPath, { title: '会议', start: '2026-12-22T10:00:00Z', end: '2026-12-22T11:00:00Z' })
const ics = fs.readFileSync(icsPath, 'utf8')
check('ICS 日历', ics.includes('BEGIN:VEVENT') && ics.includes('会议'), ics.slice(0, 100))
const emlPath = path.join(tmp, 'mail.eml')
writeEml(emlPath, { to: 'a@example.com', subject: '测试', body: '正文' })
const eml = fs.readFileSync(emlPath, 'utf8')
check('EML 邮件草稿', eml.includes('To: a@example.com') && eml.includes('正文'), eml.slice(0, 100))

// Notebook
const notebook = await runNotebook({ language: 'node', code: 'console.log(1+1)', timeoutMs: 10_000 })
check('Notebook 执行', notebook.exitCode === 0 && notebook.stdout.trim() === '2', JSON.stringify(notebook))

// OCR（没有 tesseract 时返回 available=false，也算通过）
const ocr = await runOcr(path.join(tmp, 'missing.png'))
check('OCR 返回结构', typeof ocr.available === 'boolean' && typeof ocr.text === 'string', JSON.stringify(ocr))

// IM webhook
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, body }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
// 本地回环接收端显式 opt-in allowLoopback；默认仍拒绝回环（T-11）。
const im = await sendImWebhook(`http://127.0.0.1:${port}/webhook`, 'hello', { allowLoopback: true })
server.close()
check('IM webhook', im.ok === true, JSON.stringify(im))

// 表格公式
const sheet = evaluateSheet(parseCsv('名称,数量,单价,总价\nA,2,3,=B2*C2\nB,4,5,=B3*C3\n合计,,,=SUM(D2:D3)'))
const total = sheet.grid[3]?.[3]
check('表格公式求值', total === 26 && sheet.formulas === 3, JSON.stringify(sheet))
check('表格 CSV 输出', sheetToCsv(sheet.grid).includes('26'))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
