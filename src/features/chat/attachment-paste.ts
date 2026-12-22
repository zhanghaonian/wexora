/**
 * 粘贴图片到输入框（P7-03）。
 *
 * 监听 window paste：剪贴板里有图片时，先调 `session.attachment` 落盘，
 * 再把 `attachment://<id>` 插到当前 textarea 的光标处。服务端 `session.prompt`
 * 会把标记换成真正的图片内容。
 */
import type { Context } from '@deepseek-ai/cordis'

export const inject = ['connection', 'sessions'] as const

interface ConnectionLike {
  rpc?: {
    call(channel: string, endpoint: string, payload: unknown): Promise<unknown>
  }
}

interface SessionsLike {
  list?: { getSnapshot(): { current?: string } }
}

function activeTextArea(): HTMLTextAreaElement | undefined {
  const element = document.activeElement
  if (element instanceof HTMLTextAreaElement) return element
  return undefined
}

function insertAtCursor(textarea: HTMLTextAreaElement, text: string): void {
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  const value = textarea.value
  textarea.value = `${value.slice(0, start)}${text}${value.slice(end)}`
  textarea.selectionStart = textarea.selectionEnd = start + text.length
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as unknown as ConnectionLike | undefined
  const sessions = ctx.get('sessions') as unknown as SessionsLike | undefined
  if (connection?.rpc === undefined) return

  const onPaste = (event: ClipboardEvent): void => {
    const textarea = activeTextArea()
    if (textarea === undefined) return
    const items = event.clipboardData?.items
    if (items === undefined) return
    const imageItem = [...items].find((item) => item.kind === 'file' && item.type.startsWith('image/'))
    if (imageItem === undefined) return
    const file = imageItem.getAsFile()
    if (file === null) return
    event.preventDefault()
    const sessionId = sessions?.list?.getSnapshot().current
    if (sessionId === undefined) return
    void (async () => {
      try {
        const data = await readFile(file)
        const response = (await connection.rpc!.call('/api', 'session.attachment', {
          sessionId,
          name: file.name || 'pasted-image.png',
          mimeType: file.type || 'image/png',
          data,
        })) as { ok?: boolean; value?: { attachmentId?: string } }
        const attachmentId = response?.value?.attachmentId
        if (attachmentId === undefined) return
        insertAtCursor(textarea, `attachment://${attachmentId}`)
      } catch (error) {
        console.warn('[wexora] 粘贴图片失败：', error)
      }
    })()
  }

  window.addEventListener('paste', onPaste)
  ctx.effect(
    () => () => window.removeEventListener('paste', onPaste),
    'wexora attachment paste',
  )
}
