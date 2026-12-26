/**
 * P2 第 7 批工程组门禁（E-8 / E-10 / E-11 / E-12）。
 *
 * - E-8：`tsc` 增量编译缓存 + 二次构建提速；`dev-server-watch.mjs` 产物变更真实重启子进程。
 * - E-10：版本号单一来源与 CHANGELOG 段落可被 release.yml 同款正则提取；updater 回滚兜底接线。
 * - E-11：ESLint 全量通过；内存探针验证 `exhaustive-deps` 与 `rules-of-hooks` 确实为 error 级；`check` 含 lint。
 * - E-12：`check-docs.mjs` 在沙盒基线通过，并对 5 类回归各自非零退出。
 *
 * 用法：node server/scripts/verify-p2-eng.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const nodeExe = process.execPath

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function runNode(args, options = {}) {
  return spawnSync(nodeExe, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    return typeof r.stdout === 'string' && r.stdout.includes(`"${pid}"`)
  }
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killTreeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
}

// ---------------------------------------------------------------- E-8 增量编译
{
  const tsconfig = path.join(REPO_ROOT, 'server', 'tsconfig.json')
  const tsconfigText = fs.readFileSync(tsconfig, 'utf8')
  check('E-8 server/tsconfig 开启 incremental 并指定 tsBuildInfoFile', /"incremental"\s*:\s*true/.test(tsconfigText) && /tsBuildInfoFile/.test(tsconfigText))

  const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  const run1Start = Date.now()
  const r1 = runNode([tscBin, '-p', 'server/tsconfig.json'])
  const t1 = Date.now() - run1Start
  const run2Start = Date.now()
  const r2 = runNode([tscBin, '-p', 'server/tsconfig.json'])
  const t2 = Date.now() - run2Start

  const buildInfoPath = path.join(REPO_ROOT, 'node_modules', '.tmp', 'tsconfig.server.tsbuildinfo')
  const infoExists = fs.existsSync(buildInfoPath)
  check('E-8 连续两次增量编译成功且生成 tsbuildinfo 缓存', r1.status === 0 && r2.status === 0 && infoExists, `t1=${t1}ms t2=${t2}ms cache=${infoExists}`)
  check('E-8 增量第二次编译提速（< 首次或 < 6s）', t2 < t1 || t2 < 6000, `first=${t1}ms second=${t2}ms`)

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  check(
    'E-8 dev:server / dev:server:watch 指向 dev-server-watch 且保留单次 dev:server:once',
    String(pkg.scripts['dev:server']).includes('dev-server-watch') &&
      String(pkg.scripts['dev:server:watch']).includes('dev-server-watch') &&
      pkg.scripts['dev:server:once'] !== undefined &&
      /dev-server-watch|--watch/.test(String(pkg.scripts['dev:server'])),
  )
}

// ---------------------------------------------------------------- E-8 热更真实重启
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-dev-watch-'))
  const distDir = path.join(tmpRoot, 'dist')
  fs.mkdirSync(distDir, { recursive: true })
  const appFile = path.join(distDir, 'app.mjs')
  const payloadFile = path.join(distDir, 'payload.txt')
  const writeApp = (tag) =>
    fs.writeFileSync(
      appFile,
      `import fs from 'node:fs'\n` +
        `import path from 'node:path'\n` +
        `import { fileURLToPath } from 'node:url'\n` +
        `const here = path.dirname(fileURLToPath(import.meta.url))\n` +
        `console.log('BOOT:' + fs.readFileSync(path.join(here, 'payload.txt'), 'utf8').trim() + ':pid=' + process.pid + ':${tag}')\n` +
        `setInterval(() => {}, 1000)\n`,
    )
  writeApp('boot')
  fs.writeFileSync(payloadFile, 'v1')

  let supervisor = null
  const childPids = new Set()
  let output = ''
  try {
    supervisor = spawn(
      nodeExe,
      [path.join(REPO_ROOT, 'scripts', 'dev-server-watch.mjs'), '--no-tsc', '--dist', distDir, '--entry', appFile, '--cwd', tmpRoot, '--debounce', '150'],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    supervisor.stdout.setEncoding('utf8')
    supervisor.stderr.setEncoding('utf8')
    const append = (chunk) => {
      output += chunk
    }
    supervisor.stdout.on('data', append)
    supervisor.stderr.on('data', append)

    const waitFor = async (predicate, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return true
        await sleep(100)
      }
      return false
    }

    const boot1Ok = await waitFor(() => output.includes('BOOT:v1:pid='), 10_000, 'BOOT:v1')
    const m1 = output.match(/BOOT:v1:pid=(\d+)/)
    if (m1) childPids.add(Number(m1[1]))

    // 改产物（模拟 tsc 编译输出更新）
    fs.writeFileSync(payloadFile, 'v2')
    writeApp('touch-v2')

    const boot2Ok = await waitFor(() => /BOOT:v2:pid=\d+/.test(output) && output.includes('重启后端'), 10_000, 'BOOT:v2')
    const m2 = output.match(/BOOT:v2:pid=(\d+)/)
    if (m2) childPids.add(Number(m2[1]))

    check('E-8 dev-server-watch 首次拉起子进程', boot1Ok, `pid=${m1 ? m1[1] : 'none'}`)
    check('E-8 dev-server-watch 检测到 .mjs 变更后防抖重启并加载新内容', boot2Ok && m1 !== null && m2 !== null && m1[1] !== m2[1], `firstPid=${m1?.[1]} secondPid=${m2?.[1]}`)

    killTreeSync(supervisor.pid)
    supervisor = null
    await sleep(500)
    const oldDead = m1 ? !isPidAlive(Number(m1[1])) : false
    const newDead = m2 ? !isPidAlive(Number(m2[1])) : false
    check('E-8 监督进程退出后无残留后端子进程', oldDead && newDead, `oldAlive=${!oldDead} newAlive=${!newDead}`)
  } catch (error) {
    check('E-8 热更 smoke 未抛异常', false, String(error))
  } finally {
    if (supervisor !== null) killTreeSync(supervisor.pid)
    for (const pid of childPids) killTreeSync(pid)
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- E-10 CHANGELOG / 版本 / 回滚
{
  const r = runNode([path.join(REPO_ROOT, 'scripts', 'check-version.mjs')])
  check('E-10 check-version.mjs 门禁通过（三处版本 + HOST_VERSION 单一来源）', r.status === 0, (r.stdout || r.stderr).trim().slice(0, 200))

  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  const version = String(rootPkg.version)
  const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
  // 与 .github/workflows/release.yml 的 PowerShell 正则同一模式：^## [$version] 到下一个 ## [ 或文末
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sectionRe = new RegExp(`^## \\[${escaped}\\][^\\r\\n]*\\r?\\n([\\s\\S]*?)(?=^## \\[|$(?![\\s\\S]))`, 'm')
  const m = sectionRe.exec(changelog)
  const section = m ? m[1].trim() : ''
  check('E-10 CHANGELOG 当前版本段落非空且含分类标题（release.yml 可直接提取）', section.length > 40 && section.includes('### Added') && section.includes('### Fixed'))

  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  check('E-10 release.yml 优先从 CHANGELOG.md 提取发行说明并保留 generate-notes 回落', workflow.includes('CHANGELOG.md') && workflow.includes('generate-notes'))

  const updater = fs.readFileSync(path.join(REPO_ROOT, 'shell', 'src', 'updater.ts'), 'utf8')
  check(
    'E-10 updater 安装前写 update-history.json、60s 自动检查、连续 3 次 60s 内退出弹回滚指引',
    updater.includes('update-history.json') && updater.includes('60_000') && updater.includes('rapidExits >= 3') && updater.includes('showMessageBox'),
  )
}

// ---------------------------------------------------------------- E-11 ESLint
{
  const eslintBin = path.join(REPO_ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js')
  const full = runNode([eslintBin, 'src', 'server/src', 'shell/src'])
  check('E-11 ESLint 全量检查 0 error（src / server/src / shell/src）', full.status === 0, full.status === 0 ? 'exit 0' : (full.stderr || full.stdout).slice(0, 400))

  const runProbe = (code) =>
    runNode([eslintBin, '--stdin', '--stdin-filename', 'src/__e11_probe__.tsx', '-f', 'json'], { input: code })

  const depsProbe = runProbe(
    `import { useEffect } from 'react'\nexport function Probe({ value }: { value: string }) {\n  useEffect(() => {\n    console.log(value)\n  }, [])\n  return null\n}\n`,
  )
  let depsHit = false
  try {
    const parsed = JSON.parse(depsProbe.stdout || '[]')
    depsHit = parsed.some((r) => (r.messages || []).some((msg) => msg.ruleId === 'react-hooks/exhaustive-deps' && msg.severity === 2))
  } catch {
    depsHit = false
  }
  check('E-11 内存探针：缺依赖 useEffect 触发 react-hooks/exhaustive-deps（error）', depsProbe.status !== 0 && depsHit, `exit=${depsProbe.status}`)

  const rulesProbe = runProbe(
    `import { useState } from 'react'\nexport function Probe({ cond }: { cond: boolean }) {\n  if (cond) { const [x] = useState(0); return x }\n  return null\n}\n`,
  )
  let rulesHit = false
  try {
    const parsed = JSON.parse(rulesProbe.stdout || '[]')
    rulesHit = parsed.some((r) => (r.messages || []).some((msg) => msg.ruleId === 'react-hooks/rules-of-hooks' && msg.severity === 2))
  } catch {
    rulesHit = false
  }
  check('E-11 内存探针：条件调用 Hook 触发 react-hooks/rules-of-hooks（error）', rulesProbe.status !== 0 && rulesHit, `exit=${rulesProbe.status}`)

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  check(
    'E-11 npm run check 串入 lint 与 any 预算门禁，engines.node 对齐 >=20',
    String(pkg.scripts.check).includes('npm run lint') && pkg.scripts.check.includes('check-any-budget') && String(pkg.engines?.node).includes('20'),
  )
}

// ---------------------------------------------------------------- E-12 check-docs 沙盒正负向
{
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-docs-sbx-'))
  const copyRel = (rel) => {
    const src = path.join(REPO_ROOT, rel)
    if (!fs.existsSync(src)) return
    const dest = path.join(sandbox, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
  try {
    const collectMd = (dir, depth = 0, out = []) => {
      if (depth > 3) return out
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name.startsWith('.')) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) collectMd(full, depth + 1, out)
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
      }
      return out
    }
    const mdFiles = collectMd(REPO_ROOT)
    for (const abs of mdFiles) copyRel(path.relative(REPO_ROOT, abs))
    for (const rel of [
      'package.json',
      'package-lock.json',
      'server/package.json',
      'server/src/methods.ts',
      'server/src/version.ts',
      'server/dist/version.js',
      'shell/src/updater.ts',
      'e2e/run.mjs',
    ]) {
      copyRel(rel)
    }

    // 测试与 verify 文件按真实文件名建空占位（check-docs 只用 readdirSync 计数）
    for (const name of fs.readdirSync(path.join(REPO_ROOT, 'server', 'tests')).filter((n) => n.endsWith('.test.ts'))) {
      const dest = path.join(sandbox, 'server', 'tests', name)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, '')
    }
    for (const name of fs.readdirSync(path.join(REPO_ROOT, 'server', 'scripts')).filter((n) => /^verify-.*\.mjs$/.test(n))) {
      const dest = path.join(sandbox, 'server', 'scripts', name)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, '')
    }

    // 文档相对链接的非 md 目标在沙盒补空占位，确保基线链接检查通过
    const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
    const blank = (s) => s.replace(/[^\n]/g, ' ')
    for (const abs of mdFiles) {
      const rel = path.relative(REPO_ROOT, abs)
      const raw = fs.readFileSync(abs, 'utf8')
      const text = raw.replace(/```[\s\S]*?```/g, blank).replace(/`[^`\n]*`/g, blank)
      for (const match of text.matchAll(LINK_RE)) {
        const target = match[1]
        if (!target || /^(?:https?:|mailto:|#|\/)/i.test(target)) continue
        const clean = target.split('#')[0]
        if (!clean) continue
        const resolved = path.resolve(path.dirname(path.join(sandbox, rel)), decodeURIComponent(clean))
        if (!fs.existsSync(resolved)) {
          fs.mkdirSync(path.dirname(resolved), { recursive: true })
          fs.writeFileSync(resolved, '')
        }
      }
    }

    // 让沙盒内 GAP-ANALYSIS 计数与沙盒实际占位文件数自洽：外部会话并发新增测试时不会干扰本沙盒基线。
    const sbxGap = path.join(sandbox, 'docs', 'GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md')
    if (fs.existsSync(sbxGap)) {
      const testCount = fs.readdirSync(path.join(sandbox, 'server', 'tests')).filter((n) => n.endsWith('.test.ts')).length
      const verifyCount = fs.readdirSync(path.join(sandbox, 'server', 'scripts')).filter((n) => /^verify-.*\.mjs$/.test(n)).length
      const g = fs
        .readFileSync(sbxGap, 'utf8')
        .replace(/vitest，\d+ 个测试文件/g, `vitest，${testCount} 个测试文件`)
        .replace(/测试是 \d+ 个手写 `verify-\*\.mjs` 脚本 \+ \d+ 个 E2E 用例/g, `测试是 ${verifyCount} 个手写 \`verify-*.mjs\` 脚本 + 12 个 E2E 用例`)
        .replace(/`server\/scripts\/verify-\*\.mjs`（\d+ 个）/g, `\`server/scripts/verify-*.mjs\`（${verifyCount} 个）`)
      fs.writeFileSync(sbxGap, g)
    }

    const runDocs = () =>
      runNode([path.join(REPO_ROOT, 'scripts', 'check-docs.mjs')], {
        env: { ...process.env, WEXORA_DOCS_CHECK_ROOT: sandbox },
      })

    const base = runDocs()
    check('E-12 沙盒基线 check-docs 通过', base.status === 0, base.status === 0 ? '' : (base.stderr || base.stdout).slice(0, 300))

    const withRestore = (rel, mutate) => {
      const target = path.join(sandbox, rel)
      const backup = fs.existsSync(target) ? fs.readFileSync(target) : null
      try {
        mutate(target)
        return runDocs()
      } finally {
        if (backup === null) {
          if (fs.existsSync(target)) fs.rmSync(target)
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, backup)
        }
      }
    }

    const case1 = withRestore('CHANGELOG.md', (t) => fs.rmSync(t))
    check('E-12 负向①：删 CHANGELOG.md 被拒', case1.status === 1 && (case1.stderr || '').includes('CHANGELOG.md'))

    const case2 = withRestore('server/src/methods.ts', (t) => fs.appendFileSync(t, "\nconst HOST_VERSION = '0.0.0-test'\nvoid HOST_VERSION\n"))
    check('E-12 负向②：methods.ts 硬编码 HOST_VERSION 被拒', case2.status === 1 && (case2.stderr || '').includes('HOST_VERSION'))

    const case3 = withRestore('package.json', (t) => {
      const pkg = JSON.parse(fs.readFileSync(t, 'utf8'))
      pkg.scripts['dev:server'] = 'tsc -p server/tsconfig.json'
      fs.writeFileSync(t, JSON.stringify(pkg, null, 2))
    })
    check('E-12 负向③：dev:server 与 CONTRIBUTING 的 tsc --watch 描述不一致被拒', case3.status === 1 && (case3.stderr || '').includes('watch'))

    const case4 = withRestore('e2e/run.mjs', (t) => {
      const src = fs.readFileSync(t, 'utf8').replace("test('E12'", "test('E14'")
      fs.writeFileSync(t, src)
    })
    check('E-12 负向④：E2E 用例编号跳号（E12→E14）被拒', case4.status === 1 && (case4.stderr || '').includes('不连续'))

    const case5 = withRestore('server/package.json', (t) => {
      const pkg = JSON.parse(fs.readFileSync(t, 'utf8'))
      pkg.dependencies = { 'left-pad': '1.3.0' }
      fs.writeFileSync(t, JSON.stringify(pkg, null, 2))
    })
    check('E-12 负向⑤：server/package.json 出现 dependencies 被拒', case5.status === 1 && (case5.stderr || '').includes('server/package.json'))
  } catch (error) {
    check('E-12 沙盒测试执行异常', false, String(error))
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exit(1)
