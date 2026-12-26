/**
 * 图片增强灯箱（P2-4）：
 *   1. 自绘灯箱（Markdown 内远程图片点击）：下载 / 复制图片 / 缩放 / ESC 关闭；
 *   2. 官方附件图片 `ImageLightbox` DOM 工具条注入：下载 / 复制图片 / 在新窗口查看。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'

interface LightboxPayload {
  src: string
  alt: string
}

interface LightboxBridge {
  current: LightboxPayload | null
  listeners: Set<() => void>
}

const BRIDGE_KEY = '__wexoraRichLightboxBridge'

function bridge(): LightboxBridge {
  const ref = window as unknown as Record<string, LightboxBridge | undefined>
  if (ref[BRIDGE_KEY] === undefined) ref[BRIDGE_KEY] = { current: null, listeners: new Set() }
  return ref[BRIDGE_KEY]!
}

export function openRichLightbox(payload: LightboxPayload): void {
  const b = bridge()
  b.current = payload
  for (const l of b.listeners) l()
}

function closeRichLightbox(): void {
  const b = bridge()
  b.current = null
  for (const l of b.listeners) l()
}

async function srcToBlob(src: string): Promise<Blob> {
  const res = await fetch(src)
  if (!res.ok) throw new Error(`图片读取失败（HTTP ${res.status}）`)
  return await res.blob()
}

function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return Promise.resolve(blob)
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth || img.width
      canvas.height = img.naturalHeight || img.height
      const ctx = canvas.getContext('2d')
      URL.revokeObjectURL(url)
      if (ctx === null) {
        reject(new Error('Canvas 不可用'))
        return
      }
      ctx.drawImage(img, 0, 0)
      canvas.toBlob((out) => (out !== null ? resolve(out) : reject(new Error('PNG 编码失败'))), 'image/png')
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片解码失败'))
    }
    img.src = url
  })
}

async function downloadImageSrc(src: string, alt: string): Promise<void> {
  const blob = await srcToBlob(src)
  const ext = blob.type.includes('png') ? 'png' : blob.type.includes('jpeg') ? 'jpg' : blob.type.includes('webp') ? 'webp' : blob.type.includes('gif') ? 'gif' : 'png'
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const clean = alt.trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)
  a.download = clean.toLowerCase().endsWith(`.${ext}`) || /\.[a-z0-9]{2,4}$/i.test(clean) ? clean || `image.${ext}` : `${clean || 'image'}.${ext}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

async function copyImageSrc(src: string): Promise<void> {
  if (navigator.clipboard?.write === undefined || typeof ClipboardItem === 'undefined') {
    throw new Error('当前环境不支持直接复制图片到剪贴板，请使用下载')
  }
  const blob = await srcToBlob(src)
  const png = await blobToPngBlob(blob)
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}

function RichImageLightbox(): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const [, setTick] = React.useState(0)
  const [scale, setScale] = React.useState(1)
  const [status, setStatus] = React.useState('')

  React.useEffect(() => {
    const b = bridge()
    const listener = (): void => {
      setScale(1)
      setStatus('')
      setTick((t) => t + 1)
    }
    b.listeners.add(listener)
    return () => {
      b.listeners.delete(listener)
    }
  }, [])

  const payload = bridge().current
  React.useEffect(() => {
    if (payload === null) return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeRichLightbox()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [payload])

  if (payload === null) return null

  return (
    <div className="wx-rich-lb" role="dialog" aria-modal="true" aria-label={tUi('imagePreview')}>
      <div className="wx-rich-lb-mask" onClick={() => closeRichLightbox()} />
      <img
        src={payload.src}
        alt={payload.alt}
        className="wx-rich-lb-img"
        style={{ transform: `scale(${scale})` }}
        onWheel={(e) => {
          e.preventDefault()
          setScale((s) => Math.min(4, Math.max(0.25, s + (e.deltaY < 0 ? 0.15 : -0.15))))
        }}
      />
      <div className="wx-rich-lb-bar" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={() => setScale((s) => Math.max(0.25, s - 0.25))}>{tUi('zoomOut')}</button>
        <button type="button" onClick={() => setScale(1)}>{Math.round(scale * 100)}%</button>
        <button type="button" onClick={() => setScale((s) => Math.min(4, s + 0.25))}>{tUi('zoomIn')}</button>
        <button
          type="button"
          onClick={() =>
            downloadImageSrc(payload.src, payload.alt).catch((e) => setStatus(String(e?.message ?? e)))
          }
        >
          {tUi('downloadImage')}</button>
        <button
          type="button"
          onClick={() =>
            copyImageSrc(payload.src).then(() => setStatus(translate(WEXORA_CHAT_NS, 'imageCopied'))).catch((e) => setStatus(String(e?.message ?? e)))
          }
        >
          {tUi('copyImage')}</button>
        <button type="button" onClick={() => closeRichLightbox()}>{tUi('close')}</button>
      </div>
      {status.length > 0 && <div className="wx-rich-lb-status">{status}</div>}
    </div>
  )
}

let mountedRoot: Root | null = null

/**
 * 启动全局灯箱增强：挂载自绘灯箱 host，并为官方 `ImageLightbox`
 * （body portal，class 后缀 `_backdrop` 内含 `_image`）注入工具条。
 */
export function startLightboxEnhancer(): () => void {
  if (mountedRoot === null) {
    const host = document.createElement('div')
    host.dataset.wxLightboxHost = '1'
    document.body.appendChild(host)
    const root = createRoot(host)
    root.render(<RichImageLightbox />)
    mountedRoot = root
  }

  const ensureBar = (backdrop: HTMLElement): void => {
    if (backdrop.querySelector('[data-wx-lb-bar]') !== null) return
    const bar = document.createElement('div')
    bar.className = 'wx-rich-lb-bar'
    bar.dataset.wxLbBar = '1'
    bar.innerHTML = [
      '<button type="button" data-act="download">下载图片</button>',
      '<button type="button" data-act="copy">复制图片</button>',
      '<button type="button" data-act="close">关闭</button>',
    ].join('')
    backdrop.appendChild(bar)
  }

  const scan = (): void => {
    // 官方 ImageLightbox CSS module 后缀为 _backdrop，其内部图片类名后缀为 _image。
    document.querySelectorAll<HTMLElement>('div[class$="_backdrop"]').forEach((el) => {
      if (el.querySelector('img[class$="_image"]') !== null) ensureBar(el)
    })
  }

  const onClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null
    const btn = target?.closest?.('button[data-act]') as HTMLButtonElement | null
    if (btn === null || btn === undefined) return
    const bar = btn.closest('[data-wx-lb-bar]')
    if (bar === null) return
    const backdrop = btn.closest('div[class$="_backdrop"]') as HTMLElement | null
    const img = backdrop?.querySelector('img[class$="_image"]') as HTMLImageElement | null
    if (backdrop === null || img === null) return
    event.preventDefault()
    event.stopPropagation()
    const src = img.currentSrc || img.src
    const alt = img.alt || 'image'
    const act = btn.dataset.act
    if (act === 'close') {
      // 触发官方关闭按钮点击以同步 React 状态。
      const closeBtn = backdrop.querySelector('button[class$="_close"]') as HTMLButtonElement | null
      closeBtn?.click()
      return
    }
    btn.disabled = true
    const job = act === 'download' ? downloadImageSrc(src, alt) : copyImageSrc(src)
    void job.catch((err) => {
      console.warn('[wexora] 灯箱操作失败：', err)
      // 失败后把错误短暂显示在按钮上
      const original = btn.textContent
      btn.textContent = '操作失败'
      window.setTimeout(() => {
        if (btn.isConnected) btn.textContent = original
      }, 2000)
    }).finally(() => {
      window.setTimeout(() => {
        btn.disabled = false
      }, 300)
    })
  }

  document.addEventListener('click', onClick, true)
  const observer = new MutationObserver(scan)
  observer.observe(document.body, { childList: true, subtree: true })
  scan()

  return () => {
    observer.disconnect()
    document.removeEventListener('click', onClick, true)
  }
}
