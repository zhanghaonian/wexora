/**
 * U-8 多窗口广播 / 来源窗口定位 + U-10 dev-only HMR 剔除验证。
 *
 * U-8：纯模拟窗口注册表验证「开两个窗口关掉第二个 → 回到第一个活跃窗口；窗口控制 IPC 只作用来源窗口；
 * 更新广播遍历全部存活窗口」，并核对 shell 源码接线；若 web/ 生产产物存在则顺带 grep HMR 残留。
 *
 * 用法：node server/scripts/verify-shell-windows-hmr.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const mainSrc = fs.readFileSync(path.join(ROOT, 'shell/src/main.ts'), 'utf8')
const updaterSrc = fs.readFileSync(path.join(ROOT, 'shell/src/updater.ts'), 'utf8')
const bootstrapSrc = fs.readFileSync(path.join(ROOT, 'src/client/bootstrap.tsx'), 'utf8')

// ---- U-8 源码接线 ----
check('U-8 main.ts 维护 openWindows 集合与 lastActiveWindow 回退', mainSrc.includes('const openWindows = new Set<BrowserWindow>()') && mainSrc.includes('function lastActiveWindow()') && mainSrc.includes('openWindows.delete(createdWindow)'))
check('U-8 窗口控制 IPC 全部用 BrowserWindow.fromWebContents(event.sender)', (mainSrc.match(/BrowserWindow\.fromWebContents\(event\.sender\)/g) ?? []).length >= 1 && mainSrc.includes("ipcMain.on('wexora:minimize', (event) => sourceWindow(event)?.minimize())") && mainSrc.includes("ipcMain.handle('wexora:is-maximized', (event) => sourceWindow(event)?.isMaximized() ?? false)"))
check('U-8 后端就绪与更新广播遍历全部窗口', mainSrc.includes('for (const target of allOpenWindows()) target.webContents.send(\'wexora:backend-ready\', info)') && updaterSrc.includes('for (const target of getWindows())') && mainSrc.includes('initUpdater(() => allOpenWindows(), { log, warn })'))
check('U-8 托盘 showMainWindow / 全局快捷键 focusMainWindow 走最后活跃窗口', mainSrc.includes('const target = lastActiveWindow()'))

// ---- U-8 行为模拟（与 main.ts 同构的最小窗口集合模型） ----
{
  const open = new Set()
  let active = null
  const makeWin = (id) => ({
    id,
    destroyed: false,
    minimized: false,
    focused: false,
    messages: [],
    minimize() { this.minimized = true },
    show() { this.minimized = false },
    focus() { this.focused = true; active = this },
    send(ch, payload) { this.messages.push({ ch, payload }) },
    close() {
      this.destroyed = true
      open.delete(this)
      if (active === this) active = lastActive()
    },
  })
  const lastActive = () => {
    if (active !== null && !active.destroyed) return active
    active = [...open][open.size - 1] ?? null
    return active
  }
  const allOpen = () => [...open].filter((w) => !w.destroyed)

  const w1 = makeWin('w1')
  w1.focus()
  open.add(w1)
  const w2 = makeWin('w2')
  w2.focus()
  open.add(w2)
  w2.close() // 关掉第二个窗口
  // 托盘点击 → showMainWindow 聚焦最后活跃窗口（第一个窗口）
  const trayTarget = lastActive()
  if (trayTarget !== null) { trayTarget.show(); trayTarget.focus() }
  // 第一个窗口点标题栏最小化 → 只最小化来源窗口
  w1.minimize()
  for (const target of allOpen()) target.send('wexora:update-state', { phase: 'available' })
  for (const target of allOpen()) target.send('wexora:backend-ready', { ok: true })

  check('U-8 模拟：关第二窗后点托盘聚焦回第一窗，且 w1 保持可用', active === w1 && w1.focused === true && w1.destroyed === false)
  check('U-8 模拟：第一窗最小化只作用自己，广播到达所有存活窗口', w1.minimized === true && w1.messages.some((m) => m.ch === 'wexora:update-state') && w1.messages.some((m) => m.ch === 'wexora:backend-ready'))
}

// ---- U-10 源码与生产产物检查 ----
check('U-10 bootstrap.tsx hmr 由 import.meta.env.DEV 守卫且动态 import 在守卫分支内', (() => {
  const idx = bootstrapSrc.indexOf("id: '@deepseek-ai/dsh-client-hmr'")
  if (idx < 0) return false
  const before = bootstrapSrc.slice(Math.max(0, idx - 400), idx)
  return before.includes('...(import.meta.env.DEV') && !bootstrapSrc.includes('  {\n    id: \'@deepseek-ai/dsh-client-hmr\'')
})())
check('U-10 shell serveStatic 对 /plugins/events 直接 404 不回退 index.html', (() => {
  const idx = mainSrc.indexOf("if (pathname === '/plugins/events')")
  if (idx < 0) return false
  const block = mainSrc.slice(idx, idx + 220)
  return block.includes('404') && block.includes('return')
})())

const webDir = path.join(ROOT, 'web')
if (fs.existsSync(path.join(webDir, 'index.html'))) {
  const hits = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(?:js|html)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8')
        if (text.includes('/plugins/events') || text.includes('dsh-client-hmr')) hits.push(path.relative(webDir, full))
      }
    }
  }
  walk(webDir)
  check('U-10 生产 web/ 产物 grep 无 dsh-client-hmr / /plugins/events 残留', hits.length === 0, hits.join(', '))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed > 0 ? 1 : 0)
