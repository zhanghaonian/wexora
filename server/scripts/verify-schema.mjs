/**
 * 校验 settings.describe 的 schema 能被客户端还原，并且模型页要的路径能解析。
 * 用真正的 @deepseek-ai/schemastery 还原（与 settingsSchema.rehydrate 同一实现）。
 */
import * as schemastery from '@deepseek-ai/schemastery'

const Schema = schemastery.default

const base = process.argv[2] ?? 'http://127.0.0.1:8000'
let seq = 0

async function call(method, payload) {
  seq += 1
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
  })
  return (await response.json()).result
}

/** 与客户端 SettingsSchemaService.nodeAtPath 同语义。 */
function nodeAtPath(root, path) {
  let node = root
  for (const key of path) {
    if (node === undefined) return undefined
    if (node.type === 'object') node = node.dict?.[key]
    else if (node.type === 'dict' || node.type === 'array') node = node.inner
    else return undefined
  }
  return node
}

const described = await call('settings.describe', {})
if (!described.ok) throw new Error('settings.describe 失败')
const views = described.value.namespaces

let failures = 0
for (const view of views) {
  let root
  try {
    root = new Schema(view.schema)
  } catch (error) {
    console.log(`FAIL  ${view.ns}  rehydrate 抛错：${error instanceof Error ? error.message : String(error)}`)
    failures += 1
    continue
  }
  if (root?.type !== 'object') {
    console.log(`FAIL  ${view.ns}  根节点不是 object（${root?.type}）`)
    failures += 1
    continue
  }
  console.log(`PASS  ${view.ns}  rehydrate ok，root.object`)
}

// 模型页真正要走的两条路径。
const llm = views.find((view) => view.ns === 'llm-pi-ai')
const root = new Schema(llm.schema)
const providerNode = nodeAtPath(root, ['providers', 'longcat'])
const apiNode = nodeAtPath(root, ['providers', 'longcat', 'api'])
const modelsNode = nodeAtPath(root, ['providers', 'longcat', 'models'])
console.log('\nllm-pi-ai 路径解析：')
console.log('  providers.<id>      =', providerNode?.type ?? 'undefined')
console.log('  providers.<id>.api  =', apiNode?.type, apiNode?.type === 'union' ? JSON.stringify(apiNode.list.map((n) => n.value)) : '')
console.log('  providers.<id>.models =', modelsNode?.type)
if (providerNode === undefined || apiNode === undefined || modelsNode === undefined) failures += 1

console.log(`\n命名空间 ${views.length} 个，失败 ${failures}`)
process.exitCode = failures === 0 ? 0 : 1
