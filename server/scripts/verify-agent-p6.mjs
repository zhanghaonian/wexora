/**
 * P6（会话检查点 / 沙箱分发 / advisory 同步 / 租户隔离）验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p6.mjs
 *
 * 覆盖：
 *   1. P4-18：会话级 checkpoint / 列表 / 回滚 / 跨重启持久化；
 *   2. P5-8：沙箱二进制随包分发（SHA256 manifest、校验失败拒绝执行）；
 *   3. P5-9：advisory 镜像同步（合并去重、ETag 304、失败不覆盖）；
 *   4. P5-7：进程级租户数据目录隔离与 id 校验。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p6-agent-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild。请先 `npm install`。')
  process.exit(2)
}

function loadTs(entry, resolveDir) {
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-agent-p6-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    define: {
      'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href),
    },
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const servicesDir = path.join(SERVER_ROOT, 'src', 'services')
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function enhancements() {
  return {
    toolList: () => [],
    agentPreset: () => undefined,
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
  }
}

function recordOf(sessions, sessionId) {
  return JSON.parse(sessions.export(sessionId, 'json').text)
}

async function waitIdle(sessions, sessionId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = sessions.list().items.find((item) => item.sessionId === sessionId)
    if (record === undefined || record.running !== true) return
    await sleep(25)
  }
  throw new Error('等待回合结束超时')
}

try {
  // ------------------------------------------------------------ P4-18 会话检查点
  {
    const { SessionService } = await loadTs("export { SessionService } from './sessions.ts';\n", servicesDir)
    const executor = {
      async *chatStream() {
        yield { type: 'text-delta', index: 0, text: 'mock 回复' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const sessions = new SessionService(executor, enhancements())
    const { sessionId } = sessions.create({ title: 'P4-18 检查点' })
    sessions.selectModel(sessionId, 'openai', 'gpt-4.1')
    await sessions.prompt(sessionId, { content: [{ type: 'text', text: '第一问' }] })
    await waitIdle(sessions, sessionId)
    const firstTurn = recordOf(sessions, sessionId).messages.length
    const created = sessions.checkpoint(sessionId)
    await sessions.prompt(sessionId, { content: [{ type: 'text', text: '第二问' }] })
    await waitIdle(sessions, sessionId)
    const secondTurn = recordOf(sessions, sessionId).messages.length

    const listed = sessions.checkpoints(sessionId)
    const mine = listed.checkpoints.find((item) => item.id === created.id)
    check(
      'P4-18 checkpoint 可列出且摘要正确',
      mine !== undefined && mine.messagesLength === firstTurn && mine.turn <= (recordOf(sessions, sessionId).turn ?? 1),
      JSON.stringify(listed),
    )
    check('P4-18 检查点不返回 LLM 上下文', mine !== undefined && !('llmMessages' in mine), JSON.stringify(mine))

    sessions.rollback(sessionId, created.id)
    const after = recordOf(sessions, sessionId)
    check(
      'P4-18 回滚截断消息到检查点',
      after.messages.length === firstTurn && secondTurn > firstTurn,
      JSON.stringify({ before: secondTurn, after: after.messages.length, firstTurn }),
    )
    check(
      'P4-18 回滚写入审计事件',
      (after.events ?? []).some((entry) => entry.type === 'session/rollback' || entry.event?.type === 'session/rollback'),
      JSON.stringify((after.events ?? []).map((entry) => entry.type ?? entry.event?.type)),
    )
    let missingThrew = false
    try {
      sessions.rollback(sessionId, 'cp-does-not-exist')
    } catch {
      missingThrew = true
    }
    check('P4-18 未知检查点返回错误', missingThrew)

    // 跨重启：新实例从同一数据目录加载，检查点仍在。
    const reopened = new SessionService(executor, enhancements())
    const persisted = reopened.checkpoints(sessionId)
    check(
      'P4-18 检查点跨重启持久化',
      persisted.checkpoints.some((item) => item.id === created.id),
      JSON.stringify(persisted),
    )
  }

  // ------------------------------------------------------------ P5-8 沙箱分发
  {
    const collect = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'collect-sandbox-binaries.mjs')).href)
    const bundleDir = path.join(tmp, 'sandbox')
    const sourceFile = path.join(tmp, 'fake-bwrap')
    fs.writeFileSync(sourceFile, '#!/bin/sh\necho fake bwrap\n', 'utf8')
    const collected = collect.collectSandboxBinaries({
      platform: 'linux',
      arch: 'x64',
      outDir: bundleDir,
      sources: { bwrap: sourceFile },
    })
    check(
      'P5-8 生成分发产物与 SHA256 manifest',
      collected.entries.length === 1 &&
        collected.entries[0].sha256.length === 64 &&
        fs.existsSync(path.join(bundleDir, 'linux-x64', 'bwrap')) &&
        fs.existsSync(path.join(bundleDir, 'manifest.json')),
      JSON.stringify(collected),
    )
    const verified = collect.verifySandboxBundle(bundleDir, { platform: 'linux', arch: 'x64' })
    check('P5-8 manifest 校验通过', verified.ok && verified.checked === 1, JSON.stringify(verified))
  }

  // ------------------------------------------------------------ P5-9 advisory 同步
  {
    const { syncAdvisories, readAdvisorySyncMeta, mergeAdvisories, advisoryKey } = await loadTs(
      "export * from './advisorySync.ts';\n",
      servicesDir,
    )
    const dataDir = path.join(tmp, 'advisory')
    fs.mkdirSync(dataDir, { recursive: true })
    const mirror = path.join(tmp, 'mirror.json')
    fs.writeFileSync(
      mirror,
      JSON.stringify({
        advisories: [
          { id: 'CVE-2026-0001', package: 'left-pad', affectedRange: '<1.3.0', severity: 'high', summary: 'RCE' },
          { package: 'lodash', affectedRange: '<4.17.21', severity: 'moderate', summary: 'Prototype pollution' },
        ],
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(dataDir, 'advisories.json'),
      JSON.stringify({ advisories: [{ id: 'CVE-2026-0000', package: 'minimist', affectedRange: '<1.2.6', severity: 'low', summary: 'old' }] }),
      'utf8',
    )
    const first = await syncAdvisories({ source: mirror, dataDir })
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'advisories.json'), 'utf8'))
    check(
      'P5-9 首次同步合并去重',
      first.status === 'updated' && first.added === 2 && stored.advisories.length === 3,
      JSON.stringify(first),
    )
    const second = await syncAdvisories({ source: mirror, dataDir })
    check('P5-9 内容一致时不重复写入', second.status === 'up-to-date' && second.added === 0, JSON.stringify(second))

    // ETag / 304
    let calls = 0
    const etagDataDir = path.join(tmp, 'advisory-etag')
    fs.mkdirSync(etagDataDir, { recursive: true })
    const fetchImpl = async (_url, init = {}) => {
      calls += 1
      if (init.headers?.['if-none-match'] === '"v1"') {
        return new Response(null, { status: 304, headers: { etag: '"v1"' } })
      }
      return new Response(
        JSON.stringify([{ id: 'GHSA-1', package: 'express', affectedRange: '<4.19.0', severity: 'critical', summary: 'SSRF' }]),
        { status: 200, headers: { etag: '"v1"', 'content-type': 'application/json' } },
      )
    }
    const viaHttp = await syncAdvisories({ source: 'https://mirror.example/advisories.json', dataDir: etagDataDir, fetchImpl })
    const viaHttp304 = await syncAdvisories({ source: 'https://mirror.example/advisories.json', dataDir: etagDataDir, fetchImpl })
    const meta = readAdvisorySyncMeta(etagDataDir)
    check(
      'P5-9 HTTP 同步带 ETag，304 不覆盖',
      calls === 2 && viaHttp.status === 'updated' && viaHttp304.status === 'up-to-date' && meta?.etag === '"v1"',
      JSON.stringify({ calls, viaHttp, viaHttp304, meta }),
    )

    // 失败不覆盖已有数据
    const before = fs.readFileSync(path.join(dataDir, 'advisories.json'), 'utf8')
    const failed = await syncAdvisories({ source: path.join(tmp, 'missing.json'), dataDir })
    const after = fs.readFileSync(path.join(dataDir, 'advisories.json'), 'utf8')
    check(
      'P5-9 同步失败保留上一份漏洞库',
      failed.status === 'error' && before === after && typeof failed.reason === 'string',
      JSON.stringify(failed),
    )
    const invalid = path.join(tmp, 'invalid.json')
    fs.writeFileSync(invalid, JSON.stringify({ advisories: [{ summary: 'no package' }] }), 'utf8')
    const invalidResult = await syncAdvisories({ source: invalid, dataDir })
    check('P5-9 结构非法时拒绝写入', invalidResult.status === 'error', JSON.stringify(invalidResult))

    check(
      'P5-9 去重键优先真实 id',
      advisoryKey({ id: 'CVE-1', package: 'a', affectedRange: '*', severity: 'low', summary: '' }) === 'id:CVE-1' &&
        advisoryKey({ id: 'adv-1', package: 'a', affectedRange: '<1', severity: 'low', summary: '' }) === 'pkg:a@<1',
      '',
    )
    const merged = mergeAdvisories(
      [{ id: 'CVE-1', package: 'a', affectedRange: '*', severity: 'low', summary: 'old' }],
      [
        { id: 'CVE-1', package: 'a', affectedRange: '*', severity: 'high', summary: 'new' },
        { id: 'CVE-2', package: 'b', affectedRange: '*', severity: 'low', summary: '' },
      ],
    )
    check('P5-9 merge 统计新增 / 更新', merged.added === 1 && merged.updated === 1 && merged.rows[0].severity === 'high', JSON.stringify(merged))
  }

  // ------------------------------------------------------------ P5-7 租户隔离
  {
    const { tenantInfo, assertTenantId } = await loadTs("export * from './tenant.ts';\n", servicesDir)
    const { dataDir, dataRoot } = await loadTs("export * from '../store/paths.ts';\n", servicesDir)
    const savedTenant = process.env.WEXORA_TENANT_ID
    const savedData = process.env.WEXORA_SERVER_DATA
    try {
      const root = path.join(tmp, 'tenant-root')
      process.env.WEXORA_SERVER_DATA = root
      delete process.env.WEXORA_TENANT_ID
      check(
        'P5-7 未配置租户时保持单租户目录',
        dataDir() === path.resolve(root) && tenantInfo().isolated === false,
        JSON.stringify({ dataDir: dataDir(), root: dataRoot(), info: tenantInfo() }),
      )
      process.env.WEXORA_TENANT_ID = 'acme'
      fs.mkdirSync(dataDir(), { recursive: true })
      check(
        'P5-7 租户数据目录带命名空间',
        dataDir() === path.join(path.resolve(root), 'tenants', 'acme') && tenantInfo().tenantId === 'acme' && tenantInfo().isolated === true,
        JSON.stringify(tenantInfo()),
      )
      check('P5-7 租户目录已创建', fs.existsSync(dataDir()), dataDir())
      let invalidThrew = false
      process.env.WEXORA_TENANT_ID = 'bad id/with slash'
      try {
        assertTenantId()
      } catch {
        invalidThrew = true
      }
      check('P5-7 非法租户 id 启动即失败', invalidThrew, process.env.WEXORA_TENANT_ID)
    } finally {
      if (savedTenant === undefined) delete process.env.WEXORA_TENANT_ID
      else process.env.WEXORA_TENANT_ID = savedTenant
      if (savedData === undefined) delete process.env.WEXORA_SERVER_DATA
      else process.env.WEXORA_SERVER_DATA = savedData
    }
  }

  // ------------------------------------------------------------ RPC 接线静态检查
  {
    const methods = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'methods.ts'), 'utf8')
    const palette = fs.readFileSync(path.join(REPO_ROOT, 'src', 'features', 'chat', 'command-palette.tsx'), 'utf8')
    check(
      'P6 RPC 已注册（checkpoint / checkpoints / rollback / advisory / tenant）',
      ["'session.checkpoint'", "'session.checkpoints'", "'session.rollback'", "'advisory.sync'", "'advisory.status'", "'tenant.info'"].every(
        (name) => methods.includes(name),
      ),
      '',
    )
    check(
      'P6 命令面板提供检查点入口',
      palette.includes("'session.checkpoint'") && palette.includes("'session.checkpoints'") && palette.includes("'session.rollback'"),
      '',
    )
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
    const extra = JSON.stringify(pkg.build.extraResources)
    check(
      'P6 打包配置分发 dist/sandbox',
      extra.includes('"dist/sandbox"') && typeof pkg.scripts['sandbox:collect'] === 'string',
      extra,
    )
  }
  // ------------------------------------------------------------ C-13 根级租户选择、非法拒绝与配额
  {
    const root = path.join(tmp, 'c13-root')
    const savedData = process.env.WEXORA_SERVER_DATA
    const savedTenant = process.env.WEXORA_TENANT_ID
    try {
      process.env.WEXORA_SERVER_DATA = root
      delete process.env.WEXORA_TENANT_ID
      fs.mkdirSync(root, { recursive: true })
      const tenantMod = await loadTs("export * from './tenant.ts';\n", servicesDir)
      const sessionsMod = await loadTs("export { SessionService } from './sessions.ts';\n", servicesDir)
      const auditMod = await loadTs("export { AuditLog } from './audit.ts';\n", servicesDir)

      // ① tenant.id = 'acme' → 重建服务 → dataDir 以 tenants/acme 结尾，会话/审计文件都在该目录
      tenantMod.selectTenant({ id: 'acme' })
      const sAcme = new sessionsMod.SessionService()
      const { sessionId: acmeSid } = sAcme.create({ title: 'acme-session' })
      sAcme.persist?.()
      const logAcme = new auditMod.AuditLog()
      logAcme.record({ type: 'tenant.test', sessionId: acmeSid, outcome: 'ok' })
      const infoAcme = tenantMod.tenantInfo()
      const expectedDir = path.join(root, 'tenants', 'acme')
      check(
        'C-13 ① tenant.id=acme 后 tenantInfo().dataDir 与落盘隔离',
        infoAcme.dataDir === expectedDir && fs.existsSync(path.join(expectedDir, 'sessions', acmeSid + '.json')) && fs.existsSync(path.join(expectedDir, 'audit.jsonl')),
        JSON.stringify({ infoAcme, expectedDir }),
      )

      // ② tenant.id = '..' 在写入时拒绝且不破坏现有配置
      let badRejected = false
      try {
        tenantMod.selectTenant({ id: '..' })
      } catch (err) {
        badRejected = err?.code === 'bad-request' || /非法租户/.test(String(err?.message))
      }
      check(
        'C-13 ② 非法 tenant.id 在写入时拒绝且 tenantInfo 仍指向 acme',
        badRejected && tenantMod.tenantInfo().tenantId === 'acme',
        JSON.stringify({ badRejected, current: tenantMod.tenantInfo().tenantId }),
      )

      // ③ limits.sessions = 3 时第 4 个 session.create 返回 tenant-quota-exceeded
      tenantMod.selectTenant({ id: 'quota-ns', limits: { sessions: 3 } })
      const sQuota = new sessionsMod.SessionService()
      const createdIds = []
      for (let i = 0; i < 3; i += 1) createdIds.push(sQuota.create({ title: 'q' + i }).sessionId)
      let quotaCode = ''
      try {
        sQuota.create({ title: 'q4' })
      } catch (err) {
        quotaCode = err?.code ?? String(err)
      }
      const infoQuota = tenantMod.tenantInfo()
      check(
        'C-13 ③ limits.sessions=3 第 4 个会话返回 tenant-quota-exceeded 且 tenant.info 带 limits/usage',
        quotaCode === 'tenant-quota-exceeded' && infoQuota.limits?.sessions === 3 && infoQuota.usage.sessions >= 3,
        JSON.stringify({ quotaCode, infoQuota: { limits: infoQuota.limits, usage: infoQuota.usage } }),
      )
    } finally {
      try { fs.rmSync(path.join(root, 'tenant.json'), { force: true }) } catch { /* ignore */ }
      if (savedData === undefined) delete process.env.WEXORA_SERVER_DATA
      else process.env.WEXORA_SERVER_DATA = savedData
      if (savedTenant === undefined) delete process.env.WEXORA_TENANT_ID
      else process.env.WEXORA_TENANT_ID = savedTenant
    }
  }
} catch (error) {
  console.error(error)
  process.exit(2)
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
