/**
 * 参考桌面版的做法裁剪而来：
 *   - 窗口按钮：桌面版在 Windows 用 `titleBarStyle: "hidden"` + `titleBarOverlay`
 *     保留系统最小化/最大化/关闭按钮；本壳同款（`frame: true` + 上述两项）。
 *   - 品牌：客户端页面跨源，品牌 slot 的官方 occupant 无法在 shell/ 内替换，改为
 *     页面注入（见 `brand.ts`）：logo/文案 + 顶部标题带拖拽区。
 *   - 单实例锁：与桌面版一致，第二次启动聚焦已有窗口。
 *   - 托盘：桌面版有 `NativeDesktop.createTray()`，图标取自安装资源。
 *   - 外部链接：`setWindowOpenHandler` 交系统浏览器并 deny，与桌面版相同。
 *   - 加载前端：桌面版用私有协议 `dsh-app://app/` 由主进程 `protocol.handle` 提供
 *     文档并把 `/api` 转给 host；本壳改为更简单的本地静态服务（端口 0）。
 *
 * 内置静态服务：
 *   GET /            -> web/index.html
 *   GET /static/*    -> web/*            （vite 的 base 是 /static/，剥掉前缀）
 *   GET /brand/*     -> shell/assets/*    （品牌 logo）
 *   GET /api/*       -> 反向代理到后端
 *   其它路径         -> SPA 回退到 index.html
 *
 * 后端解析顺序见 `resolveBackend()`。
 */
import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, screen, ipcMain, shell, globalShortcut } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { startBrowserProxy, type BrowserProxy } from './browserProxy'
import { registerBrowserControlIpc } from './browserControl'

// U-3：默认启用 Chromium 沙箱（preload 只用 contextBridge / ipcRenderer，兼容 sandbox:true）。
// 显式退出开关：WEXORA_DISABLE_SANDBOX=1 或 WEXORA_ENABLE_SANDBOX=0（launcher 会同步设置
// ELECTRON_DISABLE_SANDBOX=1；直接跑 main.js 时这里也补 appendSwitch('no-sandbox')，且须在
// app.whenReady 之前执行）。受限 Windows 若仍出现沙箱初始化崩溃（0x80000003 / exitCode
// -2147483645），由下方 attemptSandboxFallback 一次性带 --no-sandbox 重启并告警。

// E-7：结构化启动分段计时（bench-e2e-startup.mjs 消费 [wexora-startup] JSON 行）。
const shellBootAt = Date.now()
function markShellStartup(stage: string, extra?: Record<string, unknown>): void {
  console.log('[wexora-startup] ' + JSON.stringify({ stage, atMs: Date.now() - shellBootAt, ...extra }))
}
markShellStartup('process:start')

// 诊断开关：禁用硬件加速（GPU 合成异常时页面可能只显示背景色）。
if (process.env.WEXORA_DISABLE_HW_ACCEL === '1') {
  app.disableHardwareAcceleration()
}
// Windows Toast 通知身份：必须与安装包 build.appId 一致，否则系统通知可能挂到默认 Electron 身份下或被系统拦截。
if (process.platform === 'win32') app.setAppUserModelId('com.wexora.app')

const argvNoSandbox = process.argv.includes('--no-sandbox') || process.argv.includes('--disable-sandbox')
const sandboxDisabledByEnv = process.env.WEXORA_DISABLE_SANDBOX === '1' || process.env.WEXORA_ENABLE_SANDBOX === '0'
if (sandboxDisabledByEnv || argvNoSandbox) {
  process.env.ELECTRON_DISABLE_SANDBOX = '1'
  app.commandLine.appendSwitch('no-sandbox')
}

let sandboxFallbackDone = argvNoSandbox || sandboxDisabledByEnv
const shellBootMs = Date.now()

/** U-3：检测到沙箱初始化失败时一次性带 --no-sandbox 回退重启（防循环）并告警。 */
function attemptSandboxFallback(reason: string): void {
  if (sandboxFallbackDone) return
  sandboxFallbackDone = true
  console.error(`[wexora-sandbox-fallback] Chromium 沙箱初始化异常，回退 --no-sandbox 重启：${reason}`)
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'sandbox-fallback.json'),
      JSON.stringify({ at: Date.now(), reason }),
      'utf8',
    )
  } catch {
    /* userData 不可写时尽力即可 */
  }
  const nextArgs = [...process.argv.slice(1).filter((arg) => arg !== '--no-sandbox' && arg !== '--disable-sandbox'), '--no-sandbox']
  try {
    app.relaunch({ args: nextArgs })
    app.exit(0)
  } catch (error) {
    console.error('[wexora-sandbox-fallback] relaunch 失败：', error)
  }
}

app.on('child-process-gone', (_event, details) => {
  // 0x80000003（STATUS_BREAKPOINT，沙箱初始化失败常见码）在 Windows 有符号 int32 下为 -2147483645。
  if (details.exitCode === -2147483645 && Date.now() - shellBootMs < 120_000) {
    attemptSandboxFallback(`${details.type} exitCode=${details.exitCode} reason=${details.reason}`)
  }
})
import { buildBrandScript, TITLE_BAR_HEIGHT } from './brand'
import { popupMenu, setCommandBroadcaster } from './menu'
import { checkForUpdates, initUpdater, markCleanExit, setUpdateNotificationSender } from './updater'
import { initNotifications, sendNativeNotification } from './notifications'

/** 源码态在 shell 的上一级；打包态是 app.asar 里的 shell/dist/main.js，同样上跳两级。 */
const WEB_ROOT = path.join(__dirname, '..', '..', 'web')
/** 托盘 / 窗口图标：源码态在 shell/assets，打包态由 electron-builder 放进 resources/assets。 */
const ASSET_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'assets')
  : path.join(__dirname, '..', 'assets')

/** 外部宿主服务的启动参数（`web` 是 `--profile web` 的别名）。 */
const HOST_PROFILE_ARGS = ['--profile', 'web', '--no-open', '--host', '127.0.0.1']

/**
 * 复用已在跑的外部宿主服务的候选端口。8000 让给 alpha：两者都可能监听 8000，
 * 探测无法区分，优先按 alpha 处理，避免把 alpha 的 FastAPI 当成宿主的 webserver。
 */
const HOST_PORTS = [
  ...(process.env.WEXORA_HOST_PORT ? [Number(process.env.WEXORA_HOST_PORT)] : []),
  8123, 3000, 8080, 5273,
]

/**
 * 开发态直接加载 Vite dev server（5273），这样 `npm run dev` 改 src/ 才真的热更新。
 * 以前 WEXORA_DEV=1 只开 DevTools，窗口仍读磁盘上的 web/index.html（构建产物），
 * 既没有热更新，也没构建过时直接白屏。可用 WEXORA_DEV_URL 覆盖。
 */
let devUrl = process.env.WEXORA_DEV === '1'
  ? (process.env.WEXORA_DEV_URL || 'http://127.0.0.1:5273/')
  : ''

// 开发态 / 显式 WEXORA_DEBUG_PORT 时暴露 CDP 端口，方便用脚本检查 DOM / 流式渲染。
if (process.env.WEXORA_DEV === '1' || process.env.WEXORA_DEBUG_PORT !== undefined) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.WEXORA_DEBUG_PORT || '9222')
}

/** 复用 alpha 的候选端口。 */
const ALPHA_PORTS = [
  ...(process.env.WEXORA_ALPHA_PORT ? [Number(process.env.WEXORA_ALPHA_PORT)] : []),
  8000, 8100, 8765,
]

/** Wexora 自研后端（server/）的端口：与 alpha 共用 8000，靠 /api/health 的 service 字段区分。 */
const SERVER_PORTS = [
  ...(process.env.WEXORA_SERVER_PORT ? [Number(process.env.WEXORA_SERVER_PORT)] : []),
  8000,
]

/**
 * Windows 标题带：`titleBarStyle: 'hidden'` 隐藏标题栏文字但保留系统按钮，
 * `titleBarOverlay` 决定按钮区高度与配色。底色透明，顶部那条由页面里的
 * `#wexora-titlebar` 涂色（见 brand.ts），与桌面版的 WINDOWS_CAPTION_FILL 一致。
 */
const WINDOWS_TITLE_BAR = {
  titleBarStyle: 'hidden' as const,
  titleBarOverlay: {
    color: '#00000000',
    symbolColor: '#0f1115',
    height: TITLE_BAR_HEIGHT,
  },
}

/**
 * 窗口主题色（背景 / Windows caption 按钮色）。
 *
 * 由渲染进程从 `--wx-*`（桥接框架的 `--dsw-*`）计算后回报，主进程不写死，
 * 保证与界面同源。初始值对齐亮色，等渲染进程首次回报后覆盖。
 */
let windowTheme: { background: string; symbolColor: string } = {
  background: '#f5f6f7',
  symbolColor: '#0f1115',
}

/** 把 CSS 颜色（hex / rgb()）归一到 #rrggbb；无法解析时返回空串。 */
function toHexColor(value: string): string {
  const text = value.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase()
  if (/^#[0-9a-fA-F]{3}$/.test(text)) {
    return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase()
  }
  const match = text.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (match) {
    const hex = (part: string): string => Number(part).toString(16).padStart(2, '0')
    return `#${hex(match[1])}${hex(match[2])}${hex(match[3])}`
  }
  return ''
}

/** 套用主题色：窗口背景 + Windows caption 按钮色（仅 win32 有后者）。 */
function applyWindowTheme(
  win: BrowserWindow | null,
  mode: { background: string; foreground: string },
): void {
  if (win === null || win.isDestroyed()) return
  const background = toHexColor(mode.background) || windowTheme.background
  const symbolColor = toHexColor(mode.foreground) || windowTheme.symbolColor
  windowTheme = { background, symbolColor }
  win.setBackgroundColor(background)
  if (process.platform === 'win32') {
    win.setTitleBarOverlay({ ...WINDOWS_TITLE_BAR.titleBarOverlay, symbolColor })
  }
}

/** U-8：全部打开的窗口（mainWindow 仅作「最后活跃窗口」缓存，广播遍历集合）。 */
const openWindows = new Set<BrowserWindow>()
let mainWindow: BrowserWindow | null = null

function allOpenWindows(): BrowserWindow[] {
  const list = [...openWindows].filter((w) => !w.isDestroyed())
  if (mainWindow !== null && !mainWindow.isDestroyed() && !list.includes(mainWindow)) list.push(mainWindow)
  return list
}

function lastActiveWindow(): BrowserWindow | null {
  if (mainWindow !== null && !mainWindow.isDestroyed()) return mainWindow
  const alive = [...openWindows].filter((w) => !w.isDestroyed())
  mainWindow = alive[alive.length - 1] ?? null
  return mainWindow
}
let tray: Tray | null = null
/** 本进程拉起的 sidecar（外部宿主）；复用的服务不在此列，退出时不动它。 */
let serverProc: ChildProcess | null = null
/** 后端基址（含端口），空串表示离线。 */
let backendUrl = ''
/**
 * 本机 RPC token：壳拉起自研后端时生成，代理 /api 时注入 Authorization。
 * 复用外部后端时从 `<dataDir>/server-token` 读（服务端只在设置了
 * WEXORA_SERVER_TOKEN 时才要求校验；读不到就保持旧行为）。
 */
let backendToken = ''
/**
 * 后端种类：
 *   - `wexora`：Wexora 自研后端（server/，RPC 风格），本机对话/模型/插件域的
 *     事实来源；窗口加载本地前端 + `/api` 反代；
 *   - `dsh-web`：外部宿主的 web 前端（含 cordis host），窗口直接加载它的 URL；
 *   - `alpha`：D:\alpha 的 FastAPI，窗口加载本地 Wexora 前端 + `/api` 反代；
 *   - `none`：离线，只加载本地前端。
 */
let backendKind: 'wexora' | 'dsh-web' | 'alpha' | 'none' = 'none'
/** 本进程拉起的 sidecar 监听端口；复用的服务为 0。 */
let serverPort = 0
/** 内置静态服务的端口。 */
let localPort = 0
let localServer: http.Server | null = null
/** 内置浏览器反向代理（独立端口，绕开 XFO / frame-ancestors）。 */
let browserProxy: BrowserProxy | null = null
let cleaningUp = false
/** before-quit 里已安排退出、等待异步回收完成。 */
let quitScheduled = false
/** 后端解析进行中（防止重试按钮并发触发多次 resolve）。 */
let backendResolving = false
/** 后端解析已完成（成功或离线），前端据此摘掉启动页。 */
let backendResolved = false
/** `wexora:backend-ready` 只发一次。 */
let backendReadySent = false

// --------------------------------------------------------------------------
// 小工具
// --------------------------------------------------------------------------
function log(message: string): void {
  console.log(`[wexora] ${message}`)
  writeLog(message)
}

function warn(message: string): void {
  console.warn(`[wexora] ${message}`)
  writeLog(`WARN ${message}`)
}

// --------------------------------------------------------------------------
// 日志落盘：双击 exe 时没有控制台，stdout 看不到；启动失败只能靠日志定位。
// 路径：<userData>/logs/main.log（Windows 上是 %APPDATA%/Wexora/logs/main.log）。
// --------------------------------------------------------------------------
let logStream: fs.WriteStream | null = null
let logStreamFailed = false

function ensureLogStream(): fs.WriteStream | null {
  if (logStream !== null) return logStream
  if (logStreamFailed) return null
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    logStream = fs.createWriteStream(path.join(dir, 'main.log'), { flags: 'a' })
    logStream.on('error', () => {
      logStreamFailed = true
    })
  } catch {
    logStreamFailed = true
    return null
  }
  return logStream
}

function writeLog(line: string): void {
  try {
    ensureLogStream()?.write(`${new Date().toISOString()} ${line}\n`)
  } catch {
    /* 日志写失败不影响主流程 */
  }
}

function isOffline(): boolean {
  return process.env.WEXORA_NO_BACKEND === '1'
}

/** 请求一个 URL，返回状态码；失败返回 0。 */
function probe(url: string, timeoutMs = 500): Promise<number> {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      const status = res.statusCode ?? 0
      res.resume()
      resolve(status)
    })
    req.on('error', () => resolve(0))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(0)
    })
  })
}

/** 抓取响应体文本；失败返回空串。用于识别后端身份。 */
function probeBody(url: string, timeoutMs = 800): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        if (chunks.reduce((sum, item) => sum + item.length, 0) > 64 * 1024) req.destroy()
      })
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
      res.on('error', () => resolve(''))
    })
    req.on('error', () => resolve(''))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve('')
    })
  })
}

/**
 * 结束一个 sidecar 及其进程树。
 *
 * Windows 上宿主入口是 .cmd shim，spawn 必须经 shell；cmd.exe 启动后立刻退出，
 * 之后 proc.pid 失效，宿主的 node 进程仍在跑。所以回收分两步：
 *   ① 若 proc 仍活着，按 pid 杀树；
 *   ② 按监听端口找到真正的占用进程并杀树（覆盖 shell 包装已退出的情况）。
 */
function killTree(proc: ChildProcess | null, port?: number): void {
  const pid = proc?.pid
  if (proc && !proc.killed && pid !== undefined) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {
        try {
          proc?.kill()
        } catch {
          /* 已经退了 */
        }
      })
    } catch {
      try {
        proc?.kill()
      } catch {
        /* 已经退了 */
      }
    }
  }
  if (process.platform === 'win32' && port) {
    // 端口占用者可能不是 proc 本身（shell 包装退出后 node 仍在），按端口再收一次。
    try {
      spawn(
        'powershell',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { taskkill /pid $_.OwningProcess /T /F }`,
        ],
        { windowsHide: true, stdio: 'ignore' },
      )
    } catch {
      /* 没有占用就算了 */
    }
  }
}

/**
 * 清掉宿主留下的死锁：`~/.dsh/settings.yaml.lock` 里存着持锁进程的 PID。
 *
 * 宿主写设置（例如「已看过引导」）时先抢这把锁，锁文件还在就一路等到超时 ——
 * 表现为引导弹框一直关不掉、模型设置也存不上。宿主崩溃后锁文件会残留，
 * 所以启动时按 PID 探活：进程已死就删掉。
 */
function clearStaleSettingsLock(): void {
  try {
    const dir = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
    const lock = path.join(dir, 'settings.yaml.lock')
    if (!fs.existsSync(lock)) return
    const pid = Number(fs.readFileSync(lock, 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 0) {
      fs.rmSync(lock, { force: true })
      log('已清理无效的 settings 锁文件')
      return
    }
    try {
      process.kill(pid, 0)
      return // 进程还活着，锁可能是真的
    } catch {
      /* 进程不存在，锁是死的 */
    }
    fs.rmSync(lock, { force: true })
    log(`已清理失效的 settings 锁（PID ${pid} 已不存在）`)
  } catch {
    /* 没有锁文件 / 读不了，忽略 */
  }
}

/** 让操作系统分配一个空闲端口。 */
function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const net = require('node:net') as typeof import('node:net')
    const probeServer = net.createServer()
    probeServer.unref()
    probeServer.on('error', reject)
    probeServer.listen(0, '127.0.0.1', () => {
      const address = probeServer.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probeServer.close(() => resolve(port))
    })
  })
}

/**
 * 轮询等待端口上有服务应答。
 *
 * 探根路径并要求 200：外部宿主没有 `/api/health`（会回 404/426），
 * 旧逻辑把「任何非 0 状态码」当就绪，可能在前端还能用时就提前返回。
 */
async function waitReachable(base: string, timeoutMs: number, intervalMs = 400): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await probe(`${base}/`, 800)) === 200) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

/** 等后端的 /api/health 回 200（自研后端的根路径是 404，不能拿 `/` 探）。 */
async function waitHealthy(base: string, timeoutMs: number, intervalMs = 60): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await probe(`${base}/api/health`, 800)) === 200) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

// --------------------------------------------------------------------------
// 后端解析
// --------------------------------------------------------------------------
/** 复用已在跑的外部宿主：先看 WEXORA_HOST_PORT，再扫常见端口。 */
async function findRunningHost(): Promise<string> {
  for (const port of HOST_PORTS) {
    if (!port) continue
    const base = `http://127.0.0.1:${port}`
    // 只「有 HTTP 应答」不够：3000 / 8080 / 5173 上常有别的服务。
    // 宿主的页面自带 __ModuleLoader__ 引导脚本，用它确认身份。
    if ((await probe(`${base}/`)) === 0) continue
    const body = await probeBody(`${base}/`)
    if (body.includes('__ModuleLoader__')) return base
  }
  return ''
}

/** 复用 alpha（FastAPI）：要求 /api/health 真的返回 200，避免把宿主的 404 当成功。 */
async function findRunningAlpha(): Promise<string> {
  for (const port of ALPHA_PORTS) {
    if (!port) continue
    const base = `http://127.0.0.1:${port}`
    if ((await probe(`${base}/api/health`)) === 200) return base
  }
  return ''
}

/**
 * 复用 Wexora 自研后端（server/）。
 *
 * 与 alpha 共用 8000，只有 `/api/health` 的 `service` 字段能区分两者；
 * 仅凭「200」会把 alpha 的 FastAPI 当成自研后端（反之亦然）。
 */
async function findRunningWexoraServer(): Promise<string> {
  for (const port of SERVER_PORTS) {
    if (!port) continue
    const base = `http://127.0.0.1:${port}`
    if ((await probe(`${base}/api/health`)) === 0) continue
    const body = await probeBody(`${base}/api/health`)
    if (body.includes('wexora-server')) return base
  }
  return ''
}

/**
 * 自研后端入口。
 *
 * 源码态：仓库根的 `server/dist/index.js`。
 * 打包态：`resources/server/dist/index.js` —— 由 electron-builder 的
 * `extraResources` 放到 asar **外面**。不能放在 asar 里：ESM 入口 +
 * `ELECTRON_RUN_AS_NODE` 子进程从 asar 内部加载模块并不可靠（Node 的 ESM
 * loader 会做 realpath / 目录遍历，asar 不是真实目录），表现为后端起不来、
 * 前端一直停在启动页。
 */
function wexoraServerEntry(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'server', 'dist', 'index.js')
  return path.join(__dirname, '..', '..', 'server', 'dist', 'index.js')
}

/**
 * 拉起 Wexora 自研后端作为 sidecar。
 *
 * 用 Electron 内置的 Node（`ELECTRON_RUN_AS_NODE=1`）跑：与桌面版同款，
 * 不依赖机器上系统 node 的版本。失败返回空串。
 */
/** 目录可写探测：写一个探针文件再删掉。 */
function isWritableDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `.wexora-write-${process.pid}`)
    fs.writeFileSync(probe, '1')
    fs.unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

let serverDataDirCached: string | undefined

/**
 * 自研后端的数据目录：与 server/src/store/paths.ts 的解析规则保持一致。
 *
 * 受限 Windows 环境下 Electron 可能以低完整性运行，写不了用户目录
 * （~/.wexora-server/data 会 EPERM）。此时回退到 userData 下的 server-data，
 * 保证后端仍能落盘会话 / 插件 / 设置。
 */
function serverDataDir(): string {
  if (serverDataDirCached !== undefined) return serverDataDirCached
  const override = process.env.WEXORA_SERVER_DATA?.trim()
  if (override !== undefined && override.length > 0) {
    serverDataDirCached = path.resolve(override)
    return serverDataDirCached
  }
  const local = path.join(__dirname, '..', '..', 'server', 'data')
  if (fs.existsSync(local) && isWritableDir(local)) {
    serverDataDirCached = local
    return serverDataDirCached
  }
  const home = path.join(os.homedir(), '.wexora-server', 'data')
  if (isWritableDir(home)) {
    serverDataDirCached = home
    return serverDataDirCached
  }
  const fallback = path.join(app.getPath('userData'), 'server-data')
  log(`后端数据目录不可写（${home}），已回退到 ${fallback}`)
  // 首次回退时把旧目录里的会话 / 插件 / 设置搬过来，避免用户数据「凭空消失」。
  // 用标记文件保证只迁一次；迁移失败不影响启动（后端会用空数据继续）。
  const marker = path.join(fallback, '.wexora-migrated')
  if (!fs.existsSync(marker)) {
    try {
      if (fs.existsSync(home)) {
        fs.mkdirSync(fallback, { recursive: true })
        // 只搬顶层数据文件（sessions.json / plugins.json / credentials.json …）。
        // 目录（plugins/、sessions/）可能含 junction 或几百 MB 的 node_modules，
        // 递归复制会绕圈，交给插件市场 / 后端按需重建。
        for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
          if (!entry.isFile()) continue
          fs.copyFileSync(path.join(home, entry.name), path.join(fallback, entry.name))
        }
        log(`已迁移后端数据：${home} -> ${fallback}`)
      }
    } catch (error) {
      warn(`后端数据迁移失败：${String(error)}`)
    }
    try {
      fs.writeFileSync(marker, '1')
    } catch {
      /* 标记写失败只影响下次是否重复迁移，可忽略 */
    }
  }
  serverDataDirCached = fallback
  return fallback
}

/** 读服务端落盘的 RPC token；不存在 / 读不到返回空串。 */
function readServerToken(): string {
  try {
    return fs.readFileSync(path.join(serverDataDir(), 'server-token'), 'utf8').trim()
  } catch {
    return ''
  }
}

async function spawnWexoraServer(): Promise<string> {
  const entry = wexoraServerEntry()
  log(`自研后端入口：${entry}（打包态=${app.isPackaged ? '1' : '0'}）`)
  if (!fs.existsSync(entry)) {
    warn(`找不到自研后端入口：${entry}`)
    return ''
  }
  // 显式设置 WEXORA_SERVER_PORT 时优先用它（自检 / 固定端口部署）；
  // 没设置才随机选空闲端口。复用逻辑（findRunningWexoraServer）会先探测
  // 该端口，所以走到这里时它通常还没被占用。
  const requestedPort = Number(process.env.WEXORA_SERVER_PORT)
  const port =
    Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort < 65536
      ? requestedPort
      : await pickFreePort()
  const base = `http://127.0.0.1:${port}`
  // 每次拉起生成一个新的本机 token；服务端要求 /api/* 带 Bearer。
  // 复用外部后端时由 readServerToken() 读取（见 resolveBackend）。
  const token = crypto.randomBytes(24).toString('hex')
  const proc = spawn(process.execPath, [entry], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 打包态 entry 在 resources/server/dist（asar 外），是真实目录；源码态
    // 也在仓库里。两种情况下 cwd 都取 entry 所在目录，避免 asar 路径。
    cwd: path.dirname(entry),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      WEXORA_SERVER_HOST: '127.0.0.1',
      WEXORA_SERVER_PORT: String(port),
      WEXORA_SERVER_TOKEN: token,
      // 与 readServerToken() 用同一份解析结果，保证 token 读写同目录。
      WEXORA_SERVER_DATA: serverDataDir(),
    },
  })
  let spawnFailed = false
  proc.on('error', (error) => {
    spawnFailed = true
    warn(`自研后端启动失败：${String(error)}`)
  })
  proc.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8')
    if (text.includes('[wexora-server]')) log(text.trim())
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8').trim()
    if (text.length > 0) warn(`[server] ${text}`)
  })
  const reachable = spawnFailed ? false : await waitHealthy(base, 90_000)
  if (!reachable) {
    if (!spawnFailed) warn(`自研后端在 90s 内没有应答 ${base}/api/health`)
    killTree(proc, port)
    return ''
  }
  serverProc = proc
  serverPort = port
  backendToken = token
  return base
}

/**
 * 解析后端基址。
 * ① WEXORA_NO_BACKEND=1 → 空；② 复用自研后端；③ 拉起自研后端；
 * ④ 复用外部宿主；⑤ 复用 alpha；⑥ 拉起外部宿主；⑦ 空。
 *
 * 自研后端优先：对话 / 模型清单 / 插件市场这些域是它实现的，外部宿主与 alpha
 * 都不说同一套 RPC，连上也没用。
 */
async function resolveBackend(): Promise<string> {
  if (isOffline()) {
    log('WEXORA_NO_BACKEND=1：跳过一切后端解析')
    return ''
  }
  const running = await findRunningWexoraServer()
  if (running) {
    backendKind = 'wexora'
    // 复用进程可能是上次壳拉起的（token 已落盘），也可能是不要求 token 的
    // 开发态后端；读不到就发空头，服务端不校验时无害。
    backendToken = readServerToken()
    log(`复用已在跑的 Wexora 后端：${running}`)
    return running
  }
  const spawned = await spawnWexoraServer()
  if (spawned) {
    backendKind = 'wexora'
    log(`Wexora 后端就绪：${spawned}`)
    return spawned
  }
  const host = await findRunningHost()
  if (host) {
    backendKind = 'dsh-web'
    backendToken = ''
    log(`复用已在跑的外部宿主：${host}`)
    return host
  }
  const alpha = await findRunningAlpha()
  if (alpha) {
    backendKind = 'alpha'
    backendToken = ''
    log(`复用 alpha：${alpha}`)
    return alpha
  }
  const hostSpawned = await spawnHost()
  if (hostSpawned) {
    backendKind = 'dsh-web'
    log(`宿主 sidecar 就绪：${hostSpawned}`)
    return hostSpawned
  }
  warn('没有可用的后端，进入离线态')
  return ''
}

/**
 * 拉起外部宿主（`web` 子命令）作为 sidecar；失败返回空串。
 *
 * 必须用 **Electron 内置的 Node** 跑：系统 `node`（本机 v20）缺
 * `node:module` 的 `stripTypeScriptTypes`，宿主 CLI 直接崩；Electron 41 自带
 * Node 24，可用。`--expose-internals` 是宿主 HMR 服务的硬要求。
 */
async function spawnHost(): Promise<string> {
  clearStaleSettingsLock()
  const port = await pickFreePort()
  const base = `http://127.0.0.1:${port}`
  const hostBin =
    process.env.WEXORA_DSH_BIN ||
    'C:\\Program Files\\nodejs\\node_global\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
  if (!fs.existsSync(hostBin)) {
    warn(`找不到宿主入口：${hostBin}（设置 WEXORA_DSH_BIN 覆盖）`)
    return ''
  }
  const proc = spawn(
    process.execPath,
    ['--expose-internals', hostBin, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port)],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WEXORA_SPAWNED: '1' },
    },
  )
  proc.on('error', (error) => warn(`宿主启动失败：${String(error)}`))
  proc.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8')
    if (text.includes('dsh web:')) log(text.trim())
  })
  // 首次启动要初始化 ~/.dsh/profiles/web，给足时间。
  const reachable = await waitReachable(base, 90_000)
  if (!reachable) warn(`宿主在 90s 内没有应答 ${base}/（退出码 ${proc.exitCode ?? "运行中"}）`)
  if (reachable) {
    serverProc = proc
    serverPort = port
    return base
  }
  killTree(proc, port)
  return ''
}

// --------------------------------------------------------------------------
// 内置静态服务
// --------------------------------------------------------------------------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

/** 把请求路径解析成 web/ 下的真实文件；越界返回 null。 */
function resolveWebFile(pathname: string): string | null {
  const relative = pathname.replace(/^\/+/, '')
  const candidate = path.resolve(WEB_ROOT, relative)
  if (candidate !== WEB_ROOT && !candidate.startsWith(WEB_ROOT + path.sep)) return null
  return candidate
}

function sendFile(res: http.ServerResponse, file: string, status = 200): void {
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    // 打包后 web/ 在 app.asar 里：Electron 的 asar 补丁支持 stat/readFile，
    // 但 createReadStream 会直接 ENOENT（表现为请求永远不返回、页面变错误页）。
    // 因此统一走 readFile，读进内存再写回（静态资源最大几 MB，可接受）。
    fs.readFile(file, (readError, buffer) => {
      if (readError) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      res.writeHead(status, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': buffer.length,
        'cache-control': path.basename(file).startsWith('index') ? 'no-cache' : 'public, max-age=3600',
      })
      res.end(buffer)
    })
  })
}

/** 静态资源：`/` 给 index.html，`/static/*` 映射到 web/*，`/brand/*` 给 shell/assets，其余 SPA 回退。 */
function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  // U-10：HMR SSE 端点绝不 SPA 回退成 index.html（否则 EventSource 拿到 text/html 每 ~3s 无限重连）。
  if (pathname === '/plugins/events') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  if (pathname === '/' || pathname === '') {
    sendFile(res, path.join(WEB_ROOT, 'index.html'))
    return
  }
  if (pathname.startsWith('/static/')) {
    const file = resolveWebFile(pathname.slice('/static'.length))
    if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
      sendFile(res, file)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  // 品牌 logo：取自 shell/assets（不依赖 web/ 里 vite 的副本）。
  if (pathname === '/brand/logo.png') {
    sendFile(res, path.join(ASSET_DIR, 'logo.png'))
    return
  }
  const file = resolveWebFile(pathname)
  if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
    sendFile(res, file)
    return
  }
  sendFile(res, path.join(WEB_ROOT, 'index.html'))
}

/**
 * 判定请求是否来自壳自己的 UI（同源页面）。
 *
 * 用 `Sec-Fetch-Site` 判定，**不能**用 `Origin`：`Origin` 由发起方自行填写，
 * 攻击者页面可以随便伪造；`Sec-Fetch-Site` 是 Fetch 规范里的 forbidden
 * header，页面脚本（fetch / XHR / WebSocket / sendBeacon）都无法设置，
 * 只能由浏览器按真实发起方填写。
 *
 * 本地静态服务与 `/api` 同端口同源（页面是 `http://127.0.0.1:<localPort>/`，
 * 见 createWindow 的 loadURL），所以壳 UI 的请求恒为 `same-origin`；
 * `none` 是用户直接导航（地址栏 / 外部跳转）时的取值。
 *
 * 其余情况一律不注入 token：`cross-site` / `same-site`（其它端口或站点的
 * 页面，例如内置浏览器代理端口里的预览页）、以及缺失该头的非浏览器请求
 * （curl 等）——后端会返回 401。
 */
function isTrustedUiRequest(incoming: http.IncomingHttpHeaders): boolean {
  const site = incoming['sec-fetch-site']
  return site === 'same-origin' || site === 'none'
}

/**
 * 把浏览器请求头改写成「以后端自己的 origin 发起」的样子。
 *
 * 宿主有 origin fence：请求头里的 `Origin` 必须等于后端自身的 origin，
 * 否则一律 403 `forbidden`。Wexora 的前端由本地静态服务（另一个端口）提供，
 * 浏览器会带上 `Origin: http://127.0.0.1:<本地端口>`（同源 POST 也会带），
 * 直接透传就会被宿主拒掉，表现为前端永远连不上后端、全部功能不可用。
 * 因此对**壳自己 UI 的请求**把 `Origin` / `Referer` 改写成后端同源，并去掉
 * `Sec-Fetch-Site`（跨源打开页面时它是 `cross-site`，宿主的 fence 会据此直接拒掉）。
 *
 * 非壳 UI 的请求（`trusted === false`）原样透传：既不改写 Origin，也不注入
 * token（见 withBackendToken 的调用点），由后端返回 401/403。否则任意能在
 * 本机端口上执行的页面都能借壳的 token 打通后端。
 */
function rewriteSameOriginHeaders(
  incoming: http.IncomingHttpHeaders,
  target: URL,
  trusted: boolean,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...(incoming as http.OutgoingHttpHeaders) }
  // Host 必须指向后端，否则后端按 Host 解析 URL 会失败；这不是安全边界。
  headers.host = target.host
  if (!trusted) return headers
  headers.origin = target.origin
  delete headers['referer']
  delete headers['sec-fetch-site']
  return headers
}

/** RFC 7230 逐跳头：普通 HTTP 转发要删掉，WebSocket 升级要保留 connection/upgrade。 */
const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
] as const

/** 反向代理 /api/* 到后端；离线时返回 503。 */
/** 给上游请求注入本机 RPC token（服务端设置了 WEXORA_SERVER_TOKEN 时才需要）。 */
function withBackendToken(headers: http.OutgoingHttpHeaders): http.OutgoingHttpHeaders {
  if (backendToken.length > 0) headers.authorization = `Bearer ${backendToken}`
  return headers
}

/**
 * 按「来源」组装上游请求头：只有壳自己 UI 的请求才改写 Origin 并注入 token。
 *
 * 跨源页面（内置浏览器代理端口里的预览页、任意网站）拿不到 token，
 * 后端会返回 401；缺失 `Sec-Fetch-Site` 的非浏览器请求同样拿不到。
 */
function upstreamHeaders(
  incoming: http.IncomingHttpHeaders,
  target: URL,
): http.OutgoingHttpHeaders {
  const trusted = isTrustedUiRequest(incoming)
  const headers = rewriteSameOriginHeaders(incoming, target, trusted)
  return trusted ? withBackendToken(headers) : headers
}

function proxyApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  if (!backendUrl) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'backend_unavailable', message: 'backend offline' }))
    return
  }
  const target = new URL(req.url || '/', backendUrl)
  const headers = upstreamHeaders(req.headers, target)
  // 普通 HTTP 转发去掉逐跳头；WebSocket 升级路径必须保留 connection/upgrade。
  for (const name of HOP_BY_HOP_HEADERS) delete headers[name]
  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
    },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(res)
    },
  )
  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'backend_proxy_error', message: String(error) }))
  })
  req.pipe(upstream)
}

function startLocalServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      } catch {
        /* 非法 URL 按根路径处理 */
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) proxyApi(req, res, pathname)
      else serveStatic(req, res, pathname)
    })
    // 客户端的下行是两条只发不收的 WebSocket（/api/events.mux、/api/events.host），
    // 必须把 upgrade 请求原样转发给后端，否则页面永远收不到事件。
    //
    // 断线续传（C-5）：后端的续传游标走握手 URL 的 `?since=<seq>`，与 SSE 的
    // `Last-Event-ID` 是同一套契约。代理按 `pathname + search` 重建目标 URL，
    // 查询参数原样透传，所以这里不需要（也不应该）自己改写 `since`——游标
    // 只由客户端持有。
    server.on('upgrade', (req, socket, head) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      } catch {
        socket.destroy()
        return
      }
      if (!pathname.startsWith('/api/') || !backendUrl) {
        socket.destroy()
        return
      }
      const target = new URL(pathname + (new URL(req.url || '/', 'http://127.0.0.1').search), backendUrl)
      const headers = upstreamHeaders(req.headers, target)
      const upstream = http.request({
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
      })
      upstream.on('upgrade', (upRes, upSocket, upHead) => {
        const lines = ['HTTP/1.1 101 Switching Protocols']
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (value === undefined) continue
          lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upHead && upHead.length > 0) upSocket.write(upHead)
        upSocket.pipe(socket)
        socket.pipe(upSocket)
        upSocket.on('error', () => socket.destroy())
        socket.on('error', () => upSocket.destroy())
      })
      upstream.on('error', () => socket.destroy())
      // 后端拒绝升级（403/426 等）时会回普通 response；必须原样回写，
      // 否则浏览器侧 socket 永远停在 CONNECTING，表现为「功能全部不可用」。
      upstream.on('response', (upRes) => {
        const lines = [`HTTP/1.1 ${upRes.statusCode ?? 400} ${upRes.statusMessage ?? ''}`.trimEnd()]
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (value === undefined) continue
          lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        upRes.on('data', (chunk) => socket.write(chunk))
        upRes.on('end', () => socket.end())
        upRes.on('error', () => socket.destroy())
      })
      // 浏览器在握手后首帧就带来的数据（正常为空）也要转发给后端。
      if (head && head.length > 0) upstream.write(head)
      upstream.end()
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      localPort = typeof address === 'object' && address ? address.port : 0
      localServer = server
      resolve(localPort)
    })
  })
}

// --------------------------------------------------------------------------
// 窗口
// --------------------------------------------------------------------------
/**
 * 把品牌与标题带注入页面。
 *
 * 页面可能是外部宿主的 dsh-web-frontend（跨源异步渲染），也可能是本地
 * Wexora 前端；脚本幂等，`dom-ready` / 导航后重复执行无副作用。
 */
function installBranding(webContents: Electron.WebContents, logoUrl: string): void {
  const script = buildBrandScript({ logoUrl })
  const run = (): void => {
    if (process.env.WEXORA_BRAND_DEBUG === '1') log('注入品牌脚本…')
    void webContents
      .executeJavaScript(script)
      .then((result) => {
        if (process.env.WEXORA_BRAND_DEBUG === '1') log(`品牌脚本结果：${String(result)}`)
      })
      .catch((error) => {
        warn(`品牌注入失败：${String(error)}`)
      })
  }
  webContents.on('dom-ready', run)
  webContents.on('did-navigate', run)
  webContents.on('did-navigate-in-page', run)
  run()
}

/**
 * 生成 logo 的 data URL（缩小到 96×96）。
 *
 * 宿主页面是跨源文档，直接引用本地静态服务的图片在其页面里加载失败；把 logo
 * 作为 data URL 注入脚本可绕开跨源与服务可达性，同时只发一次。
 */
function brandLogoDataUrl(): string {
  // 预生成的 96x96 PNG（5.6 KB），避免每次启动都解码 2048x2048 原图。
  const small = path.join(ASSET_DIR, 'logo-96.png')
  const fallback = path.join(ASSET_DIR, 'logo.png')
  try {
    if (fs.existsSync(small)) return nativeImage.createFromPath(small).toDataURL()
    if (fs.existsSync(fallback)) {
      return nativeImage.createFromPath(fallback).resize({ width: 96, height: 96 }).toDataURL()
    }
  } catch (error) {
    warn(`logo 读取失败：${String(error)}`)
  }
  return ''
}

/** 最大化/还原后重新套用标题带，让系统按钮区跟随状态刷新。 */
function watchTitleBarOverlay(win: BrowserWindow): void {
  if (process.platform !== 'win32') return
  const apply = (): void =>
    win.setTitleBarOverlay({ ...WINDOWS_TITLE_BAR.titleBarOverlay, symbolColor: windowTheme.symbolColor })
  win.on('maximize', apply)
  win.on('unmaximize', apply)
}

/** 聚焦主窗口（全局快捷键 / 通知点击 / 二次启动）。 */
function focusMainWindow(): void {
  const target = lastActiveWindow()
  if (target === null || target.isDestroyed()) return
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
}

/**
 * P3-7：全局快捷键。
 *
 * 默认 `Super+Shift+W`（Windows）/ `Command+Shift+W`（macOS）：应用不在前台
 * 时也能唤出。注册失败（被别的程序占用）不阻断启动，只记一条 warn。
 */
function registerGlobalShortcuts(): void {
  const accelerator = process.platform === 'darwin' ? 'Command+Shift+W' : 'Super+Shift+W'
  try {
    const ok = globalShortcut.register(accelerator, () => focusMainWindow())
    if (!ok) warn(`全局快捷键注册失败（可能被占用）：${accelerator}`)
    else log(`全局快捷键已注册：${accelerator}`)
  } catch (error) {
    warn(`全局快捷键注册异常：${String(error)}`)
  }
}

function createWindow(sessionId?: string): void {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const winWidth = Math.min(1440, Math.max(1024, Math.round(width * 0.82)))
  const winHeight = Math.min(900, Math.max(640, Math.round(height * 0.84)))

  const createdWindow: BrowserWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    // 保留系统窗口按钮：frame:true + titleBarStyle:'hidden'（桌面版同款）。
    frame: true,
    ...(process.platform === 'win32' ? WINDOWS_TITLE_BAR : {}),
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    center: true,
    backgroundColor: '#f5f6f7',
    title: 'Wexora',
    icon: path.join(ASSET_DIR, 'app.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: !(sandboxDisabledByEnv || argvNoSandbox),
      // 不要在这里关闭 webSecurity：面板页面的 origin 是
      // `http://127.0.0.1:<localPort>/`（见下方 loadURL），http iframe 与它同
      // 为 http，不属于 mixed content，默认策略即可正常加载。关闭 webSecurity
      // 会让任意页面读取本地文件 / 跨源数据，风险远大于收益。
      // 若将来改成 https 加载前端，http 内嵌才会被拦截，此时应走
      // `browser.fetch` 的本地代理，而不是关掉 webSecurity。
      webSecurity: true,
      // 后台任务完成 / 审批提问通知依赖定时器与 WS 事件持续运行；最小化或被遮挡时不节流渲染进程。
      backgroundThrottling: false,
    },
  })

  createdWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.exitCode === -2147483645 && Date.now() - shellBootMs < 120_000) {
      attemptSandboxFallback(`Renderer exitCode=${details.exitCode} reason=${details.reason}`)
    }
  })

  // dsh 客户端 UI 会把 document.title 改成自己的品牌名（DeepSeek Harness），
  // 桌面窗口标题固定为 Wexora，不让页面标题顶掉。
  createdWindow.on('page-title-updated', (event) => {
    event.preventDefault()
  })

  // 验证用开关：
  //   WEXORA_SHOT         截页面内容（capturePage）
  //   WEXORA_SCREEN_SHOT  截整个屏幕（capturePage 不含原生窗口按钮，用它确认按钮）
  //   WEXORA_MAXIMIZE=1   配合屏幕截图，确认最大化时按钮与品牌仍在
  //   WEXORA_BRAND_DEBUG=1 打印品牌注入的 DOM 摘要
  //   WEXORA_DIAG=<file>  到点后在渲染进程执行该 JS（DOM / 命中测试诊断）
  // E-7：渲染进程首次绘制后打点（仅在执行 first-paint 标记时注入，不改变页面行为）。
  let firstPaintMarked = false
  createdWindow.webContents.on('did-finish-load', () => {
    if (firstPaintMarked) return
    const url = createdWindow?.webContents.getURL() ?? ''
    if (!url.startsWith('http://') && !url.startsWith('file://')) return
    firstPaintMarked = true
    // E-7：渲染进程 console.info 不会稳定回到主进程 stdout，所以在主进程 resolve 时打点。
    void createdWindow?.webContents.executeJavaScript(
      "new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(r)})}).then(function(){performance.mark('wexora:first-paint');return true})",
      true,
    ).then(() => {
      markShellStartup('renderer:first-paint')
    }).catch(() => {})
  })
  createdWindow.once('ready-to-show', () => {
    markShellStartup('window:ready-to-show')
    log('窗口就绪，显示中')
    createdWindow?.show()
    const diagScript = process.env.WEXORA_DIAG
    if (diagScript) {
      // 执行上下文可能是 about:blank（页面还没导航）：此时切到目标 URL，
      // 由 did-navigate / did-finish-load 再执行，脚本只在真实页面上跑一次。
      const scripts = diagScript.split(',').map((item) => item.trim()).filter(Boolean)
      const delays = (process.env.WEXORA_DIAG_MS || '20000').split(',').map((item) => Number(item.trim()) || 20000)
      let navigated = false
      const targetUrl = createdWindow?.webContents.getURL() ?? ''
      if (!targetUrl.startsWith('http')) {
        navigated = true
        const onNav = (): void => {
          createdWindow?.webContents.off('did-finish-load', onNav)
          createdWindow?.webContents.off('did-navigate', onNav)
          runDiag()
        }
        createdWindow?.webContents.once('did-finish-load', onNav)
        createdWindow?.webContents.once('did-navigate', onNav)
      }
      const runDiag = (): void => {
        const run = (index: number): void => {
          if (index >= scripts.length) {
            captureScreenShot()
            return
          }
          const delayMs = delays[index] ?? delays[delays.length - 1] ?? 20000
          setTimeout(() => {
            const source = fs.readFileSync(scripts[index], 'utf8')
            void createdWindow?.webContents
              .executeJavaScript(source)
              .then(() => {
                log(`诊断脚本已执行：${scripts[index]}`)
                run(index + 1)
              })
              .catch((error: unknown) => {
                warn(`诊断脚本失败：${String(error)}`)
                run(index + 1)
              })
          }, delayMs)
        }
        run(0)
      }
      /** 诊断脚本跑完后：有截图开关就截一张，然后退出。 */
      const captureScreenShot = (): void => {
        const target = process.env.WEXORA_SCREEN_SHOT
        const pageShot = process.env.WEXORA_SHOT
        if (!target && !pageShot) {
          app.quit()
          return
        }
        setTimeout(() => {
          createdWindow?.focus()
          createdWindow?.webContents.invalidate()
          const shot = (image: Electron.NativeImage, file: string): void => {
            fs.mkdirSync(path.dirname(file), { recursive: true })
            fs.writeFileSync(file, image.toPNG())
            log(`截图已保存：${file}`)
            app.quit()
          }
          if (pageShot) {
            void createdWindow?.webContents
              .capturePage()
              .then((image) => shot(image, pageShot))
              .catch((error: unknown) => {
                warn(`截图失败：${String(error)}`)
                app.quit()
              })
            return
          }
          const { desktopCapturer } = require('electron') as typeof import('electron')
          void desktopCapturer
            .getSources({ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } })
            .then((sources: Array<{ thumbnail: Electron.NativeImage }>) => {
              const source = sources[0]
              if (!source) {
                warn('没有可用的屏幕源')
                app.quit()
                return
              }
              shot(source.thumbnail, target as string)
            })
            .catch((error: unknown) => {
              warn(`屏幕截图失败：${String(error)}`)
              app.quit()
            })
        }, 1500)
      }
      if (!navigated) runDiag()
      return
    }
    const screenShot = process.env.WEXORA_SCREEN_SHOT
    if (screenShot) {
      setTimeout(() => {
        const maximize = process.env.WEXORA_MAXIMIZE === '1'
        if (maximize) createdWindow?.maximize()
        setTimeout(() => {
          const { desktopCapturer } = require('electron') as typeof import('electron')
          void desktopCapturer
            .getSources({ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } })
            .then((sources: Array<{ thumbnail: Electron.NativeImage }>) => {
              const source = sources[0]
              if (!source) {
                warn('没有可用的屏幕源')
                app.quit()
                return
              }
              fs.mkdirSync(path.dirname(screenShot), { recursive: true })
              fs.writeFileSync(screenShot, source.thumbnail.toPNG())
              log(`屏幕截图已保存：${screenShot}`)
              app.quit()
            })
            .catch((error: unknown) => {
              warn(`屏幕截图失败：${String(error)}`)
              app.quit()
            })
        }, maximize ? 1200 : 0)
      }, 1500)
      return
    }
    const shot = process.env.WEXORA_SHOT
    if (shot) {
      // 默认 1.5s；WEXORA_SHOT_DELAY_MS 可覆盖（首次装配 + 连 host 可能要十几秒）。
      const delayMs = Number(process.env.WEXORA_SHOT_DELAY_MS || '1500')
      setTimeout(() => {
        // 强制合成器出一帧新画面，否则 capturePage 可能拿到旧帧。
        createdWindow?.focus()
        createdWindow?.webContents.invalidate()
        if (process.env.WEXORA_DEBUG_CONSOLE === '1') {
          void createdWindow?.webContents
            .executeJavaScript(
              `JSON.stringify({title:document.title,root:document.getElementById('root')?.children.length??-1,text:document.body.innerText.slice(0,300)})`,
            )
            .then((value) => log(`[renderer-dom] ${String(value)}`))
            .catch((error) => warn(`DOM 诊断失败：${String(error)}`))
        }
        setTimeout(() => {
          void createdWindow?.webContents
            .capturePage()
            .then((image) => {
              fs.mkdirSync(path.dirname(shot), { recursive: true })
              fs.writeFileSync(shot, image.toPNG())
              log(`截图已保存：${shot}`)
              app.quit()
            })
            .catch((error) => warn(`截图失败：${String(error)}`))
        }, 350)
      }, delayMs)
    }
  })

  // 默认加载 Wexora 自己的前端（复刻桌面版 UI + 模型/插件/市场域）；
  // 前端的客户端经同源 `/api` 连后端（HTTP unary + WebSocket 都由本地
  // 静态服务代理过去）。WEXORA_USE_DSH_WEB=1 可回退到直连外部宿主的页面。
  const target =
    devUrl ||
    (backendKind === 'dsh-web' && backendUrl !== '' && process.env.WEXORA_USE_DSH_WEB === '1'
      ? backendUrl
      : `http://127.0.0.1:${localPort}/`)
  // P3-11：多窗口。新窗口带 `?session=<id>`，前端据此打开指定会话。
  const targetWithSession =
    sessionId === undefined || sessionId.length === 0
      ? target
      : `${target}${target.includes('?') ? '&' : '?'}session=${encodeURIComponent(sessionId)}`
  void createdWindow.loadURL(targetWithSession)

  // 诊断：把渲染进程的 console / 加载失败转发到主进程日志。
  if (process.env.WEXORA_DEBUG_CONSOLE === '1') {
    createdWindow.webContents.on('console-message', (...args) => {
      log(`[renderer] ${args.slice(1).join(' ')}`)
    })
    createdWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
      warn(`加载失败：${code} ${desc} ${url}`)
    })
  }

  // 品牌注入脚本只服务跨源宿主页面（dsh-web）；Wexora 自有前端不需要
  // 每页注入 MutationObserver 脚本，省掉一次 dom-ready 阻塞与持续开销。
  if (process.env.WEXORA_USE_DSH_WEB === '1') {
    const logoRef = brandLogoDataUrl() || `http://127.0.0.1:${localPort}/brand/logo.png`
    installBranding(createdWindow.webContents, logoRef)
  }
  watchTitleBarOverlay(createdWindow)

  // 外部链接一律交给系统浏览器，不在应用内打开；非 http(s) 协议直接拒绝，
  // 不让 `file:` / `smb:` / `javascript:` 之类的 URL 被默认处理器执行。
  createdWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  createdWindow.webContents.on('will-navigate', (event, url) => {
    if (devUrl && url.startsWith(devUrl)) return
    if (url.startsWith(`http://127.0.0.1:${localPort}/`)) return
    event.preventDefault()
    if (isExternalHttpUrl(url)) void shell.openExternal(url)
  })

  mainWindow = createdWindow
  openWindows.add(createdWindow)
  createdWindow.on('focus', () => {
    if (!createdWindow.isDestroyed()) mainWindow = createdWindow
  })
  createdWindow.on('show', () => {
    if (!createdWindow.isDestroyed()) mainWindow = createdWindow
  })
  createdWindow.on('closed', () => {
    openWindows.delete(createdWindow)
    if (mainWindow === createdWindow) mainWindow = lastActiveWindow()
  })

  if (process.env.WEXORA_DEV === '1') createdWindow.webContents.openDevTools({ mode: 'detach' })
}

function buildTray(): void {
  const small = path.join(ASSET_DIR, 'logo-16.png')
  const fallback = path.join(ASSET_DIR, 'logo.png')
  const iconPath = fs.existsSync(small) ? small : fallback
  const image = fs.existsSync(iconPath)
    ? (fs.existsSync(small)
        ? nativeImage.createFromPath(small)
        : nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }))
    : nativeImage.createEmpty()
  tray = new Tray(image)
  tray.setToolTip('Wexora')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 Wexora', click: () => showMainWindow() },
      {
        label: '检查更新',
        click: () => {
          showMainWindow()
          mainWindow?.webContents.send('wexora:open-settings', 'system')
          void checkForUpdates('menu')
        },
      },
      { label: `当前版本 v${app.getVersion()}`, enabled: false },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]),
  )
  tray.on('click', () => showMainWindow())
}

function showMainWindow(): void {
  const target = lastActiveWindow()
  if (!target || target.isDestroyed()) return
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
}

// --------------------------------------------------------------------------
// 渲染进程桥
// --------------------------------------------------------------------------
/** 更新启动页状态行（`index.html` 内联 splash 的 #wx-splash-status）。 */
function setSplashStatus(text: string): void {
  const source = `(() => { const e = document.getElementById('wx-splash-status'); if (e) e.textContent = ${JSON.stringify(text)} })()`
  for (const target of allOpenWindows()) {
    void target.webContents.executeJavaScript(source).catch(() => {
      /* 页面还没好，忽略 */
    })
  }
}

/** 后端就绪后通知渲染进程一次，让前端摘掉启动页。 */
function notifyBackendReady(): void {
  if (backendReadySent) return
  backendReadySent = true
  const info = {
    baseUrl: backendUrl,
    kind: backendKind,
    port: backendUrl ? Number(new URL(backendUrl).port) || 0 : 0,
    localPort,
    managed: serverProc !== null,
  }
  // U-8：后端就绪广播给全部窗口（此前只发最后一个窗口，其余窗口只能等 25s 兜底超时）。
  for (const target of allOpenWindows()) target.webContents.send('wexora:backend-ready', info)
}

/**
 * 后台解析后端并通知前端。
 *
 * 窗口不等后端：先建窗显示启动页，再把宿主拉起来。这样点击 exe 后
 * 几乎立刻有画面，宿主就绪后再由 `wexora:backend-ready` 切到主界面。
 */
async function resolveBackendWithNotify(): Promise<void> {
  if (backendResolving) return
  backendResolving = true
  clearStaleSettingsLock()
  setSplashStatus('正在连接宿主…')
  try {
    backendUrl = await resolveBackend()
    if (backendUrl === '') setSplashStatus('宿主不可用，已进入离线态')
  } catch (error) {
    warn(`后端解析失败：${String(error)}`)
    setSplashStatus('宿主启动失败，可重试')
  } finally {
    backendResolving = false
    backendResolved = true
    notifyBackendReady()
  }
  // 调试开关：后端就绪后再导航到宿主自己的页面（默认仍加载本地前端）。
  if (process.env.WEXORA_USE_DSH_WEB === '1' && backendKind === 'dsh-web' && backendUrl !== '') {
    mainWindow?.loadURL(backendUrl)
  }
}

/**
 * 用户可写状态（存 userData）。
 *
 * 不能放渲染进程的 localStorage：壳的静态服务端口每次启动都变，origin 跟着变，
 * localStorage 追不上，"首次运行"这类标记会每次都重新出现。
 */
interface WexoraState {
  onboardingSeen?: boolean
}

function stateFile(): string {
  return path.join(app.getPath('userData'), 'wexora-state.json')
}

function readState(): WexoraState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as WexoraState
  } catch {
    return {}
  }
}

function writeState(patch: WexoraState): void {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify({ ...readState(), ...patch }), 'utf8')
  } catch (error) {
    warn(`状态写入失败：${String(error)}`)
  }
}

/**
 * 只允许 http(s) 交给系统浏览器。
 *
 * `setWindowOpenHandler` / `will-navigate` 拿到的 URL 来自页面，可能是
 * `file:`（读本地文件）、`smb:` / `\\host\share`（把本机 NTLM 凭据送给远端）、
 * `javascript:` 等；这些一律 deny，不交给默认处理器。
 */
function isExternalHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 校验「在文件管理器里打开」的目标路径，返回规范化后的绝对路径或 null。
 *
 * 渲染进程传什么就打开什么本身就是本地攻击面：
 *   - UNC 路径（`\\host\share`）会让系统把本机 NTLM 凭据发给远端主机；
 *   - `file:` 之外的协议（`smb:`、`javascript:`、`http:` …）会被默认处理器
 *     当成别的东西执行；
 *   - 控制字符可以让路径在日志 / 终端里伪造显示。
 * 因此只接受本地绝对路径：拒绝 UNC、拒绝带协议前缀的写法、拒绝控制字符、
 * 拒绝相对路径（相对路径会被解析到主进程的 CWD，等于让渲染进程指定
 * 任意基准目录），最后用 `path.resolve` 规范化。
 *
 * 注意：技能目录由后端给出，位置可被 `WEXORA_SERVER_DATA` 改到任意磁盘
 * （默认 `~/.wexora-server/data` 或仓库内 `server/data`），所以这里不做
 * 「必须落在某个根目录内」的硬限制，否则「打开技能目录」会静默失效。
 */
function resolveOpenPath(target: unknown): string | null {
  if (typeof target !== 'string') return null
  const raw = target.trim()
  if (raw.length === 0 || raw.length > 4096) return null
  if (/[\u0000-\u001f]/.test(raw)) return null
  // UNC / 网络路径：`\\host\share`、`//host/share`、`\\?\UNC\host\share`。
  if (/^[\\/]{2}/.test(raw)) return null
  // 带协议前缀的写法（`file:`、`smb:`、`http:` …）；Windows 盘符 `C:\` 不算。
  if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) return null
  // 只接受绝对路径：相对路径会被解析到主进程 CWD，基准目录不可控。
  if (!path.isAbsolute(raw)) return null
  return path.resolve(raw)
}

function bindIpc(): void {
  // U-8：用 BrowserWindow.fromWebContents(event.sender) 定位来源窗口，避免作用到别的窗口。
  const sourceWindow = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(event.sender) ?? lastActiveWindow()
  ipcMain.on('wexora:minimize', (event) => sourceWindow(event)?.minimize())
  ipcMain.on('wexora:toggle-maximize', (event) => {
    const target = sourceWindow(event)
    if (!target || target.isDestroyed()) return
    if (target.isMaximized()) target.unmaximize()
    else target.maximize()
  })
  ipcMain.on('wexora:close', (event) => sourceWindow(event)?.close())
  ipcMain.handle('wexora:is-maximized', (event) => sourceWindow(event)?.isMaximized() ?? false)
  ipcMain.handle('wexora:server-info', () => ({
    baseUrl: backendUrl,
    kind: backendKind,
    resolved: backendResolved,
    port: backendUrl ? Number(new URL(backendUrl).port) || 0 : 0,
    localPort,
    managed: serverProc !== null,
    browserProxyPort: browserProxy?.port ?? 0,
  }))
  // 内置浏览器反向代理按需启动，不占用冷启动关键路径（仅打开内嵌浏览器时调用）。
  ipcMain.handle('wexora:ensure-browser-proxy', async () => {
    if (browserProxy === null) {
      try {
        browserProxy = await startBrowserProxy()
        log(`浏览器代理：http://127.0.0.1:${browserProxy.port}/`)
      } catch (error) {
        warn(`浏览器代理启动失败：${String(error)}`)
        return 0
      }
    }
    return browserProxy.port
  })
  // 内嵌浏览器局部批注：跨源 iframe 选取脚本执行与区域像素截图。
  registerBrowserControlIpc({ ipcMain, getWindow: () => mainWindow })
  // 启动失败时用户点「重试」：重跑一次后端解析并再次广播。
  ipcMain.on('wexora:retry-backend', () => {
    backendReadySent = false
    backendResolved = false
    if (serverProc && serverProc.exitCode !== null) serverProc = null
    void resolveBackendWithNotify()
  })
  // 顶部应用栏：「应用 / 编辑」菜单 + 命令（刷新 / 重启 / 打开设置）。
  ipcMain.handle('wexora:menu', (_event, name: 'application' | 'edit', x: number, y: number) => {
    popupMenu(name, x, y, mainWindow)
  })
  ipcMain.handle('wexora:command', (_event, command: string) => runShellCommand(command))
  // 主题（亮 / 暗 / 跟随系统）变化：渲染进程从 --wx-* 计算得出实色并回报，
  // 主进程据此同步窗口背景与 Windows caption 按钮色。
  ipcMain.on('wexora:theme-mode', (_event, mode: { background: string; foreground: string }) => {
    for (const target of allOpenWindows()) applyWindowTheme(target, mode)
  })
  // 首次运行引导弹框的「已看过」标记。
  ipcMain.handle('wexora:onboarding-seen', () => Boolean(readState().onboardingSeen))
  ipcMain.on('wexora:onboarding-seen-set', () => writeState({ onboardingSeen: true }))
  ipcMain.handle('wexora:onboarding-seen-reset', () => {
    writeState({ onboardingSeen: false })
  })
  // 原生选择器：文件夹（工作区选择 / 技能导入）与 ZIP（技能导入）。
  // 选中的路径交后端 RPC（`workspaces.create` / `skillDir.import*`）落盘，壳只负责选择。
  const pickDialog = async (options: Electron.OpenDialogOptions) => {
    const window: BrowserWindow | null = mainWindow
    const result = window === null || window === undefined || window.isDestroyed()
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(window, options)
    return { canceled: result.canceled, paths: result.filePaths }
  }
  ipcMain.handle('wexora:pick-directory', async (_event, payload?: unknown) => {
    const input = (payload ?? {}) as { title?: unknown; defaultPath?: unknown; multiSelections?: unknown }
    const options: Electron.OpenDialogOptions = {
      title: typeof input.title === 'string' && input.title.trim().length > 0 ? input.title : '选择文件夹',
      properties: input.multiSelections === true ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
    }
    if (typeof input.defaultPath === 'string' && input.defaultPath.length > 0) {
      options.defaultPath = input.defaultPath
    }
    return pickDialog(options)
  })
  ipcMain.handle('wexora:pick-zip', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '导入技能 ZIP',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'ZIP', extensions: ['zip'] }],
    }
    return pickDialog(options)
  })
  ipcMain.handle('wexora:open-path', async (_event, target: string) => {
    const allowed = resolveOpenPath(target)
    if (allowed === null) return false
    return (await shell.openPath(allowed)) === ''
  })

  // 系统通知由 ./notifications.ts 统一注册与投递（偏好持久化 / 免打扰 / 去重 / 点击深链）。
  ipcMain.handle('wexora:open-settings', (event, section?: unknown) => {
    const target = BrowserWindow.fromWebContents(event.sender) ?? lastActiveWindow()
    if (target !== null && !target.isDestroyed()) {
      target.webContents.send('wexora:open-settings', typeof section === 'string' ? section : undefined)
    }
  })

  // P3-10：开机自启。
  ipcMain.handle('wexora:login-item', () => app.getLoginItemSettings().openAtLogin === true)
  ipcMain.handle('wexora:login-item-set', (_event, enabled: unknown) => {
    const next = enabled === true
    app.setLoginItemSettings({ openAtLogin: next, openAsHidden: next })
    return next
  })

  // P3-9：版本更新。实现见 ./updater.ts（electron-updater + GitHub Releases），
  // IPC 在 initUpdater 里注册。

  // P3-11：多窗口。新窗口加载同一份前端；`?session=<id>` 让前端打开指定会话。
  ipcMain.handle('wexora:open-window', (_event, sessionId: unknown) => {
    const id = typeof sessionId === 'string' ? sessionId : ''
    createWindow(id)
    if (backendReadySent) {
      const latest = lastActiveWindow()
      if (latest !== null) {
        latest.webContents.send('wexora:backend-ready', {
          baseUrl: backendUrl,
          kind: backendKind,
          port: backendUrl ? Number(new URL(backendUrl).port) || 0 : 0,
          localPort,
          managed: serverProc !== null,
        })
      }
    }
    return { ok: true }
  })

  // P3-12：日志面板。读主进程日志的尾部（默认 400 行）。
  ipcMain.handle('wexora:logs', (_event, limit: unknown) => {
    const max = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(5_000, limit)) : 400
    const file = path.join(app.getPath('userData'), 'logs', 'main.log')
    try {
      const text = fs.readFileSync(file, 'utf8')
      const lines = text.split('\n')
      return { ok: true, path: file, lines: lines.slice(-max), total: lines.length }
    } catch (error) {
      return { ok: false, path: file, lines: [], total: 0, error: String(error) }
    }
  })
}

/** 执行顶部应用栏发来的命令。 */
function runShellCommand(command: string): void {
  if (command === 'reload') {
    if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.webContents.reload()
    return
  }
  if (command === 'restart') {
    app.relaunch()
    app.quit()
    return
  }
  if (command === 'check-update') {
    // 打开「系统」分区（更新 UI 在那里），并立即触发一次检查；
    // 结果经 wexora:update-state 推给前端。
    lastActiveWindow()?.webContents.send('wexora:open-settings', 'system')
    void checkForUpdates('menu')
    return
  }
  if (command === 'settings') {
    lastActiveWindow()?.webContents.send('wexora:open-settings')
    return
  }
}

setCommandBroadcaster(runShellCommand)

// --------------------------------------------------------------------------
// 生命周期
// --------------------------------------------------------------------------
/**
 * 确保 userData 可写，否则 Chromium 起不来（表现为启动后几秒内退出、
 * 窗口标题 Error）。某些受限环境（如把 Electron 进程限制在工作区内）会
 * 拒绝写默认的 `%APPDATA%\<app>`；此时按「环境变量 → exe 同目录 → 临时目录」
 * 依次回退，保证打包版仍能启动。
 */
function ensureWritableUserData(): void {
  const explicit = process.env.WEXORA_USER_DATA?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    app.setPath('userData', explicit)
  }
  const probe = (dir: string): boolean => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `.wexora-write-${process.pid}`)
      fs.writeFileSync(file, '1')
      fs.unlinkSync(file)
      return true
    } catch {
      return false
    }
  }
  const current = app.getPath('userData')
  if (probe(current)) return
  const fallbacks = [
    explicit !== undefined && explicit.length > 0 ? explicit : '',
    path.join(path.dirname(process.execPath), 'wexora-userData'),
    path.join(os.tmpdir(), 'wexora-userData'),
  ].filter((item) => item.length > 0)
  for (const dir of fallbacks) {
    if (probe(dir)) {
      app.setPath('userData', dir)
      log(`默认 userData 不可写（${current}），已回退到 ${dir}`)
      return
    }
  }
  warn(`没有可写的 userData 目录，应用可能无法启动（最后尝试：${current}）`)
}

ensureWritableUserData()
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => showMainWindow())
}

app.whenReady().then(async () => {
  markShellStartup('app:when-ready')
  log(
    `Wexora 启动：version=${app.getVersion()} packaged=${app.isPackaged ? '1' : '0'} ` +
    `execPath=${process.execPath}`,
  )
  bindIpc()
  // 后端解析与本地静态服务 / 建窗并行：让 ~700ms 的后端冷启动完全重叠在
  // 窗口创建时间里，用户看到启动页到主界面可用的总耗时显著缩短。
  void resolveBackendWithNotify()
  // Windows 的「应用 / 编辑」是页面上的按钮 + 主进程 popup，不用系统菜单栏。
  if (process.platform === 'win32') Menu.setApplicationMenu(null)
  // 先起本地服务并建窗：点击 exe 后立刻看到启动页，后端解析放后台并行。
  await startLocalServer()
  log(`本地界面：http://127.0.0.1:${localPort}/`)
  // 内置浏览器反向代理改为按需启动（wexora:ensure-browser-proxy）。
  // 开发态等 Vite 就绪再建窗：concurrently 是并行启动，Electron 往往比 Vite 快，
  // 直接 loadURL 会拿到 ERR_CONNECTION_REFUSED，窗口停在空白页。
  if (devUrl && !(await waitReachable(devUrl, 20_000))) {
    warn(`Vite 开发服务器 20s 内未就绪（${devUrl}），回退到本地 web/ 构建产物`)
    devUrl = ''
  }
  if (devUrl) log(`开发界面：${devUrl}`)
  createWindow()
  initNotifications({
    getWindows: () => allOpenWindows(),
    getPreferredWindow: () => lastActiveWindow(),
    iconPath: path.join(ASSET_DIR, fs.existsSync(path.join(ASSET_DIR, 'logo.png')) ? 'logo.png' : 'app.ico'),
    onAttentionCount: (count) => {
      tray?.setToolTip(count > 0 ? `Wexora（${count} 项待处理）` : 'Wexora')
      if (process.platform === 'darwin' || process.platform === 'linux') app.setBadgeCount(count)
    },
    log,
    warn,
  })
  setUpdateNotificationSender(sendNativeNotification)
  initUpdater(() => allOpenWindows(), { log, warn })
  buildTray()
  registerGlobalShortcuts()
  // 自动检查（启动 60s / 每 4h / 唤醒补查）统一由 initUpdater 内部调度，避免重复定时器并发检查。
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (cleaningUp) return
  cleaningUp = true
  markCleanExit()
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* 退出路径上失败无所谓 */
  }
  if (localServer) {
    try {
      localServer.close()
    } catch {
      /* 退出路径上失败无所谓 */
    }
    localServer = null
  }
  if (browserProxy !== null) {
    try {
      browserProxy.close()
    } catch {
      /* 退出路径上失败无所谓 */
    }
    browserProxy = null
  }
  // 按端口的回收是异步 spawn：先挂起退出，等它落地后再真正退出。
  event.preventDefault()
  const killDone = () => {
    if (quitScheduled) return
    quitScheduled = true
    app.quit()
  }
  killTree(serverProc, serverPort)
  serverProc = null
  setTimeout(killDone, 300)
})
