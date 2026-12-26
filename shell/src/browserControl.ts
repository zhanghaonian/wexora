/**
 * 内嵌浏览器批注的主进程能力（供 `shell/src/main.ts` 正式壳与验收脚本共用同一实现）。
 *
 * 为什么放在主进程：右栏内嵌网页是跨源（或 opaque `srcDoc`）iframe，渲染进程父页面
 * 因同源策略无法读写其 DOM；而 Electron 主进程的 `WebFrameMain.executeJavaScript`
 * 可以跨源进入该 iframe 执行「选择器高亮脚本」，再由 iframe 用 `postMessage` 把
 * 结构化元素信息回传父页面。截图则直接取合成器像素 `webContents.capturePage(rect)`，
 * 无需 PowerShell 截主屏、不受窗口位置 / DPI 缩放影响。
 *
 * 安全约束：
 *   - 只处理来自目标窗口自身渲染进程（`event.sender === win.webContents`）的 IPC；
 *   - `browserFrameEval` 只允许在目标窗口的**直接子 frame**（即内嵌 iframe）中执行，
 *     绝不向主应用顶层 frame 注入脚本（防误改主应用 DOM）；
 *   - `script` 长度与矩形尺寸做上限校验。
 */
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'

export interface RegionRect {
  x: number
  y: number
  width: number
  height: number
}

interface FrameLike {
  url: string
  parent: FrameLike | null
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>
}

interface WebContentsLike {
  capturePage: (rect: RegionRect) => Promise<{ toDataURL: () => string; getSize: () => { width: number; height: number } }>
  mainFrame: FrameLike & { framesInSubtree: FrameLike[] }
}

interface WindowLike {
  isDestroyed: () => boolean
  webContents: WebContentsLike & { id?: number }
}

/** 解析内嵌浏览器所在的直接子 frame（绝不返回主应用顶层 frame）。 */
export function resolveEmbeddedFrame(win: WindowLike, frameUrl?: string): FrameLike | null {
  const mainFrame = win.webContents.mainFrame
  const directChildren = mainFrame.framesInSubtree.filter(
    (frame) => frame !== mainFrame && frame.parent === mainFrame,
  )
  if (directChildren.length === 0) return null
  if (frameUrl !== undefined && frameUrl.length > 0) {
    const exact = directChildren.filter(
      (frame) => frame.url === frameUrl || frame.url.startsWith(frameUrl),
    )
    if (exact.length === 1) return exact[0]!
    if (frameUrl.startsWith('about:')) {
      const srcdoc = directChildren.filter((f) => f.url === 'about:srcdoc' || f.url.startsWith('about:srcdoc'))
      if (srcdoc.length === 1) return srcdoc[0]!
    }
  }
  // SPA pushState 导航后 frame.url 已变但 iframe.src 属性未变：只有一个直接子 frame 时直接取它。
  if (directChildren.length === 1) return directChildren[0]!
  // 多个直接子 frame（少见）：按 URL 相似前缀匹配最长者。
  if (frameUrl !== undefined && frameUrl.length > 0) {
    let best: FrameLike | null = null
    let bestScore = -1
    for (const frame of directChildren) {
      let score = 0
      const max = Math.min(frame.url.length, frameUrl.length)
      while (score < max && frame.url[score] === frameUrl[score]) score += 1
      if (score > bestScore) {
        bestScore = score
        best = frame
      }
    }
    return bestScore > 16 ? best : null
  }
  return null
}

export function registerBrowserControlIpc(deps: {
  ipcMain: Pick<IpcMain, 'handle'>
  getWindow: () => BrowserWindow | null
}): void {
  const { ipcMain, getWindow } = deps

  ipcMain.handle('wexora:browser-frame-eval', async (event: IpcMainInvokeEvent, payload?: unknown) => {
    const win = getWindow() as unknown as WindowLike | null
    if (win === null || win.isDestroyed()) return { ok: false, error: '窗口已关闭' }
    if (event.sender !== win.webContents) return { ok: false, error: '仅允许主窗口内嵌浏览器调用' }
    const record = (payload ?? {}) as { frameUrl?: unknown; script?: unknown }
    const script = typeof record.script === 'string' ? record.script : ''
    const frameUrl = typeof record.frameUrl === 'string' ? record.frameUrl : undefined
    if (script.trim().length === 0 || script.length > 64_000) {
      return { ok: false, error: 'script 为空或超长' }
    }
    const frame = resolveEmbeddedFrame(win, frameUrl)
    if (frame === null) return { ok: false, error: '未找到内嵌网页 frame（页面可能尚未加载完成）' }
    try {
      const result = await frame.executeJavaScript(script, true)
      return { ok: true, result: result === undefined ? null : result }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('wexora:capture-region', async (event: IpcMainInvokeEvent, payload?: unknown) => {
    const win = getWindow() as unknown as WindowLike | null
    if (win === null || win.isDestroyed()) return { ok: false, error: '窗口已关闭' }
    if (event.sender !== win.webContents) return { ok: false, error: '仅允许主窗口内嵌浏览器调用' }
    const raw = (payload ?? {}) as Partial<Record<keyof RegionRect, unknown>>
    const nums = [raw.x, raw.y, raw.width, raw.height].map((n) => Number(n))
    if (!nums.every((n) => Number.isFinite(n))) return { ok: false, error: '截图矩形参数非法' }
    const rect: RegionRect = {
      x: Math.round(nums[0]!),
      y: Math.round(nums[1]!),
      width: Math.round(nums[2]!),
      height: Math.round(nums[3]!),
    }
    if (rect.width < 2 || rect.height < 2 || rect.width > 10000 || rect.height > 10000) {
      return { ok: false, error: '截图区域过小或超出上限' }
    }
    try {
      const image = await win.webContents.capturePage(rect)
      return { ok: true, dataUrl: image.toDataURL(), size: image.getSize() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}
