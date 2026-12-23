/**
 * 插件能力护栏验证（P0-01）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-plugin-capabilities.mjs
 *
 * 在临时目录里放一个声明了细粒度 capabilities 的插件，断言：
 *   - 能读自己的插件目录、能写数据目录；
 *   - 读不到数据目录里的 credentials.json；
 *   - 起不了子进程 / worker / 原生插件；
 *   - 不能联网（net: none）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-plugin-caps-'))
const pluginDir = path.join(tmp, 'plugin')
const dataDir = path.join(tmp, 'data')
fs.mkdirSync(pluginDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

// 插件自己的文件（父进程先放好，插件只读）。
fs.writeFileSync(path.join(pluginDir, 'own.txt'), 'own', 'utf8')
// 数据目录里的「凭据」：插件不该读到。
fs.writeFileSync(path.join(dataDir, 'credentials.json'), '{"SECRET":"should-not-be-readable"}', 'utf8')

const pluginPath = path.join(pluginDir, 'plugin.mjs')
fs.writeFileSync(
  pluginPath,
  [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "import { spawn } from 'node:child_process'",
    "import { Worker } from 'node:worker_threads'",
    '',
    'function attempt(fn) {',
    '  try { fn(); return "allowed" } catch (error) { return "denied: " + (error && error.message ? error.message : String(error)) }',
    '}',
    '',
    'export function apply(ctx) {',
    '  ctx.tools.register({',
    "    name: 'sandbox_probe',",
    "    description: 'probe capabilities',",
    "    inputSchema: { type: 'object', properties: {} },",
    '    run: async () => {',
    '      const pluginDir = process.env.WEXORA_PLUGIN_DIR',
    '      const dataDir = process.env.WEXORA_DATA_DIR',
    '      const results = {',
    '        readOwn: attempt(() => fs.readFileSync(path.join(pluginDir, "own.txt"), "utf8")),',
    '        writeData: attempt(() => fs.writeFileSync(path.join(dataDir, "probe.txt"), "x")),',
    '        readCredentials: attempt(() => fs.readFileSync(path.join(dataDir, "credentials.json"), "utf8")),',
    '        spawn: attempt(() => spawn("cmd", ["/c", "echo", "x"])),',
    '        worker: attempt(() => new Worker("x")),',
    '        fetch: await (async () => {',
    '          try { await fetch("http://127.0.0.1:1/"); return "allowed" }',
    '          catch (error) { return "denied: " + (error && error.message ? error.message : String(error)) }',
    '        })(),',
    '        envKeys: Object.keys(process.env).sort(),',
    '      }',
    '      return { content: JSON.stringify(results) }',
    '    },',
    '  })',
    '}',
  ].join('\n'),
  'utf8',
)

const { PluginSandboxHost } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'sandbox', 'PluginSandboxHost.js')).href
)

let registered
const host = new PluginSandboxHost({
  entry: pluginPath,
  config: {},
  permissions: ['tools'],
  services: ['tools'],
  callService: async () => {
    throw new Error('no host services in this test')
  },
  tools: { register: (tool) => { registered = tool } },
  webServer: undefined,
  events: undefined,
  dataDir,
  pluginDir,
  workspaceDir: path.join(tmp, 'workspace'),
  capabilities: {
    fs: { read: ['plugin'], write: ['data'] },
    net: 'none',
    childProcess: false,
    worker: false,
    addons: false,
  },
  osSandbox: process.env.WEXORA_OS_SANDBOX === '1',
})

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  await host.ready
  check('沙箱插件 ready', true)
  check('工具已注册', registered !== undefined && registered.name === 'sandbox_probe')
  const result = registered === undefined ? undefined : await registered.run({})
  const probe = result?.output === undefined ? {} : JSON.parse(String(result.output.content ?? '{}'))
  check('能读自己的插件目录', probe.readOwn === 'allowed', String(probe.readOwn))
  check('能写数据目录', probe.writeData === 'allowed', String(probe.writeData))
  check('读不到 credentials.json', String(probe.readCredentials ?? '').startsWith('denied'), String(probe.readCredentials))
  check('起不了子进程', String(probe.spawn ?? '').startsWith('denied'), String(probe.spawn))
  check('起不了 worker', String(probe.worker ?? '').startsWith('denied'), String(probe.worker))
  check('不能联网', String(probe.fetch ?? '').startsWith('denied'), String(probe.fetch))
  check('环境变量是最小集', Array.isArray(probe.envKeys) && !probe.envKeys.includes('NODE_OPTIONS'), JSON.stringify(probe.envKeys))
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
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)
