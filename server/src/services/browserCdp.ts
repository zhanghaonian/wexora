/**
 * 浏览器自动化：Chrome / Edge CDP over `--remote-debugging-pipe`。
 *
 * 不依赖 Playwright / Puppeteer：
 *   - fd 3 写入、fd 4 读取，`\0` 分帧；按 Buffer 拼接避免 UTF-8 跨包截断；
 *   - 多标签页（target/session 独立管理）、元素 ref / CSS 选择器 / 文本定位；
 *   - 点击、输入、填充、下拉选择、组合键、滚动、等待、上传、截图、导出 PDF；
 *   - 快照 ref 映射、控制台日志与下载记录、崩溃后自动重建实例。
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  method: string
}

export interface BrowserLaunchOptions {
  headless?: boolean
  width?: number
  height?: number
  profileDir?: string
  downloadDir?: string
  executablePath?: string
  /** 渲染专用：允许 file:// 页面读取本地相对资源。 */
  allowFileAccess?: boolean
}

interface DownloadRecord {
  guid: string
  url: string
  filename?: string
  state?: string
  at: number
}

interface BrowserSessionState {
  sessionId: string
  targetId: string
  refs: Map<string, string>
  consoleLogs: string[]
  inflight: number
  lastActivity: number
  downloads: DownloadRecord[]
}

export interface BrowserTabInfo {
  targetId: string
  sessionId: string
  url: string
  title: string
  active: boolean
}

export interface SnapshotElement {
  ref: string
  tag: string
  role: string
  text: string
  label?: string
  type?: string
  value?: string
  placeholder?: string
  x: number
  y: number
  width: number
  height: number
  disabled?: boolean
}

export interface SnapshotResult {
  url: string
  title: string
  viewport: { width: number; height: number; scrollX: number; scrollY: number }
  elements: SnapshotElement[]
  text: string
}

export interface ScreenshotOptions {
  format?: 'png' | 'jpeg'
  quality?: number
  fullPage?: boolean
  selector?: string
  ref?: string
  maxWidth?: number
}

const DEFAULT_CDP_TIMEOUT_MS = 30_000
const MAX_MESSAGE_BYTES = 128 * 1024 * 1024

function envAnyCase(name: string): string | undefined {
  if (process.env[name]) return process.env[name]
  const lower = name.toLowerCase()
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === lower && process.env[key]) return process.env[key]
  }
  return undefined
}

function executableFromCommand(command: string): string | undefined {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3_000,
    })
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0)
    if (first !== undefined && fs.existsSync(first)) return first
  } catch {
    /* 未找到 */
  }
  return undefined
}

function executableFromRegistry(appKey: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  for (const root of ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths']) {
    try {
      const out = execFileSync('reg.exe', ['query', `${root}\\${appKey}`, '/ve'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3_000,
      })
      const match = out.match(/REG_SZ\s+(.+\.exe)\s*$/im)
      const candidate = match?.[1]?.trim().replace(/^"|"$/g, '')
      if (candidate !== undefined && candidate.length > 0 && fs.existsSync(candidate)) return candidate
    } catch {
      /* 继续下一项 */
    }
  }
  return undefined
}

/** 查找本机可用 Chromium 内核浏览器（Edge / Chrome / Chromium / Brave）。 */
export function findBrowserExecutable(explicit?: string): string | undefined {
  const override = explicit?.trim() || process.env['WEXORA_BROWSER_EXECUTABLE']?.trim()
  if (override !== undefined && override.length > 0 && fs.existsSync(override)) return override

  const pf = envAnyCase('PROGRAMFILES') ?? 'C:\\Program Files'
  const pfx86 = envAnyCase('PROGRAMFILES(X86)') ?? 'C:\\Program Files (x86)'
  const localAppData = envAnyCase('LOCALAPPDATA') ?? path.join(os.homedir(), 'AppData', 'Local')
  const candidates = [
    path.join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ]
  for (const item of candidates) {
    if (fs.existsSync(item)) return item
  }
  for (const appKey of ['msedge.exe', 'chrome.exe', 'brave.exe']) {
    const fromReg = executableFromRegistry(appKey)
    if (fromReg !== undefined) return fromReg
  }
  for (const cmd of ['msedge', 'google-chrome', 'chromium', 'chrome', 'chromium-browser']) {
    const found = executableFromCommand(cmd)
    if (found !== undefined) return found
  }
  return undefined
}

function selectorEscape(value: string): string {
  return JSON.stringify(value)
}

/** 在页面内生成稳定 CSS 选择器的脚本片段。 */
const PAGE_HELPERS_JS = `
function __wxEsc(s) { return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1'); }
function __wxSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.id) return '#' + __wxEsc(el.id);
  for (const attr of ['data-testid', 'data-test', 'data-qa', 'name']) {
    const v = el.getAttribute && el.getAttribute(attr);
    if (v && String(v).length < 80) {
      const sel = el.tagName.toLowerCase() + '[' + attr + '=' + JSON.stringify(v) + ']';
      if (document.querySelectorAll(sel).length === 1) return sel;
    }
  }
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
    let part = cur.tagName.toLowerCase();
    const parent = cur.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
    }
    parts.unshift(part);
    const joined = parts.join(' > ');
    try { if (document.querySelectorAll(joined).length === 1) return joined; } catch {}
    cur = parent;
  }
  return 'html > ' + parts.join(' > ');
}
function __wxFindText(text, preferInteractive) {
  const needle = String(text || '').trim().toLowerCase();
  if (!needle) return null;
  const all = Array.from(document.querySelectorAll('a,button,[role="button"],[role="link"],input,select,textarea,summary,label,h1,h2,h3,h4,li,span,div,td,th'));
  const matches = all.filter(el => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const t = String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase();
    return t.includes(needle);
  });
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const ta = String(a.innerText || '').length, tb = String(b.innerText || '').length;
    return ta - tb;
  });
  const exact = matches.find(el => String(el.innerText || el.value || '').trim().toLowerCase() === needle);
  return exact || matches[0];
}
`

function keyDefinition(keyInput: string): { key: string; code: string; vk: number; text?: string } | null {
  const key = keyInput.trim()
  if (key.length === 0) return null
  const named: Record<string, [string, string, number]> = {
    enter: ['Enter', 'Enter', 13],
    return: ['Enter', 'Enter', 13],
    esc: ['Escape', 'Escape', 27],
    escape: ['Escape', 'Escape', 27],
    tab: ['Tab', 'Tab', 9],
    backspace: ['Backspace', 'Backspace', 8],
    delete: ['Delete', 'Delete', 46],
    del: ['Delete', 'Delete', 46],
    space: [' ', 'Space', 32],
    arrowup: ['ArrowUp', 'ArrowUp', 38],
    up: ['ArrowUp', 'ArrowUp', 38],
    arrowdown: ['ArrowDown', 'ArrowDown', 40],
    down: ['ArrowDown', 'ArrowDown', 40],
    arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
    left: ['ArrowLeft', 'ArrowLeft', 37],
    arrowright: ['ArrowRight', 'ArrowRight', 39],
    right: ['ArrowRight', 'ArrowRight', 39],
    home: ['Home', 'Home', 36],
    end: ['End', 'End', 35],
    pageup: ['PageUp', 'PageUp', 33],
    pagedown: ['PageDown', 'PageDown', 34],
    control: ['Control', 'ControlLeft', 17],
    ctrl: ['Control', 'ControlLeft', 17],
    alt: ['Alt', 'AltLeft', 18],
    shift: ['Shift', 'ShiftLeft', 16],
    meta: ['Meta', 'MetaLeft', 91],
    win: ['Meta', 'MetaLeft', 91],
  }
  const lower = key.toLowerCase()
  if (named[lower] !== undefined) {
    const [k, code, vk] = named[lower]
    return { key: k, code, vk }
  }
  const fn = /^f(\d{1,2})$/i.exec(key)
  if (fn !== null) {
    const n = Number(fn[1])
    if (n >= 1 && n <= 12) return { key: `F${n}`, code: `F${n}`, vk: 111 + n }
  }
  if (key.length === 1) {
    const upper = key.toUpperCase()
    const vk = /[A-Z0-9]/.test(upper) ? upper.charCodeAt(0) : 0
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : ''
    return { key, code, vk, text: key }
  }
  return { key, code: key, vk: 0 }
}

export class BrowserCdp {
  private proc: ChildProcess | null = null
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private buffer = Buffer.alloc(0)
  private sessionId: string | undefined
  private readonly sessions = new Map<string, BrowserSessionState>()
  private profileDir: string | undefined
  private ownsProfile = false
  private stderrTail = ''
  private closed = false
  private downloadDir: string | undefined

  readonly launchOptions: BrowserLaunchOptions

  constructor(launchOptions: BrowserLaunchOptions = {}) {
    this.launchOptions = launchOptions
    if (launchOptions.downloadDir !== undefined) this.downloadDir = path.resolve(launchOptions.downloadDir)
  }

  get isAlive(): boolean {
    return !this.closed && this.proc !== null && this.proc.exitCode === null && !this.proc.killed
  }

  static launch(options: BrowserLaunchOptions = {}): BrowserCdp | undefined {
    const executable = findBrowserExecutable(options.executablePath)
    if (executable === undefined) return undefined
    const width = Math.max(320, Math.min(3840, Math.round(options.width ?? 1440)))
    const height = Math.max(240, Math.min(2160, Math.round(options.height ?? 900)))
    const ownsProfile = options.profileDir === undefined
    const profile = options.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-browser-'))
    fs.mkdirSync(profile, { recursive: true })
    if (options.downloadDir !== undefined) fs.mkdirSync(options.downloadDir, { recursive: true })

    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,OptimizationHints',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      `--window-size=${width},${height}`,
      'about:blank',
    ]
    if (options.headless === true) args.splice(args.length - 1, 0, '--headless=new', '--hide-scrollbars')
    if (options.allowFileAccess === true) args.splice(args.length - 1, 0, '--allow-file-access-from-files')

    const proc = spawn(executable, args, {
      windowsHide: options.headless === true,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    })
    const client = new BrowserCdp(options)
    client.profileDir = profile
    client.ownsProfile = ownsProfile
    client.attach(proc)
    return client
  }

  private attach(proc: ChildProcess): void {
    this.proc = proc
    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4_000)
    })
    const reader = proc.stdio[4] as unknown as NodeJS.ReadableStream | null
    reader?.on('data', (chunk: Buffer) => {
      this.onPipeData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    proc.on('error', (error) => this.failAll(new Error(`浏览器进程错误：${error.message}`)))
    proc.on('exit', (code) => {
      this.closed = true
      this.proc = null
      const hint = this.stderrTail.trim().slice(-300)
      this.failAll(new Error(`浏览器已退出（code=${String(code)}）${hint ? `：${hint}` : ''}`))
    })
  }

  private onPipeData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > MAX_MESSAGE_BYTES) {
      this.failAll(new Error('CDP 单帧超过 128MB 上限'))
      return
    }
    for (;;) {
      const index = this.buffer.indexOf(0)
      if (index < 0) break
      const frame = this.buffer.subarray(0, index).toString('utf8')
      this.buffer = this.buffer.subarray(index + 1)
      if (frame.trim().length === 0) continue
      try {
        this.onMessage(JSON.parse(frame) as Record<string, unknown>)
      } catch {
        /* 忽略坏帧 */
      }
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const id = message.id
    if (typeof id === 'number') {
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      const error = message.error as { message?: string } | undefined
      if (error !== undefined) pending.reject(new Error(`${pending.method}: ${error.message ?? 'CDP error'}`))
      else pending.resolve(message.result)
      return
    }
    const method = typeof message.method === 'string' ? message.method : ''
    const params = (message.params ?? {}) as Record<string, unknown>
    const sid = typeof message.sessionId === 'string' ? message.sessionId : undefined
    const session = sid !== undefined ? this.sessions.get(sid) : undefined
    if (session !== undefined) {
      session.lastActivity = Date.now()
      if (method === 'Network.requestWillBeSent') session.inflight += 1
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        session.inflight = Math.max(0, session.inflight - 1)
      }
      if (method === 'Page.frameNavigated' || method === 'Page.loadEventFired') session.inflight = 0
      if (method === 'Runtime.consoleAPICalled') {
        const args = Array.isArray(params.args) ? (params.args as Array<Record<string, unknown>>) : []
        const line = args.map((a) => String(a.value ?? a.description ?? '')).join(' ').slice(0, 500)
        session.consoleLogs.push(`[${String(params.type ?? 'log')}] ${line}`)
        if (session.consoleLogs.length > 200) session.consoleLogs.shift()
      }
      if (method === 'Runtime.exceptionThrown') {
        const detail = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined
        session.consoleLogs.push(`[exception] ${detail?.exception?.description ?? detail?.text ?? 'error'}`.slice(0, 500))
        if (session.consoleLogs.length > 200) session.consoleLogs.shift()
      }
      if (method === 'Page.downloadWillBegin' || method === 'Browser.downloadWillBegin') {
        session.downloads.push({
          guid: String(params.guid ?? randomUUID()),
          url: String(params.url ?? ''),
          filename: typeof params.suggestedFilename === 'string' ? params.suggestedFilename : undefined,
          state: 'started',
          at: Date.now(),
        })
      }
      if (method === 'Page.downloadProgress' || method === 'Browser.downloadProgress') {
        const record = session.downloads.find((item) => item.guid === params.guid)
        if (record !== undefined) record.state = String(params.state ?? record.state)
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private write(message: Record<string, unknown>): void {
    const writer = this.proc?.stdio[3] as unknown as NodeJS.WritableStream | null | undefined
    if (writer === null || writer === undefined || this.proc === null) throw new Error('浏览器连接已关闭')
    writer.write(`${JSON.stringify(message)}\0`)
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    useSession = true,
    options?: { sessionId?: string; timeoutMs?: number },
  ): Promise<unknown> {
    if (!this.isAlive) throw new Error('浏览器未运行或已关闭')
    this.nextId += 1
    const id = this.nextId
    const timeoutMs = options?.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS
    const sid = options?.sessionId ?? (useSession ? this.sessionId : undefined)
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时（${timeoutMs}ms）：${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.write({ id, method, params, ...(sid !== undefined ? { sessionId: sid } : {}) })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async setupSession(sessionId: string, targetId: string): Promise<BrowserSessionState> {
    this.sessions.set(sessionId, {
      sessionId,
      targetId,
      refs: new Map(),
      consoleLogs: [],
      inflight: 0,
      lastActivity: Date.now(),
      downloads: [],
    })
    for (const domain of ['Page.enable', 'Runtime.enable', 'DOM.enable', 'Network.enable']) {
      await this.call(domain, {}, true, { sessionId })
    }
    if (this.downloadDir !== undefined) {
      await this.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: this.downloadDir }, true, {
        sessionId,
      }).catch(() => undefined)
    }
    return this.sessions.get(sessionId) as BrowserSessionState
  }

  async start(): Promise<void> {
    const { targetInfos } = (await this.call('Target.getTargets', {}, false)) as {
      targetInfos?: Array<{ targetId: string; type: string }>
    }
    const page = (targetInfos ?? []).find((item) => item.type === 'page')
    if (page === undefined) throw new Error('no browser page target')
    const attached = (await this.call('Target.attachToTarget', { targetId: page.targetId, flatten: true }, false)) as {
      sessionId?: string
    }
    if (attached.sessionId === undefined) throw new Error('attachToTarget returned no sessionId')
    this.sessionId = attached.sessionId
    await this.setupSession(attached.sessionId, page.targetId)
    if (this.downloadDir !== undefined) {
      await this.call(
        'Browser.setDownloadBehavior',
        { behavior: 'allow', downloadPath: this.downloadDir, eventsEnabled: true },
        false,
      ).catch(() => undefined)
    }
    await this.applyViewport(this.sessionId)
  }

  private async applyViewport(sessionId: string): Promise<void> {
    const width = this.launchOptions.width
    const height = this.launchOptions.height
    if (this.launchOptions.headless === true && width !== undefined && height !== undefined) {
      await this.call(
        'Emulation.setDeviceMetricsOverride',
        { width, height, deviceScaleFactor: 1, mobile: false },
        true,
        { sessionId },
      ).catch(() => undefined)
    }
  }

  private stateFor(sessionId?: string): BrowserSessionState {
    const id = sessionId ?? this.sessionId
    const state = id !== undefined ? this.sessions.get(id) : undefined
    if (state === undefined) throw new Error('浏览器会话不存在，请重新 open')
    return state
  }

  private async ensureAttached(targetId: string): Promise<BrowserSessionState> {
    for (const state of this.sessions.values()) {
      if (state.targetId === targetId) return state
    }
    const attached = (await this.call('Target.attachToTarget', { targetId, flatten: true }, false)) as {
      sessionId?: string
    }
    if (attached.sessionId === undefined) throw new Error('无法附加到目标标签页')
    return await this.setupSession(attached.sessionId, targetId)
  }

  async tabs(): Promise<BrowserTabInfo[]> {
    const { targetInfos } = (await this.call('Target.getTargets', {}, false)) as {
      targetInfos?: Array<{ targetId: string; type: string; url?: string; title?: string }>
    }
    const pages = (targetInfos ?? []).filter((item) => item.type === 'page')
    const out: BrowserTabInfo[] = []
    for (const page of pages) {
      const state = await this.ensureAttached(page.targetId)
      let url = page.url ?? ''
      let title = page.title ?? ''
      try {
        const info = await this.evaluate<{ url: string; title: string }>('({ url: location.href, title: document.title })', state.sessionId)
        if (info !== null && typeof info === 'object') {
          url = info.url
          title = info.title
        }
      } catch {
        /* 页面跳转中，用 target 缓存信息 */
      }
      out.push({ targetId: page.targetId, sessionId: state.sessionId, url, title, active: state.sessionId === this.sessionId })
    }
    return out
  }

  async newTab(url = 'about:blank'): Promise<BrowserTabInfo> {
    const created = (await this.call('Target.createTarget', { url: 'about:blank' }, false)) as { targetId?: string }
    if (created.targetId === undefined) throw new Error('新建标签页失败')
    const state = await this.ensureAttached(created.targetId)
    this.sessionId = state.sessionId
    await this.applyViewport(state.sessionId)
    if (url !== 'about:blank') await this.navigate(url)
    return { targetId: created.targetId, sessionId: state.sessionId, url, title: '', active: true }
  }

  async switchTab(ref: { targetId?: string; index?: number }): Promise<BrowserTabInfo> {
    const tabs = await this.tabs()
    const tab =
      ref.targetId !== undefined
        ? tabs.find((item) => item.targetId === ref.targetId)
        : ref.index !== undefined
          ? tabs[Math.trunc(ref.index)]
          : undefined
    if (tab === undefined) throw new Error('找不到指定标签页（targetId / index 不匹配）')
    await this.call('Target.activateTarget', { targetId: tab.targetId }, false)
    this.sessionId = tab.sessionId
    return { ...tab, active: true }
  }

  async closeTab(ref?: { targetId?: string; index?: number }): Promise<{ closed: boolean; remaining: number }> {
    const tabs = await this.tabs()
    const target =
      ref?.targetId !== undefined
        ? tabs.find((item) => item.targetId === ref.targetId)
        : ref?.index !== undefined
          ? tabs[Math.trunc(ref.index)]
          : tabs.find((item) => item.active) ?? tabs[0]
    if (target === undefined) return { closed: false, remaining: tabs.length }
    await this.call('Target.closeTarget', { targetId: target.targetId }, false)
    this.sessions.delete(target.sessionId)
    const remaining = tabs.filter((item) => item.targetId !== target.targetId)
    if (this.sessionId === target.sessionId) {
      const next = remaining[0]
      if (next !== undefined) {
        await this.call('Target.activateTarget', { targetId: next.targetId }, false)
        this.sessionId = next.sessionId
      } else {
        const created = await this.newTab()
        this.sessionId = created.sessionId
      }
    }
    return { closed: true, remaining: Math.max(1, remaining.length) }
  }

  async navigate(url: string, options?: { timeoutMs?: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<void> {
    if (this.sessionId === undefined) throw new Error('浏览器尚未启动')
    await this.navigateOn(this.sessionId, url, options)
  }

  private async navigateOn(
    sessionId: string,
    url: string,
    options?: { timeoutMs?: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' },
  ): Promise<void> {
    const timeoutMs = Math.max(1_000, Math.min(60_000, options?.timeoutMs ?? 25_000))
    await this.call('Page.navigate', { url }, true, { sessionId, timeoutMs })
    await this.waitForReady(sessionId, options?.waitUntil ?? 'load', timeoutMs)
  }

  private async waitForReady(
    sessionId: string,
    waitUntil: 'load' | 'domcontentloaded' | 'networkidle',
    timeoutMs: number,
  ): Promise<void> {
    const state = this.stateFor(sessionId)
    const startedAt = Date.now()
    let quietSince: number | undefined
    while (Date.now() - startedAt < timeoutMs) {
      const readyState = await this.evaluate<string>('document.readyState', sessionId).catch(() => 'loading')
      const readyOk = waitUntil === 'domcontentloaded' ? readyState === 'interactive' || readyState === 'complete' : readyState === 'complete'
      if (readyOk && state.inflight === 0) {
        if (waitUntil !== 'networkidle') return
        quietSince ??= Date.now()
        if (Date.now() - quietSince >= 400) return
      } else {
        quietSince = undefined
      }
      await sleep(120)
    }
    // 超时后仍允许返回当前页面（SPA 长连接页面 load 已完成但轮询请求未结束）。
    const readyState = await this.evaluate<string>('document.readyState', sessionId).catch(() => '')
    if (readyState === 'complete' || readyState === 'interactive') return
    throw new Error(`页面加载超时（${timeoutMs}ms）`)
  }

  async evaluate<T = unknown>(expression: string, sessionId?: string): Promise<T> {
    const result = (await this.call(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      true,
      { sessionId },
    )) as {
      result?: { value?: unknown; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluation failed')
    }
    return result.result?.value as T
  }

  async click(x: number, y: number, options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }): Promise<void> {
    const button = options?.button ?? 'left'
    const clickCount = options?.clickCount ?? 1
    await this.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount })
    await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount })
  }

  async typeText(text: string, sessionId?: string): Promise<void> {
    await this.call('Input.insertText', { text }, true, { sessionId })
  }

  async pageText(selector?: string, sessionId?: string): Promise<string> {
    const expression = selector !== undefined && selector.trim() !== ''
      ? `(() => { const el = document.querySelector(${selectorEscape(selector)}); return el ? (el.innerText || el.textContent || '') : ''; })()`
      : 'document.body ? (document.body.innerText || "") : ""'
    const value = await this.evaluate<unknown>(expression, sessionId)
    return typeof value === 'string' ? value : ''
  }

  async html(selector?: string, sessionId?: string): Promise<string> {
    const expression = selector !== undefined && selector.trim() !== ''
      ? `(() => { const el = document.querySelector(${selectorEscape(selector)}); return el ? el.outerHTML : ''; })()`
      : 'document.documentElement ? document.documentElement.outerHTML : ""'
    const value = await this.evaluate<unknown>(expression, sessionId)
    return typeof value === 'string' ? value : ''
  }

  async snapshot(options?: { selector?: string; maxItems?: number; maxTextChars?: number }): Promise<SnapshotResult> {
    const maxItems = Math.max(10, Math.min(300, Math.round(options?.maxItems ?? 120)))
    const maxTextChars = Math.max(1_000, Math.min(60_000, Math.round(options?.maxTextChars ?? 20_000)))
    const rootExpr = options?.selector !== undefined && options.selector.trim() !== ''
      ? `document.querySelector(${selectorEscape(options.selector)})`
      : 'document'
    const raw = await this.evaluate<{ url: string; title: string; viewport: SnapshotResult['viewport']; items: Array<Omit<SnapshotElement, 'ref'>>; pageText: string }>(
      `(() => {
        ${PAGE_HELPERS_JS}
        const root = ${rootExpr};
        if (!root) return { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollX: scrollX, scrollY: scrollY }, items: [], pageText: '' };
        const candidates = root.querySelectorAll('a,button,input,select,textarea,summary,label,[role],[onclick],[tabindex],h1,h2,h3,[contenteditable="true"]');
        const items = [];
        for (const el of candidates) {
          if (items.length >= ${maxItems}) break;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 1 || rect.height <= 1) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? 'input' : tag);
          const type = el.getAttribute('type') || undefined;
          const label = el.getAttribute('aria-label') || (el.labels && el.labels[0] ? el.labels[0].innerText : '') || undefined;
          const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
          const value = type === 'password' ? (el.value ? '***' : '') : (tag === 'input' || tag === 'textarea' || tag === 'select' ? String(el.value || '').slice(0, 120) : undefined);
          const placeholder = el.getAttribute('placeholder') || undefined;
          items.push({ tag, role, text, ...(label ? { label: String(label).slice(0, 100) } : {}), ...(type ? { type } : {}), ...(value !== undefined ? { value } : {}), ...(placeholder ? { placeholder } : {}), x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height), ...((el.disabled || el.getAttribute('aria-disabled') === 'true') ? { disabled: true } : {}), __selector: __wxSelector(el) });
        }
        return { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) }, items, pageText: String(document.body ? document.body.innerText : '').slice(0, ${maxTextChars}) };
      })()`,
    )
    const state = this.stateFor()
    state.refs.clear()
    const elements: SnapshotElement[] = []
    for (const [index, item] of raw.items.entries()) {
      const ref = `e${index + 1}`
      const selector = (item as unknown as { __selector?: string }).__selector
      if (typeof selector === 'string' && selector.length > 0) state.refs.set(ref, selector)
      const { ...rest } = item as Omit<SnapshotElement, 'ref'> & { __selector?: string }
      delete (rest as Record<string, unknown>).__selector
      elements.push({ ref, ...rest })
    }
    return { url: raw.url, title: raw.title, viewport: raw.viewport, elements, text: raw.pageText }
  }

  private async selectorForTarget(target: { ref?: string; selector?: string; text?: string }): Promise<string> {
    if (target.ref !== undefined && target.ref.trim() !== '') {
      const selector = this.stateFor().refs.get(target.ref.trim())
      if (selector === undefined) throw new Error(`元素引用 ${target.ref} 不存在或已过期，请先执行 snapshot 获取最新引用`)
      return selector
    }
    if (target.selector !== undefined && target.selector.trim() !== '') return target.selector.trim()
    if (target.text !== undefined && target.text.trim() !== '') {
      const selector = await this.evaluate<string | null>(
        `(() => { ${PAGE_HELPERS_JS} const el = __wxFindText(${selectorEscape(target.text)}); return el ? __wxSelector(el) : null; })()`,
      )
      if (selector === null || selector === '') throw new Error(`找不到包含文本「${target.text}」的可见元素`)
      return selector
    }
    throw new Error('需要 ref / selector / text 之一来定位元素')
  }

  async elementRect(selector: string): Promise<{ x: number; y: number; width: number; height: number }> {
    const rect = await this.evaluate<{ x: number; y: number; width: number; height: number } | null>(
      `(() => { const el = document.querySelector(${selectorEscape(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`,
    )
    if (rect === null) throw new Error(`选择器未匹配到元素：${selector}`)
    return rect
  }

  async clickTarget(target: { ref?: string; selector?: string; text?: string; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; doubleClick?: boolean }): Promise<{ x: number; y: number }> {
    if (target.ref !== undefined || target.selector !== undefined || target.text !== undefined) {
      const selector = await this.selectorForTarget(target)
      const rect = await this.elementRect(selector)
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      await this.click(x, y, { ...(target.button === undefined ? {} : { button: target.button }), ...(target.doubleClick === true ? { clickCount: 2 } : {}) })
      return { x: Math.round(x), y: Math.round(y) }
    }
    const x = Number(target.x)
    const y = Number(target.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click 需要 ref / selector / text 或有效坐标 x, y')
    await this.click(x, y, { ...(target.button === undefined ? {} : { button: target.button }), ...(target.doubleClick === true ? { clickCount: 2 } : {}) })
    return { x, y }
  }

  async fill(target: { ref?: string; selector?: string; text?: string; value: string; clear?: boolean; pressEnter?: boolean }): Promise<void> {
    const selector = await this.selectorForTarget(target)
    const value = target.value
    const status = await this.evaluate<'ok' | 'missing' | 'not-editable'>(
      `(() => {
        const el = document.querySelector(${selectorEscape(selector)});
        if (!el) return 'missing';
        const tag = el.tagName;
        if (tag === 'SELECT') return 'not-editable';
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.focus();
        if (el.isContentEditable) {
          el.innerText = ${selectorEscape(value)};
        } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && desc.set) desc.set.call(el, ${selectorEscape(value)}); else el.value = ${selectorEscape(value)};
        } else {
          return 'not-editable';
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      })()`,
    )
    if (status === 'missing') throw new Error(`fill 未找到元素：${selector}`)
    if (status !== 'ok') throw new Error(`目标元素不可文本编辑（非 input/textarea/contenteditable，下拉框请用 select）：${selector}`)
    if (target.pressEnter === true) await this.press('Enter')
  }

  async selectOption(target: { ref?: string; selector?: string; value: string }): Promise<void> {
    const selector = await this.selectorForTarget(target)
    const ok = await this.evaluate<boolean>(
      `(() => {
        const el = document.querySelector(${selectorEscape(selector)});
        if (!el || el.tagName !== 'SELECT') return false;
        const options = Array.from(el.options);
        const found = options.find(o => o.value === ${selectorEscape(target.value)} || o.label.trim() === ${selectorEscape(target.value)} || o.text.trim() === ${selectorEscape(target.value)});
        if (!found) return false;
        el.value = found.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    )
    if (!ok) throw new Error(`select 失败：未找到下拉框或选项 ${target.value}`)
  }

  async press(keyInput: string): Promise<void> {
    const parts = keyInput.split('+').map((part) => part.trim()).filter((part) => part.length > 0)
    if (parts.length === 0) throw new Error('press 的 key 不能为空')
    let modifiers = 0
    while (parts.length > 1) {
      const mod = parts.shift()!.toLowerCase()
      if (mod === 'alt') modifiers |= 1
      else if (mod === 'control' || mod === 'ctrl') modifiers |= 2
      else if (mod === 'meta' || mod === 'cmd' || mod === 'win') modifiers |= 4
      else if (mod === 'shift') modifiers |= 8
      else throw new Error(`不支持的修饰键：${mod}`)
    }
    const key = parts[0] ?? ''
    const def = keyDefinition(key)
    if (def === null) throw new Error(`不支持的按键：${key}`)
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers }
    const text = (modifiers & (2 | 4)) === 0 ? def.text : undefined
    await this.call('Input.dispatchKeyEvent', { type: text !== undefined ? 'keyDown' : 'rawKeyDown', ...base, ...(text !== undefined ? { text } : {}) })
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  async scroll(options?: { deltaY?: number; deltaX?: number; selector?: string; ref?: string; toBottom?: boolean }): Promise<void> {
    if (options?.ref !== undefined || options?.selector !== undefined) {
      const selector = await this.selectorForTarget({ ...(options.ref === undefined ? {} : { ref: options.ref }), ...(options.selector === undefined ? {} : { selector: options.selector }) })
      await this.evaluate(`(() => { const el = document.querySelector(${selectorEscape(selector)}); if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' }); })()`)
      return
    }
    if (options?.toBottom === true) {
      await this.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
      return
    }
    await this.call('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 400,
      y: 400,
      deltaX: options?.deltaX ?? 0,
      deltaY: options?.deltaY ?? 600,
    })
  }

  async waitFor(options: { selector?: string; text?: string; urlContains?: string; ms?: number; timeoutMs?: number }): Promise<{ matched: boolean }> {
    const timeoutMs = Math.max(200, Math.min(60_000, options.timeoutMs ?? 10_000))
    const hasCondition =
      (options.selector !== undefined && options.selector.trim() !== '') ||
      (options.text !== undefined && options.text.trim() !== '') ||
      (options.urlContains !== undefined && options.urlContains.trim() !== '')
    if (!hasCondition) {
      await sleep(Math.max(0, Math.min(30_000, options.ms ?? 500)))
      return { matched: true }
    }
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      const matched = await this.evaluate<boolean>(
        `(() => {
          ${PAGE_HELPERS_JS}
          const selOk = ${options.selector !== undefined ? `!!document.querySelector(${selectorEscape(options.selector)})` : 'true'};
          const textOk = ${options.text !== undefined ? `!!__wxFindText(${selectorEscape(options.text)}) || document.body.innerText.includes(${selectorEscape(options.text)})` : 'true'};
          const urlOk = ${options.urlContains !== undefined ? `location.href.includes(${selectorEscape(options.urlContains)})` : 'true'};
          return selOk && textOk && urlOk;
        })()`,
      ).catch(() => false)
      if (matched) return { matched: true }
      await sleep(200)
    }
    return { matched: false }
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<{ data: string; mimeType: string; width: number; height: number }> {
    const format = options.format === 'jpeg' ? 'jpeg' : 'png'
    const params: Record<string, unknown> = {
      format,
      ...(format === 'jpeg' ? { quality: Math.max(10, Math.min(100, Math.round(options.quality ?? 80))) } : {}),
      captureBeyondViewport: true,
      fromSurface: true,
    }
    if (options.ref !== undefined || options.selector !== undefined) {
      const selector = await this.selectorForTarget({ ...(options.ref === undefined ? {} : { ref: options.ref }), ...(options.selector === undefined ? {} : { selector: options.selector }) })
      const clip = await this.evaluate<{ x: number; y: number; width: number; height: number }>(
        `(() => { const el = document.querySelector(${selectorEscape(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`,
      )
      if (clip === null || clip.width <= 0 || clip.height <= 0) throw new Error('元素截图失败：元素不可见或不存在')
      params.clip = { ...clip, scale: 1 }
    } else if (options.fullPage === true) {
      const metrics = (await this.call('Page.getLayoutMetrics')) as {
        cssContentSize?: { width: number; height: number }
        contentSize?: { width: number; height: number }
      }
      const size = metrics.cssContentSize ?? metrics.contentSize
      if (size !== undefined) {
        params.clip = { x: 0, y: 0, width: Math.min(12000, size.width), height: Math.min(12000, size.height), scale: 1 }
      }
    }
    const result = (await this.call('Page.captureScreenshot', params, true, { timeoutMs: 60_000 })) as { data?: string }
    if (result.data === undefined || result.data.length === 0) throw new Error('CDP 截图返回空数据')
    return {
      data: result.data,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      width: 0,
      height: 0,
    }
  }

  async printPdf(options: {
    landscape?: boolean
    printBackground?: boolean
    paperWidthIn?: number
    paperHeightIn?: number
    preferCssPageSize?: boolean
    marginIn?: number
  } = {}): Promise<Buffer> {
    const margin = Math.max(0, Math.min(2, options.marginIn ?? 0))
    const result = (await this.call(
      'Page.printToPDF',
      {
        landscape: options.landscape === true,
        printBackground: options.printBackground !== false,
        preferCSSPageSize: options.preferCssPageSize !== false,
        paperWidth: options.paperWidthIn ?? 8.27,
        paperHeight: options.paperHeightIn ?? 11.69,
        marginTop: margin,
        marginBottom: margin,
        marginLeft: margin,
        marginRight: margin,
        transferMode: 'ReturnAsBase64',
      },
      true,
      { timeoutMs: 60_000 },
    )) as { data?: string }
    if (result.data === undefined) throw new Error('导出 PDF 未返回数据')
    return Buffer.from(result.data, 'base64')
  }

  async uploadFiles(target: { ref?: string; selector?: string }, files: string[]): Promise<void> {
    const selector = await this.selectorForTarget(target)
    const doc = (await this.call('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } }
    const nodeId = doc.root?.nodeId
    if (nodeId === undefined) throw new Error('DOM.getDocument 未返回 root nodeId')
    const found = (await this.call('DOM.querySelector', { nodeId, selector })) as { nodeId?: number }
    if (found.nodeId === undefined || found.nodeId === 0) throw new Error(`文件输入框不存在：${selector}`)
    await this.call('DOM.setFileInputFiles', { files, nodeId: found.nodeId })
  }

  async historyGo(direction: 'back' | 'forward'): Promise<void> {
    const history = (await this.call('Page.getNavigationHistory')) as {
      currentIndex?: number
      entries?: Array<{ id: number }>
    }
    const index = history.currentIndex ?? 0
    const entries = history.entries ?? []
    const next = direction === 'back' ? entries[index - 1] : entries[index + 1]
    if (next !== undefined) await this.call('Page.navigateToHistoryEntry', { entryId: next.id })
  }

  async reload(): Promise<void> {
    await this.call('Page.reload', { ignoreCache: false })
    await this.waitForReady(this.stateFor().sessionId, 'load', 20_000)
  }

  consoleLogs(clear = false): string[] {
    const state = this.stateFor()
    const logs = [...state.consoleLogs]
    if (clear) state.consoleLogs = []
    return logs
  }

  downloads(): DownloadRecord[] {
    return [...this.stateFor().downloads]
  }

  close(): void {
    const proc = this.proc
    this.proc = null
    this.closed = true
    this.failAll(new Error('浏览器已关闭'))
    if (proc !== null) {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      if (process.platform === 'win32' && proc.pid !== undefined) {
        const pid = proc.pid
        const timer = setTimeout(() => {
          try {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
          } catch {
            /* ignore */
          }
        }, 2_000)
        timer.unref()
      }
    }
    if (this.ownsProfile && this.profileDir !== undefined) {
      const profile = this.profileDir
      const timer = setTimeout(() => {
        try {
          fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2 })
        } catch {
          /* 临时目录稍后由系统清理 */
        }
      }, 3_000)
      timer.unref()
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let shared: BrowserCdp | undefined
let sharedHeadless: BrowserCdp | undefined

export interface WithBrowserOptions extends BrowserLaunchOptions {
  /** 使用独立的 headless 渲染实例，不抢占可见的自动化浏览器标签页。 */
  render?: boolean
}

export async function withBrowser<T>(fn: (browser: BrowserCdp) => Promise<T>, options: WithBrowserOptions = {}): Promise<T> {
  const slot = options.render === true ? 'render' : 'shared'
  let current = slot === 'render' ? sharedHeadless : shared
  const opts: BrowserLaunchOptions = {
    ...options,
    ...(slot === 'render' ? { headless: true, allowFileAccess: options.allowFileAccess !== false } : {}),
  }
  if (current === undefined || !current.isAlive) {
    const launched = BrowserCdp.launch(opts)
    if (launched === undefined) {
      throw new Error('找不到可用的 Chrome / Edge / Chromium。可通过环境变量 WEXORA_BROWSER_EXECUTABLE 指定浏览器可执行文件路径')
    }
    try {
      await launched.start()
    } catch (error) {
      launched.close()
      throw error
    }
    current = launched
    if (slot === 'render') sharedHeadless = launched
    else shared = launched
  }
  return await fn(current)
}

export function closeBrowser(): void {
  shared?.close()
  shared = undefined
  sharedHeadless?.close()
  sharedHeadless = undefined
}

export function closeRenderBrowser(): void {
  sharedHeadless?.close()
  sharedHeadless = undefined
}

export function browserProfileDir(): string {
  return path.join(os.tmpdir(), `wexora-browser-${randomUUID().slice(0, 8)}`)
}
