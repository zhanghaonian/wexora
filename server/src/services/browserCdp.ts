/**
 * 浏览器自动化（P7-09）：Chrome / Edge CDP over `--remote-debugging-pipe`。
 *
 * 不依赖 Playwright / WebSocket：用 fd 3/4 的 `\0` 分隔 JSON 与浏览器通信。
 * 支持：打开 URL、点击坐标、输入文本、执行 JS、读取页面文本。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class BrowserCdp {
  private proc: ChildProcess | null = null
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private buffer = ''
  private sessionId: string | undefined

  static launch(): BrowserCdp | undefined {
    const candidates = [
      process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'] as string, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      process.env['PROGRAMFILES'] && path.join(process.env['PROGRAMFILES'] as string, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'] as string, 'Microsoft', 'Edge', 'User Data', 'MicrosoftEdge.exe'),
      process.env['PROGRAMFILES'] && path.join(process.env['PROGRAMFILES'] as string, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'] as string, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter((item): item is string => typeof item === 'string' && fs.existsSync(item))
    const executable = candidates[0]
    if (executable === undefined) return undefined
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-browser-'))
    const proc = spawn(executable, [
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      'about:blank',
    ], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    const client = new BrowserCdp()
    client.attach(proc)
    return client
  }

  private attach(proc: ChildProcess): void {
    this.proc = proc
    const reader = proc.stdio[4] as unknown as NodeJS.ReadableStream | null
    if (reader === null || reader === undefined) return
    reader.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      for (;;) {
        const index = this.buffer.indexOf('\0')
        if (index < 0) break
        const text = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (text.trim().length === 0) continue
        try {
          const message = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown }
          if (typeof message.id === 'number') {
            const pending = this.pending.get(message.id)
            if (pending === undefined) continue
            this.pending.delete(message.id)
            if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'CDP error'))
            else pending.resolve(message.result)
          }
        } catch {
          /* 忽略坏帧 */
        }
      }
    })
    proc.on('exit', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('browser exited'))
      this.pending.clear()
    })
  }

  private write(message: Record<string, unknown>): void {
    const writer = this.proc?.stdio[3] as unknown as NodeJS.WritableStream | null | undefined
    if (writer === null || writer === undefined) throw new Error('browser pipe closed')
    writer.write(`${JSON.stringify(message)}\0`)
  }

  async call(method: string, params: Record<string, unknown> = {}, useSession = true): Promise<unknown> {
    this.nextId += 1
    const id = this.nextId
    return await new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params, ...(useSession && this.sessionId !== undefined ? { sessionId: this.sessionId } : {}) })
    })
  }

  async start(): Promise<void> {
    const { targetInfos } = (await this.call('Target.getTargets', {}, false)) as { targetInfos?: Array<{ targetId: string; type: string }> }
    const page = (targetInfos ?? []).find((item) => item.type === 'page')
    if (page === undefined) throw new Error('no browser page target')
    const attached = (await this.call('Target.attachToTarget', { targetId: page.targetId, flatten: true }, false)) as { sessionId?: string }
    this.sessionId = attached.sessionId
    await this.call('Page.enable')
    await this.call('Runtime.enable')
  }

  async navigate(url: string): Promise<void> {
    await this.call('Page.navigate', { url })
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = (await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string }
    }
    if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.text ?? 'evaluation failed')
    return result.result?.value
  }

  async click(x: number, y: number): Promise<void> {
    await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }

  async typeText(text: string): Promise<void> {
    await this.call('Input.insertText', { text })
  }

  async pageText(): Promise<string> {
    const value = await this.evaluate('document.body ? document.body.innerText : ""')
    return typeof value === 'string' ? value : ''
  }

  close(): void {
    try {
      this.proc?.kill()
    } catch {
      /* ignore */
    }
    this.proc = null
  }
}

let shared: BrowserCdp | undefined

export async function withBrowser<T>(fn: (browser: BrowserCdp) => Promise<T>): Promise<T> {
  if (shared === undefined) {
    const launched = BrowserCdp.launch()
    if (launched === undefined) throw new Error('找不到 Chrome / Edge，无法启动浏览器自动化')
    shared = launched
    await shared.start()
  }
  return await fn(shared)
}

export function closeBrowser(): void {
  shared?.close()
  shared = undefined
}

export function browserProfileDir(): string {
  return path.join(os.tmpdir(), `wexora-browser-${randomUUID().slice(0, 8)}`)
}
