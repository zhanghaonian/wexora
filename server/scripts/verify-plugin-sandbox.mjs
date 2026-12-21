/**
 * 插件沙箱验证（P0-07）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-plugin-sandbox.mjs
 *
 * 在临时目录里放一个最小 cordis 插件，注册一个 `sandbox_echo` 工具；
 * 用 `PluginSandboxHost` 拉起 worker，断言工具注册与调用链都能跑通。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-plugin-sandbox-'))

const pluginPath = path.join(tmp, 'plugin.mjs')
fs.writeFileSync(
  pluginPath,
  [
    'export function apply(ctx) {',
    '  ctx.tools.register({',
    "    name: 'sandbox_echo',",
    "    description: 'echo tool',",
    "    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },",
    '    run: async (args) => ({ content: `echo:${String(args.text ?? "")}` }),',
    '  })',
    '}',
  ].join('\n'),
  'utf8',
)

const { PluginSandboxHost } = await import(path.join(SERVER_ROOT, 'dist', 'sandbox', 'PluginSandboxHost.js'))

let registered
const tools = {
  register(tool) {
    registered = tool
  },
}

const host = new PluginSandboxHost({
  entry: pluginPath,
  config: {},
  permissions: ['tools'],
  services: ['tools'],
  callService: async () => {
    throw new Error('no host services in this test')
  },
  tools,
  webServer: undefined,
  events: undefined,
  dataDir: tmp,
  pluginDir: tmp,
})

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  await host.ready
  check('沙箱插件 ready', true)
  check('工具已注册', registered !== undefined && registered.name === 'sandbox_echo')
  const result = registered === undefined ? undefined : await registered.run({ text: 'hi' })
  check('工具调用返回正确', result?.output?.content === 'echo:hi', JSON.stringify(result))
} catch (error) {
  check('沙箱插件 ready', false, String(error))
} finally {
  await host.dispose().catch(() => undefined)
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
