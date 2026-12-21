/**
 * 用真实客户端校验后端返回形状。
 *
 * 把 `@deepseek-ai/dsh-client-connection` 的浏览器 bundle 装进 Node
 * （提供 `window.__ModuleLoader__` 桩），取出 `AbstractApiClient`，再以
 * `callUnary` 调本后端 —— 这一层会用框架的 schemastery 表解析返回值，
 * 形状不对就抛错。等于把前端那半侧的严格校验搬到本地跑。
 *
 *   node server/scripts/verify-shapes.mjs [baseUrl]
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const base = process.argv[2] ?? 'http://127.0.0.1:8000'

// 1. 装载浏览器 bundle，捕获 factory。
let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(record) {
      captured = record
    },
  },
}
const bundlePath = path.join(
  ROOT,
  'node_modules',
  '@deepseek-ai',
  'dsh-client-connection',
  'lib',
  'client.js',
)
const source = fs.readFileSync(bundlePath, 'utf8')
new Function(source)()
if (captured === null) throw new Error('未能从 client bundle 捕获模块记录')
const require = createRequire(import.meta.url)
const mod = captured.factory(require)
const AbstractApiClient = mod.AbstractApiClient
if (typeof AbstractApiClient !== 'function') throw new Error('bundle 未导出 AbstractApiClient')

// 2. 指向本机后端。
globalThis.location = { origin: base }

class LocalApiClient extends AbstractApiClient {
  doFetch(url, init) {
    return fetch(String(url), init)
  }
}

const client = new LocalApiClient()

const cases = [
  ['host.describe', {}],
  ['host.pickDirectory', {}],
  ['host.listDirectory', {}],
  ['host.createDirectory', { path: 'C:\\Users', name: 'wexora-shape-check' }],
  ['host.openPath', { path: 'C:\\Users' }],
  ['settings.describe', {}],
  ['settings.openDocument', {}],
  ['settings.mutate', { ns: 'llm-pi-ai', ops: [] }],
  ['credentials.describe', { refs: ['DEEPSEEK_API_KEY'] }],
  ['credentials.set', { ref: 'SHAPE_CHECK_KEY', value: 'x' }],
  ['credentials.unset', { ref: 'SHAPE_CHECK_KEY' }],
  ['llm.providers', {}],
  ['llm.models', {}],
  ['llm.discoverModels', { settingsNs: 'llm-pi-ai', provider: 'deepseek' }],
  ['workspace.list', {}],
  ['workspace.rename', { workspaceId: 'default', title: '默认工作区' }],
  ['session.list', {}],
  ['session.search', { query: 'x' }],
  ['session.create', {}],
  ['session.models', { sessionId: '__missing__' }],
  ['session.selectModel', { sessionId: '__missing__', provider: 'deepseek', model: 'deepseek-chat' }],
  ['session.rename', { sessionId: '__missing__', title: 'x' }],
  ['session.fork', { sessionId: '__missing__' }],
  ['session.history', { sessionId: '__missing__' }],
  ['session.cancel', { sessionId: '__missing__' }],
  ['session.updateQueue', { sessionId: '__missing__', itemId: 'm-1', action: { kind: 'remove' } }],
  ['session.attachment', { sessionId: '__missing__', attachmentId: 'a-1' }],
  ['subagent.list', {}],
  ['subagent.history', {}],
  ['subagent.interrupt', {}],
  ['skill.list', {}],
  ['agentPreset.list', {}],
  ['agentPreset.read', { agentPreset: 'default' }],
  ['agentPreset.select', { sessionId: '__missing__', agentPreset: 'default' }],
  ['agentPreset.copy', { from: 'default', agentPreset: 'shape-copy' }],
  ['agentPreset.remove', { agentPreset: 'shape-copy' }],
  ['agentPreset.openDocument', { agentPreset: 'default' }],
  ['goal.create', { sessionId: '__missing__', objective: 'x' }],
  ['goal.edit', { sessionId: '__missing__', ref: { id: 'g-1', revision: 1 } }],
  ['goal.pause', { sessionId: '__missing__', ref: { id: 'g-1', revision: 1 } }],
  ['goal.resume', { sessionId: '__missing__', ref: { id: 'g-1', revision: 1 } }],
  ['goal.complete', { sessionId: '__missing__', ref: { id: 'g-1', revision: 1 } }],
  ['goal.clear', { sessionId: '__missing__', ref: { id: 'g-1', revision: 1 } }],
]

let pass = 0
const failures = []
for (const [method, payload] of cases) {
  try {
    const { result } = await client.callUnary(method, payload)
    if (result.ok) {
      pass += 1
      console.log(`PASS  ${method}`)
    } else {
      // 业务失败（如 session 不存在）也算「形状没问题」：错误走 RpcError。
      pass += 1
      console.log(`PASS  ${method}  (业务失败 ${result.error.code}: ${result.error.message})`)
    }
  } catch (error) {
    failures.push(`${method}: ${error instanceof Error ? error.message : String(error)}`)
    console.log(`FAIL  ${method}  — ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`\n${pass}/${cases.length} 通过`)
if (failures.length > 0) {
  console.log('\n失败明细：')
  for (const item of failures) console.log(`  - ${item}`)
  process.exitCode = 1
}
