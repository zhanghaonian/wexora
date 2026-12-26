import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

type UpdaterInstance = import('../src/services/updater.js').Updater
let UpdaterCtor: new (options: { version: string; manifestUrl?: string; channel?: string }) => UpdaterInstance
let compareVersions: (a: string, b: string) => number

let dataDir = ''
const servers: http.Server[] = []

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-updater-boot-'))
  process.env.WEXORA_SERVER_DATA = dataDir
  const mod = await import('../src/services/updater.js')
  UpdaterCtor = mod.Updater
  compareVersions = mod.compareVersions
})

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-updater-case-'))
  process.env.WEXORA_SERVER_DATA = dataDir
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((srv) => new Promise<void>((resolve) => {
    srv.closeAllConnections?.()
    srv.close(() => resolve())
  })))
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server listen failed')
  return `http://127.0.0.1:${address.port}`
}

function hashHex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

describe('version gate CHANGELOG section check', () => {
  it('requires a non-empty section for current package version (rejects missing or wrong-version sections)', async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-version-gate-'))
    try {
      fs.mkdirSync(path.join(fixture, 'server', 'src'), { recursive: true })
      fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ version: '1.2.3' }))
      fs.mkdirSync(path.join(fixture, 'server'), { recursive: true })
      fs.writeFileSync(path.join(fixture, 'server', 'package.json'), JSON.stringify({ version: '1.2.3' }))
      fs.writeFileSync(path.join(fixture, 'server', 'src', 'methods.ts'), "import { HOST_VERSION } from './version.js'\nexport { HOST_VERSION }\n")
      fs.writeFileSync(path.join(fixture, 'server', 'src', 'version.ts'), "import { readFileSync } from 'node:fs' // package.json\n")
      const changelogPath = path.join(fixture, 'CHANGELOG.md')
      fs.writeFileSync(changelogPath, '## [1.2.3] - 2026-12-25\n\n### Fixed\n\n- 修复了版本更新检查与系统通知投递中的若干已知问题\n\n## [1.2.2]\n\n- 旧版\n')

      const gate = await import('../../scripts/check-version.mjs')
      expect(await gate.collectVersionIssues(fixture)).toEqual([])

      // 只有 Unreleased 或其他版本段落时必须拦截。
      fs.writeFileSync(changelogPath, '## [Unreleased]\n\n- 未发布内容\n\n## [1.2.2]\n\n- 旧版说明很长\n')
      const issues = await gate.collectVersionIssues(fixture)
      expect(issues.some((msg: string) => msg.includes('[1.2.3]'))).toBe(true)
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true })
    }
  })
})

describe('Updater version comparison and manifest validation', () => {
  it('follows semver prerelease precedence', () => {
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0)
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
  })

  it('rejects non-http URLs and malformed sha256 without throwing out of check()', async () => {
    const updater = new UpdaterCtor({ version: '1.0.0', manifestUrl: 'file:///tmp/manifest.json' })
    const checked = await updater.check()
    expect(checked.updateAvailable).toBe(false)
    expect(updater.status().error).toContain('http/https')

    const base = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '2.0.0', url: 'http://127.0.0.1/pkg.zip', sha256: 'bad' }))
    })
    const second = new UpdaterCtor({ version: '1.0.0', manifestUrl: `${base}/manifest.json` })
    expect((await second.check()).updateAvailable).toBe(false)
    expect(second.status().error).toContain('sha256')
  })
})

describe('Updater resumable download integrity', () => {
  const payload = Buffer.from('0123456789abcdef'.repeat(1024))

  function manifestFor(base: string, sha = hashHex(payload)) {
    return { version: '2.0.0', url: `${base}/pkg.zip`, sha256: sha }
  }

  function prefillPart(version: string, content: Buffer): string {
    const updatesDir = path.join(dataDir, 'updates')
    fs.mkdirSync(updatesDir, { recursive: true })
    const part = path.join(updatesDir, `wexora-${version}.zip.part`)
    fs.writeFileSync(part, content)
    return part
  }

  it('truncates stale .part when server ignores Range and returns 200 (no corrupt concatenation)', async () => {
    prefillPart('2.0.0', Buffer.from('CORRUPT-PREFIX-THAT-SHOULD-NOT-SURVIVE'))
    let seenRange: string | undefined = 'not-called'
    const base = await startServer((req, res) => {
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(manifestFor(base)))
        return
      }
      seenRange = req.headers.range
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(payload.length) })
      res.end(payload)
    })
    const updater = new UpdaterCtor({ version: '1.0.0', manifestUrl: `${base}/manifest.json` })
    expect((await updater.check()).updateAvailable).toBe(true)
    const result = await updater.download()
    expect(seenRange).toContain('bytes=')
    expect(result.sha256).toBe(hashHex(payload))
    expect(fs.readFileSync(result.path)).toEqual(payload)
    expect(updater.status().progress).toBeUndefined()
  })

  it('appends only on 206 and recovers from 416 by resetting .part once', async () => {
    const half = 4096
    prefillPart('2.0.0', payload.subarray(0, half))
    const ranges: string[] = []
    const base = await startServer((req, res) => {
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(manifestFor(base)))
        return
      }
      const range = req.headers.range
      if (range) ranges.push(range)
      if (range === `bytes=${half}-`) {
        res.writeHead(206, { 'content-range': `bytes ${half}-${payload.length - 1}/${payload.length}`, 'content-length': String(payload.length - half) })
        res.end(payload.subarray(half))
        return
      }
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.end(payload)
    })
    const resumed = new UpdaterCtor({ version: '1.0.0', manifestUrl: `${base}/manifest.json` })
    await resumed.check()
    const downloaded = await resumed.download()
    expect(ranges).toEqual([`bytes=${half}-`])
    expect(fs.readFileSync(downloaded.path)).toEqual(payload)

    // 416 场景：.part 比远端文件还大，第一次 416 → 清 .part → 第二次整包 200。
    prefillPart('3.0.0', Buffer.alloc(payload.length + 500))
    let reqCount = 0
    const base416 = await startServer((req, res) => {
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ...manifestFor(base416), version: '3.0.0', url: `${base416}/big.zip` }))
        return
      }
      reqCount += 1
      if (req.headers.range) {
        res.writeHead(416)
        res.end()
        return
      }
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.end(payload)
    })
    const overflow = new UpdaterCtor({ version: '1.0.0', manifestUrl: `${base416}/manifest.json` })
    await overflow.check()
    const recovered = await overflow.download()
    expect(reqCount).toBe(2)
    expect(fs.readFileSync(recovered.path)).toEqual(payload)
  })

  it('rejects staging paths outside the cache directory', async () => {
    const base = await startServer((req, res) => {
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(manifestFor(base)))
        return
      }
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.end(payload)
    })
    const updater = new UpdaterCtor({ version: '1.0.0', manifestUrl: `${base}/manifest.json` })
    await updater.check()
    const outside = path.join(dataDir, 'evil.zip')
    fs.writeFileSync(outside, payload)
    expect(() => updater.stage({ path: outside, sha256: hashHex(payload) })).toThrow(/缓存目录|尚未完成下载/)
    const ok = await updater.download()
    expect(updater.stage(ok).version).toBe('2.0.0')
    expect(updater.rollback().restored).toBe(true)
  })
})
