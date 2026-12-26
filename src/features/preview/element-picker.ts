/**
 * 内嵌浏览器局部批注纯逻辑（元素信息类型、框选矩形计算、批注文案格式化、
 * 跨源注入脚本字符串生成与 `postMessage` 回执守卫），与 React 解耦便于单测。
 */

export interface PickedElementInfo {
  selector: string
  tag: string
  id: string
  classes: string[]
  text: string
  html: string
  styles: Record<string, string>
  rect: { x: number; y: number; width: number; height: number }
  pageUrl: string
  pageTitle: string
}

export interface RectBox {
  x: number
  y: number
  width: number
  height: number
}

/** 任意方向拖动都得到有效矩形，并夹紧到容器边界内。 */
export function normalizeCropRect(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  boundsWidth: number,
  boundsHeight: number,
): RectBox {
  const x1 = Math.max(0, Math.min(boundsWidth, Math.min(startX, currentX)))
  const y1 = Math.max(0, Math.min(boundsHeight, Math.min(startY, currentY)))
  const x2 = Math.max(0, Math.min(boundsWidth, Math.max(startX, currentX)))
  const y2 = Math.max(0, Math.min(boundsHeight, Math.max(startY, currentY)))
  return {
    x: Math.round(x1),
    y: Math.round(y1),
    width: Math.max(0, Math.round(x2 - x1)),
    height: Math.max(0, Math.round(y2 - y1)),
  }
}

/** 长 HTML 片段保留首尾（便于模型同时看到开标签属性与闭合结构），中间省略。 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (maxChars < 20) return text.slice(0, maxChars)
  if (text.length <= maxChars) return text
  const head = Math.floor((maxChars - 1) * 0.7)
  const tail = maxChars - 1 - head
  return `${text.slice(0, head)}…${text.slice(-tail)}`
}

function formatStyles(styles: Record<string, string>): string {
  return Object.entries(styles)
    .slice(0, 8)
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ')
}

export function formatElementFeedbackMarkdown(
  items: readonly PickedElementInfo[],
  pageUrl: string,
  note: string,
): string {
  const lines: string[] = [
    '请根据以下页面元素批注修改前端代码（指哪改哪）：',
    `- 页面地址：${pageUrl || '（未知地址）'}`,
    `- 共批注 ${items.length} 个元素：`,
  ]
  items.forEach((item, index) => {
    const cls = item.classes.length > 0 ? `.${item.classes.slice(0, 4).join('.')}` : ''
    lines.push(`${index + 1}. 选择器：\`${item.selector}\`（\`${item.tag}${cls}\`）`)
    if (item.text.length > 0) lines.push(`   - 可见文本：${item.text.slice(0, 160)}`)
    lines.push(`   - 尺寸/位置：宽 ${item.rect.width}px × 高 ${item.rect.height}px`)
    const styleLine = formatStyles(item.styles)
    if (styleLine.length > 0) lines.push(`   - 关键计算样式：${styleLine}`)
    if (item.html.trim().length > 0) lines.push(`   - 代码片段：\`${truncateMiddle(item.html.replace(/\s+/g, ' ').trim(), 380).replace(/`/g, '\\`')}\``)
  })
  if (note.trim().length > 0) lines.push('', `我的修改要求：${note.trim()}`)
  else lines.push('', '我的修改要求：（请在输入框补充具体要怎么改，再发送）')
  lines.push('', '请定位对应的前端组件与样式文件做最小修改，不要改动无关代码，改完简要列出修改文件。')
  const full = lines.join('\n')
  return full.length > 12_000 ? `${full.slice(0, 12_000)}\n（内容过长已截断）` : full
}

export function formatRegionFeedbackMarkdown(
  pageUrl: string,
  width: number,
  height: number,
  note: string,
  strokeCount = 0,
): string {
  const lines = [
    '请根据截图批注修改页面对应位置（截图见附件）：',
    `- 页面地址：${pageUrl || '（未知地址）'}`,
    `- 截图区域：${Math.round(width)} × ${Math.round(height)} px（红/框选区域）`,
  ]
  if (strokeCount > 0) {
    lines.push(`- 涂鸦标注：附件截图上已绘制画笔/箭头/方框标记（共 ${strokeCount} 笔），请优先关注标记指向与圈出的元素位置。`)
  }
  lines.push(

    `- 我的修改要求：${note.trim().length > 0 ? note.trim() : '（请在输入框补充具体要怎么改，再发送）'}`,
    '',
    '请先在截图中确认我指的位置对应哪个 UI 元素，再定位到对应源码文件做最小修改；改完简要列出修改文件。',
  )
  return lines.join('\n')
}

export type PickerInboundEvent =
  | { kind: 'element'; element: PickedElementInfo }
  | { kind: 'cancelled' }

/** 严格校验 iframe `postMessage` 来源窗口与 token，拒绝其它窗口 / 伪造帧消息。 */
export function parsePickerInboundEvent(
  eventSource: MessageEventSource | null,
  expectedSource: MessageEventSource | null | undefined,
  data: unknown,
  expectedToken: string,
): PickerInboundEvent | null {
  if (expectedSource === null || expectedSource === undefined) return null
  if (eventSource !== expectedSource) return null
  if (data === null || typeof data !== 'object') return null
  const msg = data as Record<string, unknown>
  if (msg.source !== 'wexora-element-picker' || msg.token !== expectedToken) return null
  if (msg.type === 'cancelled') return { kind: 'cancelled' }
  if (msg.type === 'element' && msg.element !== null && typeof msg.element === 'object') {
    const el = msg.element as Record<string, unknown>
    if (typeof el.selector !== 'string' || typeof el.tag !== 'string') return null
    const rect = (el.rect ?? {}) as Record<string, unknown>
    return {
      kind: 'element',
      element: {
        selector: el.selector,
        tag: el.tag,
        id: typeof el.id === 'string' ? el.id : '',
        classes: Array.isArray(el.classes) ? el.classes.map(String).slice(0, 10) : [],
        text: typeof el.text === 'string' ? el.text : '',
        html: typeof el.html === 'string' ? el.html : '',
        styles: el.styles !== null && typeof el.styles === 'object' ? (el.styles as Record<string, string>) : {},
        rect: {
          x: Number(rect.x ?? 0),
          y: Number(rect.y ?? 0),
          width: Number(rect.width ?? 0),
          height: Number(rect.height ?? 0),
        },
        pageUrl: typeof el.pageUrl === 'string' ? el.pageUrl : '',
        pageTitle: typeof el.pageTitle === 'string' ? el.pageTitle : '',
      },
    }
  }
  return null
}

// ------------------------------------------------------------------ 注入脚本（自包含无闭包）

function pickerBootstrap(token: string): unknown {
  const W = window as unknown as {
    __wxPickerCleanup?: () => void
    __wxPickerCommand?: (cmd: string) => void
  }
  if (typeof W.__wxPickerCleanup === 'function') {
    try {
      W.__wxPickerCleanup()
    } catch {
      /* ignore */
    }
  }

  const selected: Array<{ el: Element; box: HTMLElement; label: HTMLElement }> = []
  const mounted: HTMLElement[] = []
  let hoverBox: HTMLElement | null = null
  let hoverLabel: HTMLElement | null = null
  let raf = 0
  let lastX = 0
  let lastY = 0

  const mk = (css: string): HTMLElement => {
    const div = document.createElement('div')
    div.setAttribute('data-wx-picker-node', '1')
    div.style.cssText = css
    document.documentElement.appendChild(div)
    mounted.push(div)
    return div
  }

  hoverBox = mk(
    'position:fixed;left:-9999px;top:-9999px;border:2px solid #4176e6;background:rgba(65,118,230,0.10);pointer-events:none;z-index:2147483646;box-sizing:border-box;border-radius:2px;',
  )
  hoverLabel = mk(
    'position:fixed;left:-9999px;top:-9999px;background:#245bdb;color:#fff;font:11px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:1px 7px;border-radius:5px;pointer-events:none;z-index:2147483647;white-space:nowrap;max-width:420px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,.2);',
  )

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

  const placeBox = (box: HTMLElement, rect: DOMRect, label?: HTMLElement, labelText?: string): void => {
    box.style.left = `${rect.left - 2}px`
    box.style.top = `${rect.top - 2}px`
    box.style.width = `${rect.width + 4}px`
    box.style.height = `${rect.height + 4}px`
    box.style.display = rect.width > 0 || rect.height > 0 ? 'block' : 'none'
    if (label !== undefined && labelText !== undefined) {
      label.textContent = labelText
      label.style.left = `${Math.max(4, rect.left)}px`
      label.style.top = `${rect.top > 30 ? rect.top - 25 : rect.bottom + 5}px`
      label.style.display = 'block'
    }
  }

  const syncPositions = (): void => {
    for (const item of selected) {
      const r = item.el.getBoundingClientRect()
      placeBox(item.box, r)
      item.label.style.left = `${Math.max(4, r.left)}px`
      item.label.style.top = `${Math.max(4, r.top + 3)}px`
    }
  }

  const hideHover = (): void => {
    if (hoverBox !== null) hoverBox.style.display = 'none'
    if (hoverLabel !== null) hoverLabel.style.display = 'none'
  }

  const describe = (target: Element) => {
    const r = target.getBoundingClientRect()
    const styleNames = [
      'color', 'background-color', 'font-size', 'font-weight', 'line-height',
      'padding', 'margin', 'border-radius', 'display', 'text-align',
    ]
    const styles: Record<string, string> = {}
    try {
      const cs = window.getComputedStyle(target)
      for (const name of styleNames) styles[name] = cs.getPropertyValue(name)
    } catch {
      /* ignore */
    }
    const rawText = ((target as HTMLElement).innerText ?? target.textContent ?? '').replace(/\s+/g, ' ').trim()
    return {
      selector: selectorOf(target),
      tag: target.tagName.toLowerCase(),
      id: target.id || '',
      classes: typeof target.className === 'string' ? target.className.trim().split(/\s+/).filter(Boolean).slice(0, 8) : [],
      text: rawText.slice(0, 220),
      html: target.outerHTML.replace(/\s+/g, ' ').slice(0, 1200),
      styles,
      rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      pageUrl: window.location.href,
      pageTitle: document.title,
    }
  }

  const onMove = (ev: MouseEvent): void => {
    lastX = ev.clientX
    lastY = ev.clientY
    if (raf !== 0) return
    raf = window.requestAnimationFrame(() => {
      raf = 0
      const el = document.elementFromPoint(lastX, lastY)
      if (el === null || el.closest('[data-wx-picker-node]') !== null || hoverBox === null || hoverLabel === null) {
        hideHover()
        return
      }
      const cls = el.classList.length > 0 ? `.${Array.from(el.classList).slice(0, 2).join('.')}` : ''
      const idPart = el.id ? `#${el.id}` : ''
      const r = el.getBoundingClientRect()
      placeBox(hoverBox, r, hoverLabel, `${el.tagName.toLowerCase()}${idPart}${cls} · ${Math.round(r.width)}×${Math.round(r.height)}`)
    })
  }

  const onClick = (ev: MouseEvent): void => {
    ev.preventDefault()
    ev.stopPropagation()
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
    const el = document.elementFromPoint(ev.clientX, ev.clientY)
    if (el === null || el.closest('[data-wx-picker-node]') !== null) return
    const info = describe(el)
    const box = mk(
      'position:fixed;border:2px solid #22a559;background:rgba(34,197,94,0.08);pointer-events:none;z-index:2147483644;box-sizing:border-box;',
    )
    const label = mk(
      'position:fixed;background:#22a559;color:#fff;font:600 11px/18px sans-serif;padding:0 6px;border-radius:4px;pointer-events:none;z-index:2147483647;',
    )
    selected.push({ el, box, label })
    label.textContent = String(selected.length)
    placeBox(box, el.getBoundingClientRect())
    label.style.left = `${Math.max(4, info.rect.x)}px`
    label.style.top = `${Math.max(4, info.rect.y + 3)}px`
    if (raf !== 0) {
      window.cancelAnimationFrame(raf)
      raf = 0
    }
    hideHover()
    try {
      window.parent.postMessage({ source: 'wexora-element-picker', token, type: 'element', element: info }, '*')
    } catch {
      /* 父页面已关闭 */
    }
  }

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      try {
        window.parent.postMessage({ source: 'wexora-element-picker', token, type: 'cancelled' }, '*')
      } catch {
        /* ignore */
      }
    }
  }

  const onLeave = (): void => hideHover()

  const cleanup = (): void => {
    document.removeEventListener('mousemove', onMove, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKey, true)
    document.removeEventListener('mouseleave', onLeave, true)
    window.removeEventListener('scroll', syncPositions, true)
    window.removeEventListener('resize', syncPositions)
    if (raf !== 0) window.cancelAnimationFrame(raf)
    for (const node of mounted) node.remove()
    mounted.length = 0
    selected.length = 0
    try {
      delete W.__wxPickerCleanup
      delete W.__wxPickerCommand
    } catch {
      /* ignore */
    }
  }

  W.__wxPickerCleanup = cleanup
  W.__wxPickerCommand = (cmd: string) => {
    if (cmd === 'stop') cleanup()
  }

  document.addEventListener('mousemove', onMove, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKey, true)
  document.addEventListener('mouseleave', onLeave, true)
  window.addEventListener('scroll', syncPositions, true)
  window.addEventListener('resize', syncPositions)
  return { ok: true, token }
}

export function buildPickerScript(token: string): string {
  return `(${pickerBootstrap.toString()})(${JSON.stringify(token)})`
}

export function buildPickerStopScript(): string {
  return `(function(){ if (typeof window.__wxPickerCommand === 'function') window.__wxPickerCommand('stop'); return { stopped: true }; })()`
}
