/**
 * Wexora 助手正文 Markdown 渲染层（P2-1 / P2-2 / P2-4 / P2-5）。
 *
 * 策略：
 *   - 围栏代码块由 `WexoraCodeBlock` / `RichMediaCard` / `BlockedImageCard` 渲染；
 *   - 非围栏段落继续交给官方 `P.MarkdownText`（KaTeX 数学、CJK 加粗、列表、引用样式
 *     与流式增量缓存全部保留），外层通过 React 事件代理与表格 Portal 做增强：
 *       - 相对文件链接：点击后经 openFile 在右栏打开，不发起网络请求；
 *       - 脚注跳转：在当前消息容器内查找目标 id（不受跨消息 id 重复影响）并平滑滚动；
 *       - 远程图片：点击打开 Wexora 增强灯箱（下载 / 复制图片 / 缩放）；
 *       - GFM 表格：在原表前插入 SortableTable Portal，原表隐藏但保留给 React 自己管理。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import {
  extractWorkspaceLinkTarget,
  rewriteMarkdownSafety,
  splitMarkdownFences,
} from './markdown-utils'
import { BlockedImageCard, RichMediaCard, WexoraCodeBlock } from './wexora-code-block'
import { HtmlPreviewCard } from './html-preview-card'
import { SortableTable } from '@/features/preview/table-tools'
import { openRichLightbox } from './rich-lightbox'

function joinCwd(cwd: string | undefined, rel: string): string {
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('/')) return rel
  const cleanRel = rel.replace(/\\/g, '/')
  if (cwd === undefined || cwd.length === 0) return cleanRel
  const base = cwd.replace(/[\\/]+$/, '')
  return `${base}/${cleanRel}`
}

interface EnhancedTable {
  id: number
  mount: HTMLDivElement
  signature: string
  tableRows: string[][]
}

function readTableRows(table: HTMLTableElement): string[][] {
  const rows: string[][] = []
  const trs = table.querySelectorAll('tr')
  trs.forEach((tr) => {
    const cells = Array.from(tr.querySelectorAll('th,td')).map((cell) => (cell.textContent ?? '').trim())
    if (cells.length > 0) rows.push(cells)
  })
  return rows
}

export function WexoraMarkdown(props: {
  text: string
  streaming?: boolean
  sessionId?: string
  cwd?: string
  openFile?: (path: string) => unknown
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { text, streaming, sessionId, cwd, openFile } = props
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const [tables, setTables] = React.useState<EnhancedTable[]>([])
  const nextTableIdRef = React.useRef(1)
  const trackedTablesRef = React.useRef<Map<HTMLTableElement, number>>(new Map())

  const segments = React.useMemo(
    () => splitMarkdownFences(rewriteMarkdownSafety(text)),
    [text],
  )

  // GFM 表格增强：只接管原生表格（排除 Portal 内自绘的 .wx-dtable-table），
  // 挂载点插在原表格滚动容器之外并隐藏整个原滚动容器，避免递归自捕获与外露滚动条。
  React.useEffect(() => {
    const root = rootRef.current
    if (root === null) return undefined
    let scheduled = false
    let disposed = false
    const hiddenHosts = new Map<HTMLTableElement, HTMLElement>()

    const nativeTables = (): HTMLTableElement[] =>
      Array.from(root.querySelectorAll('table')).filter(
        (t): t is HTMLTableElement =>
          t instanceof HTMLTableElement &&
          !t.classList.contains('wx-dtable-table') &&
          t.closest('.wx-md-table-mount') === null,
      )

    const syncTables = (): void => {
      if (disposed) return
      scheduled = false
      const live = nativeTables()
      const liveSet = new Set(live)
      const removedIds = new Set<number>()

      // 清理已不存在（如流式冻结边界切分重排）的表格挂载点，并从 DOM 移除空壳 mount。
      for (const [table, id] of [...trackedTablesRef.current.entries()]) {
        if (!liveSet.has(table) || !root.contains(table)) {
          trackedTablesRef.current.delete(table)
          removedIds.add(id)
          const host = hiddenHosts.get(table)
          if (host !== undefined) {
            host.style.display = ''
            hiddenHosts.delete(table)
          }
          const mountEl = root.querySelector(`.wx-md-table-mount[data-wx-table-id="${id}"]`)
          mountEl?.remove()
        }
      }

      const additions: EnhancedTable[] = []
      const updates = new Map<number, EnhancedTable>()

      for (const el of live) {
        const tableRows = readTableRows(el)
        if (tableRows.length < 2) continue
        const signature = JSON.stringify(tableRows)
        let id = trackedTablesRef.current.get(el)

        if (id === undefined) {
          id = nextTableIdRef.current++
          const mount = document.createElement('div')
          mount.className = 'wx-md-table-mount'
          mount.setAttribute('data-wx-table-id', String(id))
          // 官方 MarkdownText 用 .tableScroll 包裹 table；把 mount 放到该容器后面，隐藏整个容器。
          const parent = el.parentElement
          const isScrollWrapper =
            parent !== null &&
            parent !== root &&
            parent.tagName === 'DIV' &&
            parent.querySelectorAll('table').length === 1
          const hiddenEl: HTMLElement = isScrollWrapper ? parent : el
          if (isScrollWrapper) hiddenEl.parentNode?.insertBefore(mount, hiddenEl.nextSibling)
          else el.parentNode?.insertBefore(mount, el)
          hiddenEl.style.display = 'none'
          hiddenHosts.set(el, hiddenEl)
          trackedTablesRef.current.set(el, id)
          additions.push({ id, mount, signature, tableRows })
          continue
        }

        const prevHost = hiddenHosts.get(el)
        if (prevHost !== undefined && prevHost.style.display !== 'none') prevHost.style.display = 'none'
        updates.set(id, { id, mount: null as unknown as HTMLDivElement, signature, tableRows })
      }

      if (removedIds.size > 0 || additions.length > 0 || updates.size > 0) {
        setTables((prev) => {
          const next: EnhancedTable[] = []
          for (const item of prev) {
            if (removedIds.has(item.id)) continue
            const upd = updates.get(item.id)
            next.push(upd !== undefined ? { ...item, signature: upd.signature, tableRows: upd.tableRows } : item)
          }
          for (const add of additions) {
            if (!next.some((t) => t.id === add.id)) next.push(add)
          }
          return next
        })
      }
    }

    const schedule = (): void => {
      if (scheduled || disposed) return
      scheduled = true
      window.setTimeout(syncTables, 60)
    }

    const observer = new MutationObserver((mutations) => {
      const external = mutations.some((m) => {
        const node = m.target instanceof HTMLElement ? m.target : m.target.parentElement
        return node === null || node.closest('.wx-md-table-mount') === null
      })
      if (external) schedule()
    })
    schedule()
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    const trackedTables = trackedTablesRef.current
    return () => {
      disposed = true
      observer.disconnect()
      for (const host of hiddenHosts.values()) host.style.display = ''
      hiddenHosts.clear()
      root.querySelectorAll('.wx-md-table-mount').forEach((m) => m.remove())
      trackedTables.clear()
      setTables([])
    }
  }, [segments.length])

  const handleCaptureClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement | null
    if (target === null || typeof target.closest !== 'function') return
    const root = rootRef.current

    const img = target.closest('img')
    if (img !== null) {
      const src = img.currentSrc || img.getAttribute('src') || ''
      if (src.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      openRichLightbox({ src, alt: img.getAttribute('alt') ?? '' })
      return
    }

    const anchor = target.closest('a')
    if (anchor === null) return
    const href = anchor.getAttribute('href') ?? ''

    const rel = extractWorkspaceLinkTarget(href)
    if (rel !== null) {
      event.preventDefault()
      event.stopPropagation()
      const abs = joinCwd(cwd, rel)
      if (openFile !== undefined) void openFile(abs)
      else window.open(abs, '_blank', 'noopener,noreferrer')
      return
    }

    if (href.startsWith('#') && href.length > 1 && root !== null) {
      event.preventDefault()
      event.stopPropagation()
      const wanted = decodeURIComponent(href.slice(1))
      const withId = root.querySelectorAll<HTMLElement>('[id]')
      let found: HTMLElement | null = null
      withId.forEach((el) => {
        if (found !== null) return
        if (el.id === wanted || el.id.endsWith(`-${wanted}`)) found = el
      })
      if (found !== null) {
        const el: HTMLElement = found
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('wx-anchor-flash')
        window.setTimeout(() => el.classList.remove('wx-anchor-flash'), 1600)
      }
    }
  }

  return (
    <div ref={rootRef} className="wx-md-root" onClickCapture={handleCaptureClick}>
      {segments.map((seg, index) => {
        if (seg.type === 'markdown') {
          return (
            <div className="wx-md-frag" key={`m-${index}`}>
              <P.MarkdownText text={seg.text} streaming={streaming} codeLabels={{ copyLabel: tUi('copy'), copiedLabel: tUi('copied') }} />
            </div>
          )
        }
        const lang = seg.info.split(/\s+/)[0]?.toLowerCase() ?? ''
        if (lang === 'html' || lang === 'htm' || lang === 'html-preview') {
          return (
            <HtmlPreviewCard
              key={`h-${index}`}
              code={seg.code}
              sessionId={sessionId}
              streaming={streaming}
            />
          )
        }
        if (lang === 'mermaid' || lang === 'svg' || lang === 'echarts') {
          return (
            <RichMediaCard
              key={`r-${index}`}
              kind={lang}
              code={seg.code}
              sessionId={sessionId}
              streaming={streaming}
            />
          )
        }
        if (lang === 'wx-blocked-image') {
          return <BlockedImageCard key={`b-${index}`} url={seg.code.trim()} />
        }
        return (
          <WexoraCodeBlock
            key={`c-${index}`}
            code={seg.code}
            info={seg.info}
            streaming={streaming}
            sessionId={sessionId}
            cwd={cwd}
            openFile={openFile}
          />
        )
      })}

      {tables.map((item) =>
        createPortal(
          <SortableTable rows={item.tableRows} headerFirst compact initialPageSize={200} exportName="table" />,
          item.mount,
        ),
      )}
    </div>
  )
}

/** 替代官方 `AssistantView`：保留 image 附件组渲染与中断提示，text 块走增强 Markdown。 */
export function AssistantBlocksView(props: {
  blocks: any[]
  streaming?: boolean
  interrupted?: boolean
  renderMessageImages?: (owner: any) => React.ReactNode
  openFile?: (path: string) => unknown
  cwd?: string
  sessionId?: string
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { blocks, streaming, interrupted, renderMessageImages, openFile, cwd, sessionId } = props
  const rendered: React.ReactNode[] = []

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]
    if (block === undefined) continue
    if (block.kind === 'text' && typeof block.text === 'string') {
      rendered.push(
        <WexoraMarkdown
          key={`t-${i}`}
          text={block.text}
          streaming={streaming}
          sessionId={sessionId}
          cwd={cwd}
          openFile={openFile}
        />,
      )
      continue
    }
    if (block.kind === 'image') {
      const group = [block]
      while (i + 1 < blocks.length && blocks[i + 1]?.kind === 'image') {
        group.push(blocks[i + 1])
        i += 1
      }
      if (renderMessageImages !== undefined) {
        rendered.push(
          <React.Fragment key={`img-${i}`}>
            {renderMessageImages({
              images: group.map(({ attachment }) => ({ attachment })),
              align: 'start',
            })}
          </React.Fragment>,
        )
      }
      continue
    }
  }

  return (
    <div className="wx-assistant-body" data-streaming={streaming || undefined}>
      {rendered}
      {interrupted === true && <span className="wx-stopped-hint">{tUi('generationStopped')}</span>}
    </div>
  )
}
