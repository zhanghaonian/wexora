/**
 * 去掉对话区 hero 右上角的「预览版」徽标。
 *
 * 那是框架 `dsh-client-ui-conversation` 自带文案（`hero.preview`），随官方
 * locale 字典注册 —— `locale.register` 对同一 ns+locale 会抛错，没法覆盖，
 * 所以按框架自己的品牌注入手法（`shell/src/brand.ts`）在 DOM 侧隐藏：
 * 徽标的 class 恒含 `previewBadge`。
 */

import { useEffect } from 'react'

const SELECTOR = '[class*="previewBadge"]'

export function HidePreviewBadge(): null {
  useEffect(() => {
    const apply = (): void => {
      for (const el of Array.from(document.querySelectorAll(SELECTOR))) {
        ;(el as HTMLElement).style.display = 'none'
      }
    }
    apply()
    // 框架的 React 重渲染会重建 hero，兜底重放（与侧栏品牌注入同一手法）。
    let queued = false
    const observer = new MutationObserver(() => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        apply()
      })
    })
    observer.observe(document.body, { childList: true, subtree: true })
    const timer = window.setInterval(apply, 1500)
    return () => {
      observer.disconnect()
      window.clearInterval(timer)
    }
  }, [])

  return null
}
