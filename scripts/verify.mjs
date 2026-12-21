/**
 * 校验打包输入是否齐全（不做构建，只检查文件）。
 *
 * 用法：
 *   node scripts/verify.mjs
 *
 * 退出码 0 = 全部通过；1 = 有缺失（逐条打印）。
 * 供 build-exe.ps1 之外的手工检查 / CI 使用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** [相对路径, 说明, 期望类型]；类型为 'file' | 'dir'。 */
const CHECKS = [
  ['web/index.html', '前端入口', 'file'],
  ['web/assets', '前端资源目录', 'dir'],
  ['shell/dist/main.js', '壳主进程', 'file'],
  ['shell/dist/preload.js', '壳预加载脚本', 'file'],
  ['shell/assets/app.ico', 'Windows 图标', 'file'],
  ['shell/assets/logo.png', '托盘 / 窗口图标', 'file'],
  ['src/assets/logo.png', '品牌源图', 'file'],
  ['package.json', '包配置', 'file'],
]

function isOk(abs, type) {
  try {
    const stat = fs.statSync(abs)
    if (type === 'dir') return stat.isDirectory()
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

let failed = 0
for (const [rel, label, type] of CHECKS) {
  const abs = path.join(ROOT, rel)
  if (isOk(abs, type)) {
    console.log(`  OK   ${label.padEnd(18)} ${rel}`)
  } else {
    failed += 1
    console.error(`  MISS ${label.padEnd(18)} ${rel}`)
  }
}

// web/assets 里至少要有一个 JS 产物，否则 vite 构建没出东西。
const assetsDir = path.join(ROOT, 'web', 'assets')
if (isOk(assetsDir, 'dir')) {
  const js = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'))
  if (js.length === 0) {
    failed += 1
    console.error('  MISS 前端 JS 产物       web/assets/*.js（先跑 npm run build:web）')
  } else {
    console.log(`  OK   前端 JS 产物       ${js.length} 个文件`)
  }
}

// ico 尺寸自检：读 ICO 头，确认包含 16/24/32/48/64/128/256。
const ico = path.join(ROOT, 'shell', 'assets', 'app.ico')
if (isOk(ico, 'file')) {
  const buf = fs.readFileSync(ico)
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
    failed += 1
    console.error('  BAD  app.ico 不是合法的 ICO 文件')
  } else {
    const count = buf.readUInt16LE(4)
    const sizes = []
    for (let i = 0; i < count; i += 1) {
      const w = buf.readUInt8(6 + i * 16)
      sizes.push(w === 0 ? 256 : w)
    }
    const want = [16, 24, 32, 48, 64, 128, 256]
    const missing = want.filter((s) => !sizes.includes(s))
    if (missing.length) {
      failed += 1
      console.error(`  BAD  app.ico 缺尺寸：${missing.join('/')}（实际 ${sizes.join('/')}）`)
    } else {
      console.log(`  OK   app.ico 尺寸       ${sizes.join('/')}`)
    }
  }
}

if (failed > 0) {
  console.error(`\nverify: ${failed} 项未通过。`)
  process.exit(1)
}
console.log('\nverify: 全部通过。')