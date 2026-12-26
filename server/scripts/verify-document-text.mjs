/**
 * 文档文本抽取验证（P2-09）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-document-text.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const require = createRequire(import.meta.url)
const JSZip = require(require.resolve('jszip', { paths: [REPO_ROOT] }))

const { extractDocumentFile } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'documentText.js')).href
)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-document-text-'))
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

async function writeZip(file, entries) {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(entries)) zip.file(name, content)
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))
}

const docxPath = path.join(tmp, 'test.docx')
await writeZip(docxPath, {
  'word/document.xml':
    '<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>',
})
const docx = extractDocumentFile(docxPath)
check('DOCX 抽取', docx.kind === 'docx' && docx.text.includes('Hello DOCX') && docx.text.includes('第二段'), JSON.stringify(docx))

const xlsxPath = path.join(tmp, 'test.xlsx')
await writeZip(xlsxPath, {
  'xl/sharedStrings.xml': '<?xml version="1.0"?><sst><si><t>名称</t></si><si><t>数量</t></si></sst>',
  'xl/worksheets/sheet1.xml':
    '<?xml version="1.0"?><worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>42</v></c></row></sheetData></worksheet>',
})
const xlsx = extractDocumentFile(xlsxPath)
check('XLSX 抽取', xlsx.kind === 'xlsx' && xlsx.text.includes('名称') && xlsx.text.includes('42'), JSON.stringify(xlsx))

const pptxPath = path.join(tmp, 'test.pptx')
await writeZip(pptxPath, {
  'ppt/slides/slide1.xml':
    '<?xml version="1.0"?><p:sld xmlns:a="x"><p:cSld><p:spTree><a:t>Hello PPTX</a:t></p:spTree></p:cSld></p:sld>',
})
const pptx = extractDocumentFile(pptxPath)
check('PPTX 抽取', pptx.kind === 'pptx' && pptx.text.includes('Hello PPTX'), JSON.stringify(pptx))

const pdfPath = path.join(tmp, 'test.pdf')
fs.writeFileSync(
  pdfPath,
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length 14 >> stream\n(Hello PDF) Tj\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n',
  'latin1',
)
const pdf = extractDocumentFile(pdfPath)
check('PDF 抽取', pdf.kind === 'pdf' && pdf.text.includes('Hello PDF'), JSON.stringify(pdf))

const txtPath = path.join(tmp, 'test.txt')
fs.writeFileSync(txtPath, '纯文本内容', 'utf8')
const txt = extractDocumentFile(txtPath)
check('TXT 抽取', txt.kind === 'text' && txt.text === '纯文本内容', JSON.stringify(txt))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
