/**
 * 浏览器自动化（P7-09，最小版）。
 *
 * 目前只支持「用系统默认浏览器打开 URL」；真正的点击/填表需要 Playwright，
 * 不在零依赖范围内。
 */
import { spawn } from 'node:child_process'

export function openBrowser(url: string): { ok: boolean; error?: string } {
  const target = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: 'url must start with http:// or https://' }
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref()
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}
