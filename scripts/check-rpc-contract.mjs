/**
 * E-3：前后端 RPC 契约单一来源门禁。
 *
 * 1. 后端真值：import server/dist/rpc/router.js 的 listRoutes()（先驱动 registerAllMethods
 *    与各域 register* 注册器用空实现 Proxy 注册进运行期 Map，并并上源码字面量注册键兜底）；
 * 2. 前端契约真值：用 TypeScript AST 解析 api-namespaces.ts 的 AGENT_API_NAMESPACES wire 名；
 * 3. 双向断言：契约表每个 wire 名都在后端；契约表覆盖的每个前缀下后端方法也都在契约表；
 * 4. 字面量兜底：扫 src/** 的 guard()('x.y') / call('x.y') / '/api/x.y'，必须命中后端 RPC
 *    或 server.ts 实际提供的 HTTP 端点（如 SSE /api/events.mux）。
 *
 * 用法：node scripts/check-rpc-contract.mjs
 * 退出码：0 = 通过；1 = 契约不一致；2 = 缺少后端 dist（先跑 npm run build:server）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 纯函数：给定集合算三个方向的差异，方便单测注入构造「后端有、契约表无」等负例。 */
export function evaluateRpcContract({ contractNames, backendRoutes, httpEndpoints = [], literalNames = [] }) {
  const contract = new Set(contractNames)
  const backend = new Set(backendRoutes)
  const http = new Set(httpEndpoints)
  const contractPrefixes = new Set([...contract].map((name) => name.split('.')[0]))

  const missingInBackend = [...contract].filter((name) => !backend.has(name)).sort()
  const missingInContract = [...backend]
    .filter((name) => contractPrefixes.has(name.split('.')[0]) && !contract.has(name))
    .sort()
  const unknownLiterals = [...new Set(literalNames)].filter((name) => !backend.has(name) && !http.has(name)).sort()
  return { missingInBackend, missingInContract, unknownLiterals }
}

/** 递归空实现：属性访问与调用都返回自身，让注册器在不实例化真实服务的情况下完成注册。 */
const deepProxy = (() => {
  const target = function noop() {}
  const p = new Proxy(target, {
    get(_t, key) {
      if (key === Symbol.toPrimitive) return () => 0
      if (key === 'toString') return () => ''
      if (key === 'then') return undefined
      return p
    },
    apply() {
      return p
    },
  })
  return p
})()

async function collectBackendRoutes() {
  const routerDist = path.join(ROOT, 'server/dist/rpc/router.js')
  if (!fs.existsSync(routerDist)) return null
  const prevDataDir = process.env.WEXORA_SERVER_DATA
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-rpc-contract-'))
  process.env.WEXORA_SERVER_DATA = tmpData
  const origWarn = console.warn
  const origLog = console.log
  try {
    // 收集阶段会重复调用注册器触发重复覆盖告警，这里静音保持门禁输出干净（router.ts 本身仍按规格告警）。
    console.warn = () => {}
    console.log = (...args) => {
      if (!String(args[0] ?? '').includes('已装载新域方法模块')) origLog(...args)
    }
    const router = await import(pathToFileURL(routerDist).href)
    const methodsMod = await import(pathToFileURL(path.join(ROOT, 'server/dist/methods.js')).href)
    if (typeof methodsMod.registerAllMethods === 'function') {
      try {
        await methodsMod.registerAllMethods(deepProxy)
      } catch {
        /* 部分依赖真实服务的方法在 Proxy 下可能提前抛错，下面逐域补齐 */
      }
    }
    const domainDir = path.join(ROOT, 'server/dist/methods')
    if (fs.existsSync(domainDir)) {
      for (const entry of fs.readdirSync(domainDir).filter((name) => name.endsWith('.js')).sort()) {
        const mod = await import(pathToFileURL(path.join(domainDir, entry)).href)
        for (const [exportName, fn] of Object.entries(mod)) {
          if (exportName.startsWith('register') && typeof fn === 'function') {
            try {
              await fn(deepProxy)
            } catch {
              /* 容忍注册器非路由副作用抛错 */
            }
          }
        }
      }
    }
    const runtimeRoutes = router.listRoutes()
    // 并上源码字面量键兜底：防止 Proxy 探测漏掉个别条件分支注册的方法。
    const sourceFiles = [path.join(ROOT, 'server/src/methods.ts')]
    const methodsSrcDir = path.join(ROOT, 'server/src/methods')
    if (fs.existsSync(methodsSrcDir)) {
      for (const name of fs.readdirSync(methodsSrcDir)) {
        if (name.endsWith('.ts')) sourceFiles.push(path.join(methodsSrcDir, name))
      }
    }
    for (const file of sourceFiles) {
      const text = fs.readFileSync(file, 'utf8')
      for (const match of text.matchAll(/'([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)'\s*:/g)) {
        runtimeRoutes.push(match[1])
      }
    }
    return [...new Set(runtimeRoutes)].sort()
  } finally {
    console.warn = origWarn
    console.log = origLog
    process.env.WEXORA_SERVER_DATA = prevDataDir
    try {
      fs.rmSync(tmpData, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

function collectContractNames(contractFile) {
  const text = fs.readFileSync(contractFile, 'utf8')
  const sf = ts.createSourceFile(contractFile, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let nsNode
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === 'AGENT_API_NAMESPACES') nsNode = node
    ts.forEachChild(node, visit)
  }
  visit(sf)
  const names = []
  if (nsNode !== undefined) {
    const collect = (node) => {
      if (ts.isStringLiteral(node) && /^[a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+$/.test(node.text)) names.push(node.text)
      ts.forEachChild(node, collect)
    }
    collect(nsNode)
  }
  return [...new Set(names)]
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') walkTsFiles(full, out)
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function collectFrontendLiterals() {
  const literals = new Set()
  const re =
    /\bguard\(\)\(\s*['"]([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)['"]|\bcall\(\s*['"]([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)['"]|\bcallRpc\(\s*['"]([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)['"]|['"]\/api\/([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)['"]/g
  for (const file of walkTsFiles(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(file, 'utf8')
    for (const match of text.matchAll(re)) {
      const value = match[1] ?? match[2] ?? match[3] ?? match[4]
      if (value !== undefined) literals.add(value)
    }
  }
  return [...literals].sort()
}

function collectHttpEndpoints() {
  const serverFile = path.join(ROOT, 'server/src/server.ts')
  if (!fs.existsSync(serverFile)) return []
  const text = fs.readFileSync(serverFile, 'utf8')
  const out = new Set()
  for (const match of text.matchAll(/['"]\/api\/([a-z][a-zA-Z0-9_.]+)['"]/g)) out.add(match[1])
  return [...out]
}

async function main() {
  const contractFile = process.env.WEXORA_RPC_CONTRACT_FILE ?? path.join(ROOT, 'src/features/agent/api-namespaces.ts')
  const backendRoutes = await collectBackendRoutes()
  if (backendRoutes === null || backendRoutes.length === 0) {
    console.error('✗ 后端 dist 路由表为空或不存在，请先执行 `npm run build:server` 再运行 check-rpc-contract.mjs')
    process.exit(2)
  }
  const contractNames = collectContractNames(contractFile)
  const literalNames = collectFrontendLiterals()
  const httpEndpoints = collectHttpEndpoints()
  const diff = evaluateRpcContract({ contractNames, backendRoutes, httpEndpoints, literalNames })

  const totalProblems = diff.missingInBackend.length + diff.missingInContract.length + diff.unknownLiterals.length
  if (totalProblems > 0) {
    console.error('✗ RPC 契约不一致：')
    if (diff.missingInBackend.length > 0) {
      console.error(`契约表有、后端无（${diff.missingInBackend.length}）：`)
      for (const item of diff.missingInBackend) console.error(`  - ${item}`)
    }
    if (diff.missingInContract.length > 0) {
      console.error(`后端有、契约表无（${diff.missingInContract.length}）：`)
      for (const item of diff.missingInContract) console.error(`  - ${item}`)
    }
    if (diff.unknownLiterals.length > 0) {
      console.error(`前端字面量有、后端无（${diff.unknownLiterals.length}）：`)
      for (const item of diff.unknownLiterals) console.error(`  - ${item}`)
    }
    process.exit(1)
  }
  console.log(
    `✓ RPC 契约检查通过（契约表 ${contractNames.length} 项，后端注册 ${backendRoutes.length} 项，前端字面量 ${literalNames.length} 项）`,
  )
}

const invokedAsScript = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedAsScript) {
  main().catch((error) => {
    console.error('✗ check-rpc-contract 执行异常：', error)
    process.exit(1)
  })
}
