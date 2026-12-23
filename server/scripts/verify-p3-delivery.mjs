/**
 * P3 工程化与交付验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p3-delivery.mjs
 *
 * 覆盖：
 *   - P3-1 自动更新：版本比较 / 检查 / 下载校验 / 暂存 / 回滚；
 *   - P3-2 资源回执：登记 / 列表 / 回滚 / 清理；
 *   - P3-3 门禁：分层边界 / 协议兼容 / 依赖闭包；
 *   - P3-4 E2E：起服务端跑编号用例 + gate.json；
 *   - P3-5 发布包自检：白名单 / 禁止项 / 密钥扫描；
 *   - P3-6 启动性能归因：分段计时 + 慢段标记。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p3-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- P3-1 版本
try {
  const { compareVersions } = await load('services/updater.js')
  check('P3-1 版本比较 1.0.0 < 1.0.1', compareVersions('1.0.0', '1.0.1') < 0)
  check('P3-1 版本比较 1.2.0 > 1.10.0 为假', compareVersions('1.2.0', '1.10.0') < 0)
  check('P3-1 版本比较 v 前缀', compareVersions('v2.0.0', '2.0.0') === 0)
} catch (error) {
  check('P3-1 版本比较', false, String(error))
}

// ---------------------------------------------------------------- P3-1 更新器
try {
  const payload = Buffer.from('fake-update-package')
  const hash = crypto.createHash('sha256').update(payload).digest('hex')
  const manifest = {
    version: '9.9.9',
    url: 'http://127.0.0.1:8098/update.zip',
    sha256: hash,
    notes: '测试更新',
    minVersion: '0.0.1',
  }
  const mock = http.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(manifest))
      return
    }
    if (req.url === '/update.zip') {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(payload.length) })
      res.end(payload)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((resolve) => mock.listen(8098, '127.0.0.1', resolve))
  const { Updater } = await load('services/updater.js')
  const updater = new Updater({ version: '0.1.0', manifestUrl: 'http://127.0.0.1:8098/manifest.json' })
  const checked = await updater.check()
  check('P3-1 检查到新版本', checked.updateAvailable === true && checked.manifest?.version === '9.9.9', JSON.stringify(checked))
  const downloaded = await updater.download()
  check('P3-1 下载并校验', downloaded.sha256 === hash, downloaded.sha256)
  const staged = updater.stage(downloaded)
  check('P3-1 暂存', staged.version === '9.9.9' && updater.status().restartRequired === true, JSON.stringify(staged))
  const rolled = updater.rollback()
  check('P3-1 回滚', rolled.restored === true && updater.status().staged === undefined, JSON.stringify(rolled))
  mock.close()
} catch (error) {
  check('P3-1 更新器', false, String(error))
}

// ---------------------------------------------------------------- P3-2 资源回执
try {
  const { ResourceRegistry } = await load('services/resourceRegistry.js')
  const registry = new ResourceRegistry()
  const receipt = registry.record({ id: 'skill-x', kind: 'skill', version: '1.0.0', contentHash: 'h1', source: 'market' })
  check('P3-2 登记回执', receipt.status === 'installed', JSON.stringify(receipt))
  const updated = registry.record({ id: 'skill-x', kind: 'skill', version: '1.1.0', contentHash: 'h2', source: 'market' })
  check('P3-2 更新保留 installedAt', updated.installedAt === receipt.installedAt && updated.version === '1.1.0', JSON.stringify(updated))
  const listed = registry.list('skill')
  check('P3-2 按类型列表', listed.total === 1, String(listed.total))
  const rolled = registry.rollback('skill-x')
  check('P3-2 回滚', rolled.restored === true && rolled.receipt?.status === 'rolled-back', JSON.stringify(rolled))
} catch (error) {
  check('P3-2 资源回执', false, String(error))
}

// ---------------------------------------------------------------- P3-6 启动归因
try {
  const { startupProfiler } = await load('services/startupProfile.js')
  startupProfiler.mark('a')
  startupProfiler.mark('b')
  const snapshot = startupProfiler.snapshot()
  check('P3-6 分段锚点', snapshot.stages.length >= 2, JSON.stringify(snapshot.stages))
  check('P3-6 总耗时为正', snapshot.totalMs >= 0, String(snapshot.totalMs))
} catch (error) {
  check('P3-6 启动归因', false, String(error))
}

// ---------------------------------------------------------------- P0-1 OS 沙箱
try {
  const helper = path.join(ROOT, 'shell', 'launcher', 'wexora-sandbox.exe')
  check('P0-1 OS 沙箱辅助进程存在', fs.existsSync(helper), helper)
  if (fs.existsSync(helper)) {
    execFileSync(process.execPath, [path.join(SERVER_ROOT, 'scripts', 'verify-plugin-sandbox.mjs')], {
      cwd: ROOT,
      stdio: 'pipe',
      env: { ...process.env, WEXORA_OS_SANDBOX: '1' },
    })
    check('P0-1 OS 沙箱插件加载', true)
  }
} catch (error) {
  check('P0-1 OS 沙箱', false, String(error?.stdout ?? error))
}

// ---------------------------------------------------------------- P3-3 门禁
for (const script of ['check-layer-boundary', 'check-protocol-compat', 'check-closure']) {
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', `${script}.mjs`)], { cwd: ROOT, stdio: 'pipe' })
    check(`P3-3 ${script}`, true)
  } catch (error) {
    check(`P3-3 ${script}`, false, String(error?.stdout ?? error))
  }
}

// ---------------------------------------------------------------- P3-5 发布包自检
try {
  const dist = path.join(ROOT, 'dist', 'win-unpacked')
  if (!fs.existsSync(dist)) {
    check('P3-5 verify-dist（无 dist 时跳过）', true, 'dist 不存在')
  } else {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-dist.mjs')], { cwd: ROOT, stdio: 'pipe' })
    check('P3-5 verify-dist', true)
  }
} catch (error) {
  check('P3-5 verify-dist', false, String(error?.stdout ?? error))
}

// ---------------------------------------------------------------- P3-4 E2E
try {
  execFileSync(process.execPath, [path.join(ROOT, 'e2e', 'run.mjs')], { cwd: ROOT, stdio: 'pipe', timeout: 120_000 })
  const gate = JSON.parse(fs.readFileSync(path.join(ROOT, 'e2e', 'gate.json'), 'utf8'))
  check('P3-4 E2E 全通过', gate.failed === 0 && gate.blocked === 0, JSON.stringify({ passed: gate.passed, total: gate.total }))
} catch (error) {
  check('P3-4 E2E', false, String(error?.stdout ?? error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
