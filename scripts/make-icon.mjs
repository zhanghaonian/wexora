/**
 * 从品牌 logo 生成 Windows 多尺寸图标：shell/assets/app.ico。
 *
 * 源图 src/assets/logo.png（去背 PNG，2048×2048）。electron-builder 的 exe 图标、
 * 窗口/托盘图标共用这一份，不和 web/ 里的 logo 漂移。
 *
 * 依赖（构建期，不进运行时）：
 *   1. Pillow —— 优先。候选解释器：
 *        <repo>/.venv/Scripts/python.exe
 *        <repo>/../alpha/.venv/Scripts/python.exe
 *   2. png2icons —— Pillow 不可用时回退（需要 node_modules 里已安装）。
 *
 * 用法：
 *   node scripts/make-icon.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = path.join(ROOT, 'src', 'assets', 'logo.png')
const OUT_DIR = path.join(ROOT, 'shell', 'assets')
const TARGET = path.join(OUT_DIR, 'app.ico')
/** Windows 会按 DPI 从这些尺寸里挑最合适的一张。 */
const SIZES = [16, 24, 32, 48, 64, 128, 256]

const PYTHON_CANDIDATES = [
  path.join(ROOT, '.venv', 'Scripts', 'python.exe'),
  path.join(ROOT, '..', 'alpha', '.venv', 'Scripts', 'python.exe'),
  ...(() => {
    const base = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : ''
    if (base === '' || !fs.existsSync(base)) return []
    return fs.readdirSync(base)
      .filter((name) => /^Python\d+$/i.test(name))
      .map((name) => path.join(base, name, 'python.exe'))
      .filter((candidate) => fs.existsSync(candidate))
      .reverse()
  })(),
  'python',
  'python3',
]

const PY_SNIPPET = `
import os
import sys
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
sizes = [int(s) for s in sys.argv[3].split(",") if s]
out_dir = os.path.dirname(dst)

with Image.open(src) as image:
    rgba = image.convert("RGBA")
    rgba.save(dst, format="ICO", sizes=[(s, s) for s in sizes])
    # 预生成小尺寸 PNG：主进程 data URL 与托盘图标不再每次解码 2048x2048 原图。
    for size in (16, 96):
        rgba.resize((size, size), Image.Resampling.LANCZOS).save(
            os.path.join(out_dir, "logo-%d.png" % size), format="PNG", optimize=True
        )

# 顺带报一下品牌主色（取不透明像素的平均色），供设计 token 对齐检查。
with Image.open(src) as image:
    thumb = image.convert("RGBA").resize((32, 32))
    colors = thumb.getcolors(maxcolors=65536) or []
total = r = g = b = 0
for count, color in colors:
    if color[3] > 200:
        total += count
        r += color[0] * count
        g += color[1] * count
        b += color[2] * count
if total:
    print("logo average color = #%02x%02x%02x" % (r // total, g // total, b // total))
`

function fail(message) {
  console.error(`[icon] ${message}`)
  process.exit(1)
}

function viaPillow() {
  for (const python of PYTHON_CANDIDATES) {
    if (!fs.existsSync(python)) continue
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true })
      execFileSync(
        python,
        ['-c', PY_SNIPPET, SOURCE, TARGET, SIZES.join(',')],
        { stdio: 'inherit' },
      )
      if (fs.existsSync(TARGET) && fs.statSync(TARGET).size > 0) {
        console.log(`[icon] 使用 Pillow：${python}`)
        return true
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      console.warn(`[icon] Pillow 不可用（${python}）：${reason}`)
    }
  }
  return false
}

async function viaPng2icons() {
  let mod
  try {
    mod = await import('png2icons')
  } catch {
    // CI 干净环境既无 Pillow 也无 png2icons：只要仓库里已有现成 app.ico
    // （特意纳入 git），就沿用，不阻断打包；否则才给出明确的安装指引。
    if (fs.existsSync(TARGET) && fs.statSync(TARGET).size > 0) {
      console.warn('[icon] 未找到 Pillow / png2icons，沿用仓库现有 app.ico')
      return 'reused'
    }
    fail(
      '未找到 png2icons，且没有可用的 Pillow，也没有现成的 app.ico。请二选一：\n' +
        '  1) 准备 .venv 并安装 Pillow：python -m venv .venv；.venv\\Scripts\\python.exe -m pip install Pillow\n' +
        '  2) 安装 png2icons：npm install -D png2icons',
    )
  }
  const { createICO } = mod
  const buf = fs.readFileSync(SOURCE)
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const ico = createICO(buf, { resize: true, sizes: SIZES })
  if (!ico) fail('png2icons 未能生成 ICO')
  fs.writeFileSync(TARGET, ico)
  console.log('[icon] 使用 png2icons 回退')
  return 'generated'
}

function report() {
  const size = fs.statSync(TARGET).size
  console.log(`[icon] 已生成：${TARGET} (${size} bytes, sizes ${SIZES.join('/')})`)
}

async function main() {
  if (!fs.existsSync(SOURCE)) fail(`源图不存在：${SOURCE}`)
  if (viaPillow()) {
    report()
    return
  }
  console.warn('[icon] 未找到可用的 Pillow，回退 png2icons')
  const result = await viaPng2icons()
  if (result !== 'reused') report()
}

main()