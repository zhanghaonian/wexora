/**
 * 内嵌浏览器「静态文字直改」纯逻辑（类型、快照归一、入站消息守卫、落源码指令
 * 格式化、跨源注入脚本字符串生成），与 React 解耦便于单测。
 *
 * 安全与边界：
 * - 只改**纯文本叶子元素**（无 Element 子节点的标签）的 `textContent`，绝不破坏子 DOM 结构；
 * - 编辑期间 `preventDefault` 拦截点击，避免链接跳转 / 表单提交；
 * - 预览改动只存在于当前页面 DOM（刷新即还原），发给模型的指令明确要求落到源码 / i18n 词条。
 */

export interface TextEditEntry {
  selector: string
  tag: string
  originalText: string
  currentText: string
}

export type TextEditInboundEvent =
  | { kind: 'edits'; edits: TextEditEntry[] }
  | { kind: 'cancelled' }

const MAX_TEXT_EDITS = 50
const MAX_MARKDOWN_CHARS = 12_000

/** 把页面回传的未知结构收敛为合法的净变更列表（剔除未变化项，上限 50 条）。 */
export function normalizeTextEdits(input: unknown): TextEditEntry[] {
  if (!Array.isArray(input)) return []
  const out: TextEditEntry[] = []
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    if (typeof r.selector !== 'string' || typeof r.tag !== 'string') continue
    if (typeof r.originalText !== 'string' || typeof r.currentText !== 'string') continue
    if (r.currentText === r.originalText || r.currentText.trim().length === 0) continue
    out.push({
      selector: r.selector,
      tag: r.tag,
      originalText: r.originalText,
      currentText: r.currentText,
    })
    if (out.length >= MAX_TEXT_EDITS) break
  }
  return out
}

/** 严格校验 iframe `postMessage` 来源窗口与 token，拒绝伪造帧消息。 */
export function parseTextEditInboundEvent(
  eventSource: MessageEventSource | null,
  expectedSource: MessageEventSource | null | undefined,
  data: unknown,
  expectedToken: string,
): TextEditInboundEvent | null {
  if (expectedSource === null || expectedSource === undefined) return null
  if (eventSource !== expectedSource) return null
  if (expectedToken.length === 0) return null
  if (data === null || typeof data !== 'object') return null
  const msg = data as Record<string, unknown>
  if (msg.source !== 'wexora-text-edit' || msg.token !== expectedToken) return null
  if (msg.type === 'cancelled') return { kind: 'cancelled' }
  if (msg.type === 'edits') return { kind: 'edits', edits: normalizeTextEdits(msg.edits) }
  return null
}

/** 生成 CommonMark 安全的行内代码（含反引号时改用双反引号包裹）。 */
export function inlineCodeSafe(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.includes('`')) return `\`\` ${clean} \`\``
  return `\`${clean}\``
}

function clipText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** 把文案试改列表格式化为「落到源码 / i18n」的明确指令。 */
export function formatTextEditsMarkdown(
  edits: readonly TextEditEntry[],
  pageUrl: string,
  note: string,
): string {
  const items = normalizeTextEdits(edits)
  const lines: string[] = [
    '请把以下页面文案修改落到前端源码（改动目前只在浏览器预览 DOM 中临时生效，刷新即还原，请勿只改运行时 DOM）：',
    `- 页面地址：${pageUrl || '（未知地址）'}`,
    `- 共 ${items.length} 处文案需要修改：`,
    '',
  ]
  items.forEach((item, index) => {
    lines.push(`${index + 1}. 选择器：${inlineCodeSafe(item.selector)}（标签 \`${item.tag.replace(/[^a-zA-Z0-9-]/g, '')}\`）`)
    lines.push(`   - 原文案：${inlineCodeSafe(clipText(item.originalText, 300))}`)
    lines.push(`   - 新文案：${inlineCodeSafe(clipText(item.currentText, 300))}`)
  })
  if (note.trim().length > 0) lines.push('', `我的补充要求：${note.trim()}`)
  lines.push(
    '',
    '请在源码中定位这些文字（注意 i18n 多语言词条文件、常量或配置文件），按选择器确认是对应位置后替换为新文案；保持 DOM 结构和样式不变。若文案在多处复用，仅改目标位置。改完简要列出修改的文件。',
  )
  const full = lines.join('\n')
  return full.length > MAX_MARKDOWN_CHARS ? `${full.slice(0, MAX_MARKDOWN_CHARS)}\n（内容过长已截断）` : full
}

// ------------------------------------------------------------------ 注入脚本（自包含无闭包）

interface TextEditRecordInternal {
  selector: string
  tag: string
  originalText: string
  el: HTMLElement
}

function textEditBootstrap(token: string): unknown {
  interface WexoraTextEditWindow extends Window {
    __wxTextEditCleanup?: () => void
    __wxTextEditApi?: {
      getEdits: () => Array<{ selector: string; tag: string; originalText: string; currentText: string }>
      revertAll: () => Array<{ selector: string; tag: string; originalText: string; currentText: string }>
      release: () => void
      stop: () => void
    }
    __wxTextEditRecords?: Record<string, TextEditRecordInternal>
  }
  const W = window as unknown as WexoraTextEditWindow
  if (typeof W.__wxTextEditCleanup === 'function') {
    try {
      W.__wxTextEditCleanup()
    } catch {
      /* ignore */
    }
  }

  const records: Record<string, TextEditRecordInternal> = W.__wxTextEditRecords ?? {}
  W.__wxTextEditRecords = records

  const mounted: HTMLElement[] = []
  let hoverBox: HTMLElement | null = null
  let hoverLabel: HTMLElement | null = null
  let editorWrap: HTMLElement | null = null
  let raf = 0
  let lastX = 0
  let lastY = 0

  const mk = (tag: string, css: string): HTMLElement => {
    const el = document.createElement(tag)
    el.setAttribute('data-wx-textedit-node', '1')
    el.style.cssText = css
    document.documentElement.appendChild(el)
    mounted.push(el)
    return el
  }

  hoverBox = mk(
    'div',
    'position:fixed;left:-9999px;top:-9999px;border:2px solid #0d9488;background:rgba(13,148,136,0.10);pointer-events:none;z-index:2147483645;box-sizing:border-box;border-radius:3px;display:none;',
  )
  hoverLabel = mk(
    'div',
    'position:fixed;left:-9999px;top:-9999px;background:#0f766e;color:#fff;font:11px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:1px 7px;border-radius:5px;pointer-events:none;z-index:2147483646;white-space:nowrap;display:none;box-shadow:0 2px 8px rgba(0,0,0,.18);',
  )

  const markBoxes: HTMLElement[] = []
  let marksWrap: HTMLElement | null = mk('div', 'position:fixed;inset:0;pointer-events:none;z-index:2147483643;')

  const escapeIdent = (s: string): string => {
    const CSSObj = (window as unknown as { CSS?: { escape?: (x: string) => string } }).CSS
    if (CSSObj !== undefined && typeof CSSObj.escape === 'function') return CSSObj.escape(s)
    return s.replace(/[^A-Za-z0-9_-]/g, (c) => `\\${c}`)
  }

  const isUniqueId = (id: string): boolean => {
    if (id.length === 0) return false
    try {
      return document.querySelectorAll(`#${escapeIdent(id)}`).length === 1
    } catch {
      return false
    }
  }

  const selectorOf = (target: Element): string => {
    if (isUniqueId(target.id)) return `#${escapeIdent(target.id)}`
    const parts: string[] = []
    let cur: Element | null = target
    let hops = 0
    while (cur !== null && cur.tagName.toLowerCase() !== 'body' && cur.tagName.toLowerCase() !== 'html' && hops < 6) {
      const tag = cur.tagName.toLowerCase()
      if (isUniqueId(cur.id)) {
        parts.unshift(`#${escapeIdent(cur.id)}`)
        break
      }
      const parent: Element | null = cur.parentElement
      let seg = tag
      if (parent !== null) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
        if (sameTag.length > 1) seg = `${tag}:nth-of-type(${sameTag.indexOf(cur) + 1})`
      }
      parts.unshift(seg)
      cur = parent
      hops += 1
    }
    return parts.join(' > ') || target.tagName.toLowerCase()
  }

  const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'code', 'pre', 'input', 'textarea', 'select', 'option',
    'svg', 'canvas', 'video', 'audio', 'iframe', 'img', 'br', 'hr',
  ])

  /** 向上最多找 5 层，找到无 Element 子节点的纯文本叶子元素。 */
  const findEditableTarget = (start: Element | null): HTMLElement | null => {
    let cur: Element | null = start
    let hops = 0
    while (cur !== null && hops < 5) {
      const tag = cur.tagName.toLowerCase()
      if (tag === 'body' || tag === 'html') return null
      const he = cur as HTMLElement
      const ce = he.getAttribute && he.getAttribute('contenteditable')
      if (ce === 'true' || ce === '') return null
      if (!SKIP_TAGS.has(tag)) {
        const text = (cur.textContent || '').replace(/\s+/g, ' ').trim()
        if (cur.children.length === 0 && text.length > 0 && text.length <= 400) return he
      }
      cur = cur.parentElement
      hops += 1
    }
    return null
  }

  const snapshot = (): Array<{ selector: string; tag: string; originalText: string; currentText: string }> => {
    const out: Array<{ selector: string; tag: string; originalText: string; currentText: string }> = []
    for (const key of Object.keys(records)) {
      const r = records[key]
      if (r === undefined) continue
      if (r.el === null || !r.el.isConnected) continue
      const cur = r.el.textContent ?? ''
      if (cur !== r.originalText && cur.trim().length > 0) {
        out.push({ selector: r.selector, tag: r.tag, originalText: r.originalText, currentText: cur })
      }
    }
    return out.slice(0, 50)
  }

  const notify = (): void => {
    try {
      window.parent.postMessage({ source: 'wexora-text-edit', token, type: 'edits', edits: snapshot() }, '*')
    } catch {
      /* 父窗口可能已关闭 */
    }
  }

  const syncMarks = (): void => {
    const liveKeys: string[] = []
    for (const key of Object.keys(records)) {
      const r = records[key]
      if (r === undefined || r.el === null || !r.el.isConnected) continue
      const cur = r.el.textContent ?? ''
      if (cur === r.originalText) {
        delete records[key]
        continue
      }
      liveKeys.push(key)
    }
    if (marksWrap === null || !marksWrap.isConnected) return
    marksWrap.textContent = ''
    markBoxes.length = 0
    for (const key of liveKeys) {
      const r = records[key]
      if (r === undefined) continue
      const rect = r.el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      const box = document.createElement('div')
      box.setAttribute('data-wx-textedit-node', '1')
      box.style.cssText = `position:fixed;left:${rect.left - 3}px;top:${rect.top - 2}px;width:${rect.width + 6}px;height:${rect.height + 4}px;border:1.5px dashed #22a559;background:rgba(34,197,90,0.05);border-radius:3px;pointer-events:none;box-sizing:border-box;`
      marksWrap.appendChild(box)
      markBoxes.push(box)
    }
  }

  const closeEditor = (): void => {
    if (editorWrap !== null) {
      editorWrap.remove()
      const idx = mounted.indexOf(editorWrap)
      if (idx >= 0) mounted.splice(idx, 1)
      editorWrap = null
    }
  }

  const openEditor = (target: HTMLElement): void => {
    closeEditor()
    hideHover()
    const rect = target.getBoundingClientRect()
    const wrap = mk('div', 'position:fixed;z-index:2147483647;width:290px;background:#ffffff;border:1px solid #cfd3d6;border-radius:10px;box-shadow:0 8px 28px rgba(15,23,42,.22);padding:10px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;') as HTMLDivElement
    const h = document.createElement('div')
    h.style.cssText = 'font-size:11px;color:#61666b;margin-bottom:6px;'
    h.textContent = `修改文案 · ${target.tagName.toLowerCase()}`
    const textarea = document.createElement('textarea')
    textarea.style.cssText = 'width:100%;box-sizing:border-box;min-height:64px;max-height:180px;padding:6px 8px;font-size:13px;line-height:1.45;color:#1b1b1c;background:#f9fafb;border:1px solid #4176e6;border-radius:6px;outline:none;resize:vertical;font-family:inherit;'
    textarea.value = target.textContent ?? ''
    textarea.setAttribute('aria-label', '编辑文案')
    const foot = document.createElement('div')
    foot.style.cssText = 'display:flex;justify-content:flex-end;gap:6px;margin-top:8px;'
    const cBtn = document.createElement('button')
    cBtn.type = 'button'
    cBtn.textContent = '取消'
    cBtn.setAttribute('data-wx-cancel', '1')
    cBtn.style.cssText = 'padding:4px 10px;font-size:12px;border-radius:6px;border:1px solid #d0d3d6;background:#fff;color:#353638;cursor:pointer;'
    const sBtn = document.createElement('button')
    sBtn.type = 'button'
    sBtn.textContent = '保存'
    sBtn.setAttribute('data-wx-save', '1')
    sBtn.style.cssText = 'padding:4px 12px;font-size:12px;border-radius:6px;border:1px solid #4176e6;background:#4176e6;color:#fff;font-weight:600;cursor:pointer;'
    foot.appendChild(cBtn)
    foot.appendChild(sBtn)
    wrap.appendChild(h)
    wrap.appendChild(textarea)
    wrap.appendChild(foot)

    const left = Math.max(8, Math.min(window.innerWidth - 300, rect.left))
    let top = rect.bottom + 8
    if (top + 190 > window.innerHeight) top = Math.max(8, rect.top - 195)
    wrap.style.left = `${left}px`
    wrap.style.top = `${top}px`
    editorWrap = wrap

    const save = (): void => {
      const val = textarea.value
      if (val.trim().length === 0) return
      const selector = selectorOf(target)
      const prev = records[selector]
      records[selector] = {
        selector,
        tag: target.tagName.toLowerCase(),
        originalText: prev !== undefined ? prev.originalText : target.textContent ?? '',
        el: target,
      }
      target.textContent = val
      closeEditor()
      syncMarks()
      notify()
    }

    textarea.addEventListener('keydown', (ev: KeyboardEvent) => {
      ev.stopPropagation()
      if (ev.key === 'Escape') {
        ev.preventDefault()
        closeEditor()
      } else if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault()
        save()
      }
    })
    textarea.addEventListener('click', (ev) => ev.stopPropagation())
    wrap.addEventListener('mousedown', (ev) => ev.stopPropagation())
    wrap.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      const t = ev.target as HTMLElement | null
      if (t !== null && t.getAttribute('data-wx-save') === '1') save()
      else if (t !== null && t.getAttribute('data-wx-cancel') === '1') closeEditor()
    })
    textarea.focus()
    textarea.select()
  }

  const hideHover = (): void => {
    if (hoverBox !== null) hoverBox.style.display = 'none'
    if (hoverLabel !== null) hoverLabel.style.display = 'none'
  }

  const onMove = (ev: MouseEvent): void => {
    lastX = ev.clientX
    lastY = ev.clientY
    if (editorWrap !== null) return
    if (raf !== 0) return
    raf = window.requestAnimationFrame(() => {
      raf = 0
      if (hoverBox === null || hoverLabel === null) return
      const el = document.elementFromPoint(lastX, lastY)
      const target = findEditableTarget(el)
      if (target === null) {
        hideHover()
        return
      }
      const rect = target.getBoundingClientRect()
      hoverBox.style.left = `${rect.left - 2}px`
      hoverBox.style.top = `${rect.top - 2}px`
      hoverBox.style.width = `${rect.width + 4}px`
      hoverBox.style.height = `${rect.height + 4}px`
      hoverBox.style.display = 'block'
      hoverLabel.textContent = `点击改字 · ${target.tagName.toLowerCase()}`
      hoverLabel.style.left = `${Math.max(4, Math.min(window.innerWidth - 150, rect.left))}px`
      hoverLabel.style.top = `${rect.top > 30 ? rect.top - 25 : rect.bottom + 5}px`
      hoverLabel.style.display = 'block'
    })
  }

  const onClick = (ev: MouseEvent): void => {
    const el = ev.target as Element | null
    if (el !== null && el.closest('[data-wx-textedit-node]') !== null) return
    ev.preventDefault()
    ev.stopPropagation()
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
    const hit = document.elementFromPoint(ev.clientX, ev.clientY)
    const target = findEditableTarget(hit)
    if (target !== null) openEditor(target)
  }

  const onKey = (ev: KeyboardEvent): void => {
    if (editorWrap !== null) return
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      try {
        window.parent.postMessage({ source: 'wexora-text-edit', token, type: 'cancelled' }, '*')
      } catch {
        /* ignore */
      }
    }
  }

  const syncPositions = (): void => {
    if (editorWrap === null) syncMarks()
  }

  const cleanup = (): void => {
    document.removeEventListener('mousemove', onMove, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('scroll', syncPositions, true)
    window.removeEventListener('resize', syncPositions)
    if (raf !== 0) {
      window.cancelAnimationFrame(raf)
      raf = 0
    }
    closeEditor()
    for (const node of mounted) {
      try {
        node.remove()
      } catch {
        /* ignore */
      }
    }
    mounted.length = 0
    marksWrap = null
    try {
      delete W.__wxTextEditCleanup
    } catch {
      /* ignore */
    }
  }

  const revertAll = (): Array<{ selector: string; tag: string; originalText: string; currentText: string }> => {
    for (const key of Object.keys(records)) {
      const r = records[key]
      if (r !== undefined && r.el !== null && r.el.isConnected) {
        r.el.textContent = r.originalText
      }
      delete records[key]
    }
    syncMarks()
    notify()
    return snapshot()
  }

  const release = (): void => {
    for (const key of Object.keys(records)) delete records[key]
    try {
      delete W.__wxTextEditRecords
    } catch {
      /* ignore */
    }
    syncMarks()
    cleanup()
    try {
      delete W.__wxTextEditApi
    } catch {
      /* ignore */
    }
  }

  W.__wxTextEditApi = {
    getEdits: () => snapshot(),
    revertAll: () => revertAll(),
    release: () => release(),
    // stop 仅卸载事件监听与悬浮层，保留 __wxTextEditApi 与 __wxTextEditRecords：
    // 这样「完成直改」之后仍可走 revertAll（恢复原文）或 release（保留预览、清除跟踪）。
    stop: () => {
      cleanup()
    },
  }
  W.__wxTextEditCleanup = cleanup

  document.addEventListener('mousemove', onMove, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('scroll', syncPositions, true)
  window.addEventListener('resize', syncPositions)
  syncMarks()
  return { ok: true, token, edits: snapshot() }
}

export function buildTextEditStartScript(token: string): string {
  return `(${textEditBootstrap.toString()})(${JSON.stringify(token)})`
}

export function buildTextEditStopScript(): string {
  return `(function(){ try { if (window.__wxTextEditApi) { var edits = window.__wxTextEditApi.getEdits(); window.__wxTextEditApi.stop(); return { ok: true, edits: edits }; } } catch (e) {} return { ok: true, edits: [] }; })()`
}

export function buildTextEditRevertAllScript(): string {
  return `(function(){ try { if (window.__wxTextEditApi) return { ok: true, edits: window.__wxTextEditApi.revertAll() }; } catch (e) {} return { ok: true, edits: [] }; })()`
}

/** 保留当前预览 DOM 中的新文案，仅清除绿色标记与内部跟踪并退出编辑模式。 */
export function buildTextEditReleaseScript(): string {
  return `(function(){ try { if (window.__wxTextEditApi) { window.__wxTextEditApi.release(); return { ok: true }; } } catch (e) {} return { ok: true }; })()`
}
