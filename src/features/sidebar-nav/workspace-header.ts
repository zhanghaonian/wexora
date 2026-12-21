/**
 * 侧栏「工作区」区头的目录浏览对话框（应用内）。
 *
 * 0.1.1-rc.2 的 `WorkspaceBrowser` / `WorkspacePicker` 只在 `directoryFlow`
 * 子 slot 被占用时才渲染「添加工作区」入口；占用方（`@wexora/client-chat-workspace`）
 * 把 picker 的 `open / onPicked / onCancel / onError` 契约接到本文件的
 * `openDirectoryFlowDialog`。区头按钮与工作区行的重命名 / 删除都由框架自己
 * 渲染（与框架形态一致），Wexora 不再自绘区头入口。
 *
 * 对话框 portal 到 `document.body`，不依赖框架布局；所有写操作走
 * `window.__wexoraWorkspaces`（`workspace.ts` 包装的框架 WorkspaceRuntime），
 * 返回快照由 runtime 发布，侧栏树自动刷新。
 */

import {
  getWorkspaceHost,
  type WorkspaceHost,
  type DirectoryListing,
  type DirectoryEntry,
} from './workspace'

const HEADER_CLASS = 'wexora-ws-header'
const STYLE_ID = 'wexora-workspace-style'

const ICON_FOLDER =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5h3.6l1.4 1.6h7V12H2V4.5Z"/></svg>'

let modal: HTMLDivElement | null = null
let modalCleanup: (() => void) | null = null
let modalOnClose: ((userInitiated: boolean) => void) | null = null
let toast: HTMLDivElement | null = null

// ---------------------------------------------------------------------------
// 样式
// ---------------------------------------------------------------------------

function injectStyle(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.${HEADER_CLASS}-modal{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;
  justify-content:center;background:var(--wx-bg-mask-1);padding:24px;box-sizing:border-box;}
.${HEADER_CLASS}-panel{width:100%;max-width:420px;max-height:100%;display:flex;flex-direction:column;
  border:1px solid var(--wx-border-l2);border-radius:14px;background:var(--wx-bg-layer-1);
  box-shadow:var(--wx-shadow-lv3);color:var(--wx-label-primary);overflow:hidden;}
.${HEADER_CLASS}-head{padding:16px 18px 8px;font:600 15px/22px var(--wx-font-sans);}
.${HEADER_CLASS}-body{padding:4px 18px 12px;overflow:auto;font:13px/20px var(--wx-font-sans);}
.${HEADER_CLASS}-footer{display:flex;justify-content:flex-end;gap:8px;padding:10px 18px 16px;}
.${HEADER_CLASS}-footer button{box-sizing:border-box;height:32px;padding:0 14px;border:1px solid transparent;
  border-radius:8px;background:transparent;color:var(--wx-label-primary);
  font:13px/20px var(--wx-font-sans);cursor:default;}
.${HEADER_CLASS}-footer button:hover:not(:disabled){background:var(--wx-interactive-bg-hover);}
.${HEADER_CLASS}-footer button[data-primary="1"]{background:var(--wx-button-primary-fill);
  color:var(--wx-label-primary-foreground);}
.${HEADER_CLASS}-footer button[data-primary="1"]:hover:not(:disabled){background:var(--wx-button-info-hover);}
.${HEADER_CLASS}-footer button[data-danger="1"]:not(:disabled){color:var(--wx-error);}
.${HEADER_CLASS}-footer button:disabled{opacity:.5;cursor:default;}
.${HEADER_CLASS}-input{box-sizing:border-box;width:100%;height:38px;padding:0 12px;border:1px solid var(--wx-border-l2);
  border-radius:9px;background:transparent;color:var(--wx-label-primary);outline:none;
  font:14px/22px var(--wx-font-sans);}
.${HEADER_CLASS}-input:focus{border-color:var(--wx-state-business-primary);}
.${HEADER_CLASS}-error{margin-top:8px;color:var(--wx-error);font:12px/18px var(--wx-font-sans);}
.${HEADER_CLASS}-hint{color:var(--wx-label-tertiary);font:12px/18px var(--wx-font-sans);margin-top:6px;}
.${HEADER_CLASS}-path{display:flex;align-items:center;gap:4px;min-width:0;margin-bottom:6px;
  color:var(--wx-label-secondary);font:12px/18px var(--wx-font-mono);overflow:hidden;}
.${HEADER_CLASS}-path button{border:none;background:transparent;color:inherit;padding:0 2px;
  font:inherit;cursor:default;white-space:nowrap;}
.${HEADER_CLASS}-path button:hover{color:var(--wx-label-primary);}
.${HEADER_CLASS}-path span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.${HEADER_CLASS}-list{border:1px solid var(--wx-border-l1);border-radius:9px;overflow:auto;
  min-height:120px;max-height:220px;display:flex;flex-direction:column;}
.${HEADER_CLASS}-list button{display:flex;align-items:center;gap:8px;width:100%;padding:0 10px;height:30px;
  border:none;background:transparent;color:var(--wx-label-primary);font:13px/20px var(--wx-font-sans);
  text-align:left;cursor:default;}
.${HEADER_CLASS}-list button:hover{background:var(--wx-interactive-bg-hover);}
.${HEADER_CLASS}-list button svg{color:var(--wx-label-tertiary);flex:none;}
.${HEADER_CLASS}-list .is-empty{color:var(--wx-label-tertiary);padding:12px;font:12px/18px var(--wx-font-sans);}
.${HEADER_CLASS}-row{display:flex;align-items:center;gap:8px;margin-top:10px;}
.${HEADER_CLASS}-row input{box-sizing:border-box;flex:1;min-width:0;height:32px;padding:0 10px;
  border:1px solid var(--wx-border-l2);border-radius:8px;background:transparent;
  color:var(--wx-label-primary);outline:none;font:13px/20px var(--wx-font-sans);}
.${HEADER_CLASS}-row button{box-sizing:border-box;flex:none;height:32px;padding:0 12px;border:none;
  border-radius:8px;background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary);
  font:13px/20px var(--wx-font-sans);cursor:default;}
.${HEADER_CLASS}-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);
  z-index:2147483647;max-width:70vw;padding:9px 14px;border-radius:9px;
  background:var(--wx-bg-layer-1);border:1px solid var(--wx-border-l2);color:var(--wx-label-primary);
  box-shadow:var(--wx-shadow-lv3);font:13px/20px var(--wx-font-sans);}
@media (prefers-reduced-motion:reduce){.${HEADER_CLASS} *{transition:none!important;}}
`
  ;(document.head || document.documentElement).appendChild(style)
}

// ---------------------------------------------------------------------------
// 通用弹层
// ---------------------------------------------------------------------------

interface ModalParts {
  content: HTMLDivElement
  footer: HTMLDivElement
  /** `userInitiated=true` 表示 Esc / 遮罩 / 取消按钮触发（slot flow 需要据此上报 onCancel）。 */
  close: (userInitiated?: boolean) => void
}

function mountModal(
  title: string,
  options: { onClose?: (userInitiated: boolean) => void } = {},
): ModalParts {
  injectStyle()
  closeModal()
  const root = document.createElement('div')
  root.className = HEADER_CLASS + '-modal'
  root.setAttribute('data-wexora', '')
  const panel = document.createElement('div')
  panel.className = HEADER_CLASS + '-panel'
  const head = document.createElement('div')
  head.className = HEADER_CLASS + '-head'
  head.textContent = title
  const content = document.createElement('div')
  content.className = HEADER_CLASS + '-body'
  const footer = document.createElement('div')
  footer.className = HEADER_CLASS + '-footer'
  panel.append(head, content, footer)
  root.appendChild(panel)
  document.body.appendChild(root)
  let closed = false
  let close = (userInitiated = false): void => {
    if (closed) return
    closed = true
    if (modal === root) modal = null
    const onClose = modalOnClose
    modalOnClose = null
    if (modalCleanup !== null) modalCleanup()
    root.remove()
    onClose?.(userInitiated)
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close(true)
    }
  }
  document.addEventListener('keydown', onKey, true)
  modal = root
  modalOnClose = options.onClose ?? null
  modalCleanup = (): void => {
    document.removeEventListener('keydown', onKey, true)
  }
  root.addEventListener('pointerdown', (event) => {
    if (event.target === root) close(true)
  })
  return { content, footer, close }
}

function closeModal(): void {
  // 被新弹层 / 拆卸顶掉时也要通知所有者（slot flow 的 onCancel），否则
  // owner 的 flowOpen 会一直挂着。
  modalOnClose?.(true)
  modalOnClose = null
  modalCleanup?.()
  modalCleanup = null
  modal?.remove()
  modal = null
}

function makeButton(label: string, opts: { primary?: boolean; danger?: boolean } = {}): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label
  if (opts.primary === true) button.setAttribute('data-primary', '1')
  if (opts.danger === true) button.setAttribute('data-danger', '1')
  return button
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 判断某个路径是否就是宿主主目录（用于把对应面包屑标成「主目录」）。 */
function isHomePath(path: string, home: string): boolean {
  const normalize = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return normalize(path) === normalize(home)
}

function flash(message: string): void {
  toast?.remove()
  const el = document.createElement('div')
  el.className = HEADER_CLASS + '-toast'
  el.setAttribute('data-wexora', '')
  el.textContent = message
  document.body.appendChild(el)
  toast = el
  window.setTimeout(() => {
    if (toast === el) toast = null
    el.remove()
  }, 2600)
}

// ---------------------------------------------------------------------------
// 新建工作区（应用内目录浏览）
// ---------------------------------------------------------------------------

/** slot flow（`directoryFlow`）的所有者契约回调。 */
export interface DirectoryFlowHandlers {
  /** 用户选定目录（绝对路径）；所有者负责 `createWorkspace` 接纳。 */
  onPicked: (path: string) => void
  /** 用户取消（Esc / 遮罩 / 取消按钮）。 */
  onCancel: () => void
  /** 目录浏览自身失败（列举被拒 / 建目录失败）；所有者展示可重试的错误面。 */
  onError: (message: string) => void
}

/** 当前由 slot flow 打开的目录浏览对话框（所有者翻 open=false 时关闭）。 */
let activeDirectoryFlowClose: (() => void) | null = null

interface DirectoryBrowserConfig {
  host: WorkspaceHost
  title: string
  commitLabel: string
  /** 返回 `close` 关闭对话框；`keep` 保持（所有者异步接纳，对话框由所有者关闭）。 */
  commit: (path: string) => Promise<'close' | 'keep'>
  /** 提供时把错误上报所有者（slot flow）；否则内联显示。 */
  onError?: (message: string) => void
  /** 用户主动取消时通知所有者（slot flow）。 */
  onCancel?: () => void
}

function mountDirectoryBrowser(config: DirectoryBrowserConfig): (userInitiated?: boolean) => void {
  const { host } = config
  const { content, footer, close } = mountModal(config.title, {
    onClose: (userInitiated) => {
      if (userInitiated) config.onCancel?.()
    },
  })

  const crumbs = document.createElement('div')
  crumbs.className = HEADER_CLASS + '-path'
  const list = document.createElement('div')
  list.className = HEADER_CLASS + '-list'
  const error = document.createElement('div')
  error.className = HEADER_CLASS + '-error'

  const newFolderRow = document.createElement('div')
  newFolderRow.className = HEADER_CLASS + '-row'
  newFolderRow.hidden = true
  const newFolderInput = document.createElement('input')
  newFolderInput.type = 'text'
  newFolderInput.setAttribute('aria-label', '文件夹名称')
  const newFolderOk = makeButton('创建')
  newFolderRow.append(newFolderInput, newFolderOk)

  const toggleRow = document.createElement('div')
  toggleRow.className = HEADER_CLASS + '-row'
  const newFolderToggle = makeButton('新建文件夹')
  toggleRow.append(newFolderToggle)

  content.append(crumbs, list, toggleRow, newFolderRow, error)

  const cancel = makeButton('取消')
  const ok = makeButton(config.commitLabel, { primary: true })
  footer.append(cancel, ok)

  let currentPath = ''
  let busy = false

  const reportError = (cause: unknown): void => {
    const message = errorText(cause)
    if (config.onError !== undefined) {
      error.textContent = ''
      config.onError(message)
    } else {
      error.textContent = message
    }
  }

  const renderCrumbs = (listing: DirectoryListing): void => {
    crumbs.replaceChildren()
    const path = listing.path
    const segments = path.split(/[\\/]+/).filter((part) => part.length > 0)
    const rows: DirectoryEntry[] = []
    if (segments.length === 0) {
      rows.push({ name: path.length === 0 ? '主目录' : path, path, hidden: false })
    } else {
      let acc: string
      if (/^[a-zA-Z]:$/.test(segments[0])) {
        acc = `${segments[0]}\\`
        rows.push({ name: segments[0], path: acc, hidden: false })
      } else {
        acc = '/'
        rows.push({ name: '/', path: acc, hidden: false })
      }
      for (let index = 1; index < segments.length; index++) {
        acc = `${acc}${segments[index]}`
        rows.push({
          name: segments[index],
          path: acc,
          hidden: segments[index].startsWith('.'),
        })
        acc += '\\'
      }
    }
    rows.forEach((crumb, index) => {
      if (index > 0) {
        const sep = document.createElement('span')
        sep.textContent = '/'
        crumbs.appendChild(sep)
      }
      const item = document.createElement('button')
      item.type = 'button'
      item.textContent = isHomePath(crumb.path, listing.home) ? '主目录' : crumb.name
      item.title = crumb.path
      item.addEventListener('click', () => {
        void navigate(crumb.path)
      })
      crumbs.appendChild(item)
    })
    const tail = document.createElement('span')
    tail.textContent = path
    crumbs.appendChild(tail)
  }

  const renderList = (listing: DirectoryListing): void => {
    list.replaceChildren()
    const entries = listing.entries.filter((entry) => !entry.hidden)
    if (entries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'is-empty'
      empty.textContent = '此目录没有可显示的条目'
      list.appendChild(empty)
      return
    }
    for (const entry of entries) {
      const row = document.createElement('button')
      row.type = 'button'
      row.innerHTML = `${ICON_FOLDER}<span></span>`
      row.querySelector('span')!.textContent = entry.name
      row.title = entry.path
      row.addEventListener('click', () => {
        void navigate(entry.path)
      })
      list.appendChild(row)
    }
  }

  const navigate = async (path: string): Promise<void> => {
    if (busy) return
    busy = true
    error.textContent = ''
    ok.disabled = true
    try {
      const listing = await host.listDirectory(path)
      currentPath = listing.path
      renderCrumbs(listing)
      renderList(listing)
    } catch (cause) {
      reportError(cause)
    } finally {
      busy = false
      ok.disabled = false
    }
  }

  void navigate('')

  newFolderToggle.addEventListener('click', () => {
    newFolderRow.hidden = !newFolderRow.hidden
    if (!newFolderRow.hidden) newFolderInput.focus()
  })

  newFolderOk.addEventListener('click', () => {
    const name = newFolderInput.value.trim()
    if (name.length === 0 || currentPath.length === 0) return
    newFolderOk.disabled = true
    error.textContent = ''
    host.createDirectory(currentPath, name).then(
      (created) => {
        newFolderInput.value = ''
        newFolderRow.hidden = true
        newFolderOk.disabled = false
        void navigate(created)
      },
      (cause: unknown) => {
        reportError(cause)
        newFolderOk.disabled = false
      },
    )
  })

  ok.addEventListener('click', () => {
    if (currentPath.length === 0 || busy) return
    busy = true
    ok.disabled = true
    error.textContent = ''
    config.commit(currentPath).then(
      (outcome) => {
        if (outcome === 'close') {
          close(false)
          return
        }
        // 'keep'：所有者正在异步接纳；提交按钮保持禁用，对话框由所有者关闭。
      },
      (cause: unknown) => {
        busy = false
        ok.disabled = false
        reportError(cause)
      },
    )
  })
  cancel.addEventListener('click', () => close(true))
  return close
}

/**
 * slot flow 的目录浏览：用户选定路径后上报 `onPicked`，由所有者
 * （ui-workspace 的 WorkspacePickFlow）`createWorkspace` 接纳并选中。
 * 返回关闭函数；`closeDirectoryFlowDialog()` 供所有者在 open=false 时调用。
 */
export function openDirectoryFlowDialog(handlers: DirectoryFlowHandlers): () => void {
  const host = getWorkspaceHost()
  if (host === null) {
    handlers.onError('工作区服务尚未就绪')
    return (): void => undefined
  }
  const close = mountDirectoryBrowser({
    host,
    title: '添加工作区',
    commitLabel: '添加工作区',
    onCancel: () => handlers.onCancel(),
    onError: (message) => handlers.onError(message),
    commit: async (path) => {
      handlers.onPicked(path)
      return 'keep'
    },
  })
  let wrapped: () => void
  wrapped = (): void => {
    if (activeDirectoryFlowClose === wrapped) activeDirectoryFlowClose = null
    close(false)
  }
  activeDirectoryFlowClose = wrapped
  return wrapped
}

/** 所有者翻 `open=false` 时关闭 flow 对话框（不触发 `onCancel`）。 */
export function closeDirectoryFlowDialog(): void {
  if (activeDirectoryFlowClose === null) return
  const close = activeDirectoryFlowClose
  activeDirectoryFlowClose = null
  close()
}

/** 拆卸：关掉残留的弹层 / 提示。 */
export function disposeWorkspaceHeader(): void {
  closeModal()
  closeDirectoryFlowDialog()
  toast?.remove()
  toast = null
}