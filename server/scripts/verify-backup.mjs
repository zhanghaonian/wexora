/**
 * 备份 / 恢复验证（P0-18）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-backup.mjs
 *
 * 在临时数据目录里写入配置 / 凭据 / 会话分片，创建备份、改动文件、恢复，
 * 断言恢复后内容回到备份时状态，并生成「恢复前」安全快照。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-backup-'))
process.env.WEXORA_SERVER_DATA = tmp

fs.mkdirSync(path.join(tmp, 'settings'), { recursive: true })
fs.mkdirSync(path.join(tmp, 'sessions'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'settings', 'base.json'), '{"revision":1}', 'utf8')
fs.writeFileSync(path.join(tmp, 'credentials.json'), '{"values":{}}', 'utf8')
fs.writeFileSync(path.join(tmp, 'sessions.json'), '{"sessions":[]}', 'utf8')
fs.writeFileSync(path.join(tmp, 'sessions', 's1.json'), '{"record":{"sessionId":"s1"}}', 'utf8')

const { BackupService } = await import(path.join(SERVER_ROOT, 'dist', 'services', 'backup.js'))
const backup = new BackupService({ root: path.join(tmp, 'backups') })
const summary = backup.create({ label: 'unit-test' })

fs.writeFileSync(path.join(tmp, 'settings', 'base.json'), '{"revision":2}', 'utf8')
const restored = backup.restore(summary.id)
const after = fs.readFileSync(path.join(tmp, 'settings', 'base.json'), 'utf8')

const results = [
  ['备份文件数 > 0', summary.files > 0],
  ['备份字节数 > 0', summary.bytes > 0],
  ['恢复后配置回到备份时状态', after === '{"revision":1}'],
  ['恢复前自动快照', restored.safety.id !== summary.id],
  ['备份列表包含两份', backup.list().backups.length >= 2],
]

let failed = 0
for (const [name, ok] of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
