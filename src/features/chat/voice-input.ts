/**
 * 语音输入（P7-08，浏览器 Web Speech API）。
 *
 * 在右下角放一个麦克风按钮：点击开始识别，把结果插到当前 textarea。
 * 只在支持 SpeechRecognition 的浏览器里显示；不支持时静默跳过。
 */
import type { Context } from '@deepseek-ai/cordis'

export const inject = ['connection'] as const

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike

function getCtor(): SpeechRecognitionCtor | undefined {
  const global = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return global.SpeechRecognition ?? global.webkitSpeechRecognition
}

function activeTextArea(): HTMLTextAreaElement | undefined {
  const element = document.activeElement
  return element instanceof HTMLTextAreaElement ? element : undefined
}

function insert(text: string): void {
  const textarea = activeTextArea()
  if (textarea === undefined || text.length === 0) return
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  textarea.value = `${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`
  textarea.selectionStart = textarea.selectionEnd = start + text.length
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

export function apply(ctx: Context): void {
  const Ctor = getCtor()
  if (Ctor === undefined) return
  const button = document.createElement('button')
  button.type = 'button'
  button.title = '语音输入'
  button.textContent = '🎤'
  button.style.cssText = [
    'position:fixed',
    'right:18px',
    'bottom:18px',
    'z-index:9999',
    'width:38px',
    'height:38px',
    'border-radius:999px',
    'border:1px solid var(--wx-border-l2)',
    'background:var(--wx-bg-layer-1)',
    'cursor:pointer',
    'font-size:16px',
  ].join(';')
  document.body.appendChild(button)

  const recognition = new Ctor()
  recognition.lang = 'zh-CN'
  recognition.continuous = false
  recognition.interimResults = false
  let listening = false
  recognition.onresult = (event) => {
    let text = ''
    for (let index = 0; index < event.results.length; index += 1) {
      text += event.results[index]?.[0]?.transcript ?? ''
    }
    insert(text)
  }
  recognition.onerror = () => {
    listening = false
    button.style.background = 'var(--wx-bg-layer-1)'
  }
  recognition.onend = () => {
    listening = false
    button.style.background = 'var(--wx-bg-layer-1)'
  }
  button.addEventListener('click', () => {
    if (listening) {
      recognition.stop()
      return
    }
    listening = true
    button.style.background = 'var(--wx-state-business-primary)'
    recognition.start()
  })

  ctx.effect(() => {
    button.remove()
  }, 'wexora voice input')
}
