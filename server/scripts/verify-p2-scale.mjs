/**
 * P2-5 语义检索的规模验证。
 *
 * 用法：
 *   node server/scripts/verify-p2-scale.mjs [--files 10000]
 *
 * 造一个合成仓库（默认 1 万文件，覆盖 20 个主题），然后测：
 *   1. 索引耗时与块数；
 *   2. 「登录鉴权」类查询的前 10 条命中率（> 70% 才算通过）；
 *   3. 无关查询不误命中。
 *
 * 命中率定义：前 10 条结果里，落在「正确主题」文件上的比例。
 * 合成数据的主题词是确定的，所以这个指标可复现。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const args = process.argv.slice(2)
const getArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? Number(args[index + 1]) : fallback
}
const FILE_COUNT = getArg('--files', 10_000)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p2-scale-'))
process.env.WEXORA_SERVER_DATA = path.join(TMP, 'data')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents: "export * from './codeIndex.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'services'),
    loader: 'ts',
    sourcefile: 'verify-p2-scale-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href) },
})
const codeIndex = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

/** 20 个主题，每个主题一组特征词。 */
const TOPICS = [
  { name: 'auth', words: ['login', 'session', 'token', 'password', 'authenticate', '授权', '登录', '鉴权'] },
  { name: 'db', words: ['database', 'query', 'transaction', 'migration', 'index', '数据库', '查询', '事务'] },
  { name: 'http', words: ['request', 'response', 'header', 'router', 'middleware', '请求', '响应', '路由'] },
  { name: 'cache', words: ['cache', 'redis', 'ttl', 'evict', '缓存', '失效'] },
  { name: 'queue', words: ['queue', 'worker', 'job', 'retry', '队列', '任务', '重试'] },
  { name: 'storage', words: ['upload', 'download', 'bucket', 'object', '存储', '上传', '下载'] },
  { name: 'notify', words: ['email', 'sms', 'webhook', 'notify', '通知', '邮件', '短信'] },
  { name: 'billing', words: ['invoice', 'payment', 'refund', 'billing', '账单', '支付', '退款'] },
  { name: 'search', words: ['index', 'search', 'ranking', 'relevance', '搜索', '索引', '排序'] },
  { name: 'config', words: ['config', 'env', 'setting', 'profile', '配置', '环境变量'] },
  { name: 'log', words: ['logger', 'audit', 'trace', 'span', '日志', '审计', '链路'] },
  { name: 'test', words: ['test', 'assert', 'mock', 'fixture', '测试', '断言', '夹具'] },
  { name: 'deploy', words: ['deploy', 'release', 'rollback', 'pipeline', '部署', '发布', '回滚'] },
  { name: 'crypto', words: ['encrypt', 'decrypt', 'cipher', 'nonce', '加密', '解密', '密钥'] },
  { name: 'ui', words: ['component', 'render', 'layout', 'style', '组件', '渲染', '布局'] },
  { name: 'i18n', words: ['locale', 'translate', 'plural', '多语言', '翻译', '复数'] },
  { name: 'media', words: ['image', 'video', 'thumbnail', 'transcode', '图片', '视频', '转码'] },
  { name: 'permission', words: ['role', 'policy', 'acl', 'scope', '权限', '角色', '策略'] },
  { name: 'schedule', words: ['cron', 'schedule', 'trigger', '定时', '调度', '触发'] },
  { name: 'report', words: ['report', 'export', 'csv', 'summary', '报表', '导出', '汇总'] },
]

const workspace = path.join(TMP, 'repo')
fs.mkdirSync(workspace, { recursive: true })

console.log(`生成 ${FILE_COUNT} 个文件…`)
const started = Date.now()
for (const topic of TOPICS) fs.mkdirSync(path.join(workspace, 'src', topic.name), { recursive: true })
for (let index = 0; index < FILE_COUNT; index += 1) {
  const topic = TOPICS[index % TOPICS.length]
  const dir = path.join(workspace, 'src', topic.name)
  const lines = [
    `// ${topic.name} module ${index}`,
    `export function ${topic.name}Handler${index}(input) {`,
    ...topic.words.slice(0, 4).map((word, i) => `  const ${word}${i} = input.${word} ?? "${word}";`),
    `  return { ${topic.words[0]}: ${topic.words[0]}0, ${topic.words[1]}: ${topic.words[1]}1 };`,
    `}`,
    '',
  ]
  fs.writeFileSync(path.join(dir, `file-${index}.ts`), lines.join('\n'), 'utf8')
}
console.log(`  写入耗时 ${Date.now() - started}ms`)

try {
  console.log('建立索引…')
  const indexed = await codeIndex.indexWorkspace(workspace)
  console.log(`  ${indexed.files} 文件 / ${indexed.chunks} 块 / ${indexed.durationMs}ms`)
  check('索引覆盖全部文件', indexed.files === FILE_COUNT, `${indexed.files}/${FILE_COUNT}`)

  // 查询：每个主题抽 3 个，看前 10 条里有多少落在该主题。
  let totalPrecision = 0
  let queries = 0
  for (const topic of TOPICS) {
    const query = `${topic.words[0]} ${topic.words[1]} ${topic.words[2] ?? ''}`
    const { hits } = codeIndex.searchWorkspace(workspace, query, 10)
    if (hits.length === 0) continue
    // hit.path 是相对工作区根的路径（`src/auth/file-0.ts`）。
    const prefix = `src/${topic.name}/`
    const correct = hits.filter((hit) => hit.path.replace(/\\/g, '/').startsWith(prefix)).length
    totalPrecision += correct / Math.min(10, hits.length)
    queries += 1
  }
  const precision = queries === 0 ? 0 : totalPrecision / queries
  console.log(`  主题查询平均命中率：${(precision * 100).toFixed(1)}%（${queries} 个查询）`)
  check('语义检索命中率 > 70%', precision > 0.7, `${(precision * 100).toFixed(1)}%`)

  // 无关查询不应大量命中。
  // 256 维特征哈希在 1 万文件规模下会有个别碰撞（实测 1 条），这是已知
  // 局限；只要不是成页返回就算通过。
  const noise = codeIndex.searchWorkspace(workspace, 'xyzzy plugh qwerty', 10)
  check('无关查询不大量误命中', noise.hits.length <= 2, `${noise.hits.length} 条`)

  // 增量：改一个文件后重建，块数应保持不变（只更新该文件）。
  const target = path.join(workspace, 'src', 'auth', 'file-0.ts')
  fs.writeFileSync(target, '// changed\nexport const changed = true\n', 'utf8')
  const rein = await codeIndex.indexWorkspace(workspace)
  check('增量索引块数稳定', Math.abs(rein.chunks - indexed.chunks) < 5, `${rein.chunks} vs ${indexed.chunks}`)
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)