/**
 * OCR（P7-07）。
 *
 * 调用系统 tesseract（如果已安装）：`tesseract <image> stdout -l chi_sim+eng`。
 * 未安装时返回明确错误，不假装识别成功。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'

export interface OcrResult {
  text: string
  available: boolean
  error?: string
}

export function runOcr(imagePath: string, timeoutMs = 60_000): Promise<OcrResult> {
  const target = String(imagePath ?? '')
  if (!fs.existsSync(target)) return Promise.resolve({ text: '', available: false, error: 'file not found' })
  return new Promise<OcrResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const proc = spawn('tesseract', [target, 'stdout', '-l', 'chi_sim+eng'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ text: stdout.trim(), available: error === undefined, ...(error === undefined ? {} : { error }) })
    }
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (error) => finish(`tesseract 不可用：${String(error)}`))
    proc.on('close', (code) => {
      if (code === 0) finish()
      else finish(`tesseract 退出码 ${code}：${stderr.slice(0, 300)}`)
    })
  })
}
