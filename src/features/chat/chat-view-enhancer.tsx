/**
 * 对话视口无障碍与滚动体验增强（P2-6 / P2-7）。
 *
 * 全部挂在稳定属性钩子上（`div[data-conversation-scroll]`、`[data-chat-flow-kind]`、
 * `[data-chat-flow-key]`），不依赖官方构建哈希类名：
 *   - 消息流滚动容器补 `role="log"` 与 `aria-label`；
 *   - `Alt+↑` / `Alt+↓` 在上一条 / 下一条用户消息之间平滑跳转；
 *   - 官方「回到底部」圆钮点击改为 `scrollTo({ behavior: 'smooth' })`；
 *   - 非吸底时通过 `createPortal` 在官方回底槽位上叠「N 条新消息」徽标；
 *   - 顶部「加载更早」按钮进入视口上方 600px 范围时自动点击触发分页加载（节流 1.5s）；
 *   - 页面刷新时从 `sessionStorage` 恢复一次滚动位置（30 分钟内有效；会话切换交给官方锚点恢复）。
 */
import { translate, useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'

const POS_KEY = 'wexora:last-scroll-pos'
const nearBottom = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight <= 80
const IS_TO_BOTTOM_BTN = /(?:^|\s)[A-Za-z0-9]+_toBottom(?:\s|$)/

function findScroller(): HTMLElement | null {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('div[data-conversation-scroll]'))
    .filter((el) => el.querySelector('[data-chat-flow-kind]') !== null)
  for (const el of candidates) {
    const style = window.getComputedStyle(el)
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') return el
  }
  return candidates[0] ?? null
}

function NewMessagesBadge({ scroller }: { scroller: HTMLElement }): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const [newCount, setNewCount] = React.useState(0)
  const baseCountRef = React.useRef<number>(scroller.querySelectorAll('[data-chat-flow-key]').length)

  React.useEffect(() => {
    baseCountRef.current = scroller.querySelectorAll('[data-chat-flow-key]').length
    const recount = (): void => {
      const total = scroller.querySelectorAll('[data-chat-flow-key]').length
      if (nearBottom(scroller)) {
        baseCountRef.current = total
        setNewCount(0)
        return
      }
      setNewCount(Math.max(0, total - baseCountRef.current))
    }
    const onScroll = (): void => {
      if (nearBottom(scroller)) {
        baseCountRef.current = scroller.querySelectorAll('[data-chat-flow-key]').length
        setNewCount(0)
      }
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    const observer = new MutationObserver(recount)
    observer.observe(scroller, { childList: true, subtree: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      observer.disconnect()
    }
  }, [scroller])

  if (newCount <= 0) return null

  return (
    <button
      type="button"
      className="wx-newmsg-badge"
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' })
      }}
      title={tUi('smoothlyScrollToBottomFor')}
    >
      ↓ {newCount} {tUi('newMessages')}</button>
  )
}

export function ChatViewportEnhancer(): React.JSX.Element | null {
  const [badgeTarget, setBadgeTarget] = React.useState<{ mount: HTMLDivElement; scroller: HTMLElement } | null>(null)

  React.useEffect(() => {
    let activeScroller: HTMLElement | null = null
    let observer: IntersectionObserver | null = null
    let olderBtn: HTMLButtonElement | null = null
    let lastAutoLoadAt = 0
    let currentSlot: HTMLElement | null = null
    let currentMount: HTMLDivElement | null = null
    let restoredOnce = false
    let lastSavedAt = 0

    const onClickCapture = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null
      const btn = target?.closest?.('button')
      if (btn === null || btn === undefined || activeScroller === null) return
      if (IS_TO_BOTTOM_BTN.test(btn.className)) {
        event.preventDefault()
        event.stopPropagation()
        activeScroller.scrollTo({ top: activeScroller.scrollHeight, behavior: 'smooth' })
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const scroller = activeScroller
      if (scroller === null) return
      const users = Array.from(scroller.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"]'))
      if (users.length === 0) return
      event.preventDefault()
      const refLine = scroller.getBoundingClientRect().top + 120
      if (event.key === 'ArrowUp') {
        const prev = [...users].reverse().find((el) => el.getBoundingClientRect().top < refLine - 24)
        prev?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      } else {
        const next = users.find((el) => el.getBoundingClientRect().top > refLine + 24)
        next?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }

    const onScrollSave = (): void => {
      const now = Date.now()
      if (now - lastSavedAt < 250 || activeScroller === null) return
      lastSavedAt = now
      try {
        sessionStorage.setItem(POS_KEY, JSON.stringify({ y: activeScroller.scrollTop, t: now }))
      } catch {
        /* sessionStorage 不可用时忽略 */
      }
    }

    const syncDom = (): void => {
      // 官方 TurnStatus 默认硬编码英文 "Deep diving..."：按当前语言原地替换文本节点，
      // 保留官方节点的 shimmer 背景与计时 span，且文案相同则不再写入，避免 MutationObserver 循环。
      const rawLabel = translate(WEXORA_CHAT_NS, 'thinkingActive')
      const statusLabel = rawLabel.endsWith('…') ? rawLabel : `${rawLabel}…`
      for (const statusEl of Array.from(document.querySelectorAll<HTMLElement>('[class$="_turnStatus"]:not([class$="_turnStatusClock"])'))) {
        for (const child of Array.from(statusEl.childNodes)) {
          if (child.nodeType === Node.TEXT_NODE && child.nodeValue !== null && child.nodeValue.trim() !== '' && child.nodeValue !== statusLabel) {
            child.nodeValue = statusLabel
          }
        }
      }

      const next = findScroller()
      if (next !== activeScroller) {
        activeScroller?.removeEventListener('scroll', onScrollSave)
        activeScroller = next
        if (activeScroller !== null) {
          activeScroller.setAttribute('role', 'log')
          activeScroller.setAttribute('aria-label', '对话消息列表')
          activeScroller.addEventListener('scroll', onScrollSave, { passive: true })
          if (!restoredOnce) {
            restoredOnce = true
            try {
              const raw = sessionStorage.getItem(POS_KEY)
              if (raw !== null) {
                const parsed = JSON.parse(raw) as { y?: number; t?: number }
                if (typeof parsed.y === 'number' && typeof parsed.t === 'number' && Date.now() - parsed.t < 30 * 60_000) {
                  const targetY = parsed.y
                  window.setTimeout(() => {
                    activeScroller?.scrollTo({ top: targetY })
                  }, 900)
                }
              }
            } catch {
              /* 忽略损坏记录 */
            }
          }
        }
      }

      if (activeScroller === null) {
        if (currentMount !== null) {
          currentMount.remove()
          currentMount = null
          currentSlot = null
          setBadgeTarget(null)
        }
        return
      }

      const candidate = activeScroller.querySelector<HTMLButtonElement>('div[class*="_older"] button')
      if (candidate !== olderBtn) {
        olderBtn = candidate
        observer?.disconnect()
        observer = null
        if (candidate !== null) {
          const rootEl = activeScroller
          observer = new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                if (!entry.isIntersecting) continue
                const b = entry.target as HTMLButtonElement
                if (b.disabled) continue
                const now = Date.now()
                if (now - lastAutoLoadAt < 1500) continue
                lastAutoLoadAt = now
                b.click()
              }
            },
            { root: rootEl, rootMargin: '600px 0px 0px 0px', threshold: 0.01 },
          )
          observer.observe(candidate)
        }
      }

      const nextSlot = activeScroller.querySelector<HTMLElement>('div[class*="_toBottomSlot"]')
      if (nextSlot !== currentSlot) {
        currentMount?.remove()
        currentMount = null
        currentSlot = nextSlot
        if (nextSlot !== null && activeScroller !== null) {
          const mount = document.createElement('div')
          mount.className = 'wx-newmsg-portal'
          nextSlot.appendChild(mount)
          currentMount = mount
          setBadgeTarget({ mount, scroller: activeScroller })
        } else {
          setBadgeTarget(null)
        }
      }
    }

    document.addEventListener('click', onClickCapture, true)
    window.addEventListener('keydown', onKeyDown)
    syncDom()
    const domObserver = new MutationObserver(syncDom)
    domObserver.observe(document.body, { childList: true, subtree: true })

    return () => {
      document.removeEventListener('click', onClickCapture, true)
      window.removeEventListener('keydown', onKeyDown)
      activeScroller?.removeEventListener('scroll', onScrollSave)
      domObserver.disconnect()
      observer?.disconnect()
      currentMount?.remove()
      currentMount = null
    }
  }, [])

  return badgeTarget !== null
    ? createPortal(<NewMessagesBadge scroller={badgeTarget.scroller} />, badgeTarget.mount)
    : null
}
