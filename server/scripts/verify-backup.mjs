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
import { fileURLToPath, pathToFileURL } from 'node:url'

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

const { BackupService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'backup.js')).href)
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

// ---- T-9：真实 DPAPI 信封 + 加密凭据 备份/恢复闭环 ----
const { CredentialsService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'credentials.js')).href)
const { setBackupCredentialRestorer } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'backup.js')).href)
const credentials = new CredentialsService()
setBackupCredentialRestorer(() => credentials.reload())
const SECRET_VALUE = 'sk-test-backup-secret-1234567890'
credentials.set('TEST_BACKUP_SECRET', SECRET_VALUE)
const credSummary = backup.create({ label: 'credential-envelope' })
const dpapiInBackup = fs.existsSync(path.join(credSummary.path, '.credential-key.dpapi'))
  || fs.existsSync(path.join(credSummary.path, '.credential-key'))
results.push(['备份包含主密钥信封（.credential-key.dpapi）', dpapiInBackup])

// 模拟恢复前：删掉本机密钥信封，并清空凭据密文文件（恢复前快照会再存一份坏状态，不影响验证）。
const dpapiPath = path.join(tmp, '.credential-key.dpapi')
const savedDpapi = fs.existsSync(dpapiPath) ? fs.readFileSync(dpapiPath) : undefined
if (savedDpapi !== undefined) fs.rmSync(dpapiPath, { force: true })
fs.writeFileSync(path.join(tmp, 'credentials.json'), '{"values":{},"sources":{}}', 'utf8')
let restoreOk = false
let reloadFailed = []
let restoredValue
try {
  backup.restore(credSummary.id)
  restoreOk = true
  const reloaded = credentials.reload()
  reloadFailed = reloaded.failedRefs
  restoredValue = credentials.resolve('TEST_BACKUP_SECRET')
} catch (error) {
  restoreOk = false
  console.error('[verify-backup] restore threw:', error)
}
results.push(['T-9 删除信封后恢复成功（DPAPI 同用户可解）', restoreOk])
results.push(['T-9 恢复后 reload 无解密失败项', reloadFailed.length === 0])
results.push(['T-9 恢复后凭据明文可正确解出', restoredValue === SECRET_VALUE])
results.push(['T-9 describe.configured === true', credentials.describe(['TEST_BACKUP_SECRET']).TEST_BACKUP_SECRET.configured === true])

// 解密失败显式报错路径：备份一份好状态，然后篡改 credentials.json 密文并直接 restore（restore 内部回调 reload 会检测 failedRefs）。
const badSummary = backup.create({ label: 'corrupt-cipher-test' })
const goodCredJson = fs.readFileSync(path.join(tmp, 'credentials.json'), 'utf8')
// 直接把备份里的 credentials.json 改成解不开的密文（信封保持原样，GCM tag 校验必失败）。
const badBackupCred = JSON.parse(goodCredJson)
badBackupCred.values.TEST_BACKUP_SECRET = '__encrypted__:AAAA:BBBB:CCCC'
fs.writeFileSync(path.join(badSummary.path, 'credentials.json'), JSON.stringify(badBackupCred), 'utf8')
let corruptThrew = false
try {
  backup.restore(badSummary.id)
} catch {
  corruptThrew = true
}
results.push(['T-9 恢复后凭据解密失败时显式抛错', corruptThrew])
// 还原正确凭据文件供清理前状态一致
fs.writeFileSync(path.join(tmp, 'credentials.json'), goodCredJson, 'utf8')
credentials.reload()

let failed = 0
for (const [name, ok] of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
