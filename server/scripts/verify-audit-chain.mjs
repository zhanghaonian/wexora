/**
 * 审计哈希链验证（P0-6）。
 *
 * 用法：
 *   node server/scripts/verify-audit-chain.mjs
 *
 * 覆盖：
 *   1. 正常写入后链自洽；
 *   2. 篡改中间一条 → verify 报出断裂位置；
 *   3. 删除一条 → 链断；
 *   4. 轮换后新旧两段仍然衔接（用 WEXORA_AUDIT_MAX_BYTES 压低阈值触发）。
 *
 * 实现说明：audit.ts 是 TypeScript，这里用仓库自带的 esbuild 在内存里打包
 * （与 verify-tools.mjs 同一套做法），数据目录指向临时目录，不碰真实数据。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-audit-chain-'))
process.env.WEXORA_SERVER_DATA = tmp
process.env.WEXORA_AUDIT_MAX_BYTES = '4096'

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents: "import { auditLog } from './audit.ts'; export { auditLog };\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'services'),
    loader: 'ts',
    sourcefile: 'verify-audit-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'src', 'index.ts')).href) },
})
const { auditLog } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const auditFile = path.join(tmp, 'audit.jsonl')

try {
  // ---- 1. 正常写入 ----
  for (let index = 0; index < 5; index += 1) {
    auditLog.record({ type: 'test.event', actor: 'user', target: `target-${index}`, outcome: 'ok', data: { index } })
  }
  const first = auditLog.verify()
  check('正常写入后链自洽', first.ok, first.reason)
  check('校验条数为 5', first.checked === 5, String(first.checked))
  check('记录带 seq / prev / hash', (() => {
    const entries = auditLog.list(10)
    return entries.every((entry) => typeof entry.seq === 'number' && typeof entry.prev === 'string' && typeof entry.hash === 'string')
  })())

  // ---- 2. 篡改中间一条 ----
  const original = fs.readFileSync(auditFile, 'utf8')
  const lines = original.split('\n').filter((line) => line.trim().length > 0)
  const tampered = JSON.parse(lines[2])
  tampered.outcome = 'rejected'
  lines[2] = JSON.stringify(tampered)
  fs.writeFileSync(auditFile, `${lines.join('\n')}\n`, 'utf8')
  const broken = auditLog.verify()
  check('篡改后被检出', broken.ok === false, JSON.stringify(broken))
  check('断裂位置正确', broken.brokenAt === 3, String(broken.brokenAt))
  check('断裂原因可读', typeof broken.reason === 'string' && broken.reason.length > 0, broken.reason)

  // ---- 3. 删除一条 ----
  fs.writeFileSync(auditFile, `${lines.filter((_, index) => index !== 2).join('\n')}\n`, 'utf8')
  const deleted = auditLog.verify()
  check('删除后被检出', deleted.ok === false, JSON.stringify(deleted))

  // ---- 4. 恢复后重新校验 ----
  fs.writeFileSync(auditFile, original, 'utf8')
  const restored = auditLog.verify()
  check('恢复后链重新自洽', restored.ok, restored.reason)

  // ---- 4b. T-7：篡改中间一条并同步伪造 chain.json（攻击者没有 DPAPI 派生 HMAC 密钥） ----
  const chainFile = path.join(tmp, 'audit.chain.json')
  const chainOriginal = fs.readFileSync(chainFile, 'utf8')
  const forgeLines = original.split('\n').filter((line) => line.trim().length > 0)
  forgeLines[2] = JSON.stringify({ ...JSON.parse(forgeLines[2]), outcome: 'allowed-once' })
  const { createHash } = await import('node:crypto')
  let prev = ''
  const reforged = forgeLines.map((line, idx) => {
    const body = JSON.parse(line)
    delete body.hash
    body.prev = prev
    const hash = createHash('sha256').update(`${prev}\n${JSON.stringify(body)}`, 'utf8').digest('hex')
    prev = hash
    void idx
    return JSON.stringify({ ...body, hash })
  })
  fs.writeFileSync(auditFile, `${reforged.join('\n')}\n`, 'utf8')
  fs.writeFileSync(chainFile, JSON.stringify({ seq: forgeLines.length, lastHash: prev, anchor: '' }), 'utf8')
  const forgedReport = auditLog.verify()
  check('T-7 篡改+重写 chain.json 仍被 HMAC/MAC 检出', forgedReport.ok === false, JSON.stringify(forgedReport))
  fs.writeFileSync(auditFile, original, 'utf8')
  fs.writeFileSync(chainFile, chainOriginal, 'utf8')
  check('T-7 恢复后再次自洽', auditLog.verify().ok === true, JSON.stringify(auditLog.verify()))

  // ---- 4c. T-14：清空文件 / 坏行必须判失败 ----
  fs.writeFileSync(auditFile, '', 'utf8')
  const emptyReport = auditLog.verify()
  check('T-14 清空 audit.jsonl 判失败且 reason 含「为空」', emptyReport.ok === false && emptyReport.reason.includes('为空'), JSON.stringify(emptyReport))
  const badLines = original.split('\n').filter((line) => line.trim().length > 0)
  badLines[2] = 'not-json'
  fs.writeFileSync(auditFile, `${badLines.join('\n')}\n`, 'utf8')
  const malformedReport = auditLog.verify()
  check('T-14 第 3 行改成 not-json 判失败', malformedReport.ok === false && (malformedReport.malformed ?? 0) > 0, JSON.stringify(malformedReport))
  fs.writeFileSync(auditFile, original, 'utf8')
  check('T-14 测试后恢复自洽', auditLog.verify().ok === true, JSON.stringify(auditLog.verify()))

  // ---- 5. 轮换：压低阈值，写入到触发 rename ----
  for (let index = 0; index < 60; index += 1) {
    auditLog.record({
      type: 'test.bulk',
      actor: 'user',
      target: `bulk-${index}`,
      outcome: 'ok',
      data: { index, padding: 'x'.repeat(120) },
    })
  }
  const rotated = auditLog.verify()
  check('轮换后链自洽', rotated.ok, rotated.reason)
  check('轮换文件存在', fs.existsSync(`${auditFile}.1`))
  check('轮换锚点非空', rotated.anchor.length === 64, rotated.anchor)
  check('轮换文件内部自洽', rotated.rotatedOk, rotated.reason)
  check('轮换文件被校验', rotated.rotatedChecked > 0, String(rotated.rotatedChecked))

  // ---- 6. 导出带链校验结果 ----
  const exported = auditLog.exportWithChain()
  check('导出包含原文', typeof exported.text === 'string' && exported.text.length > 0)
  check('导出包含链结果', exported.chain.ok === true, JSON.stringify(exported.chain))
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)