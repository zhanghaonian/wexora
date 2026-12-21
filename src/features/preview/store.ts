/**
 * 预览器状态：文件链接 / 产出文件经 `workspaces.openPath` 的补丁打开后，
 * 在右侧面板（对齐框架的 `sidebar-right`）里开一个预览标签页。
 *
 * 这里保留 `openPreview` / `closePreview` 的既有 API（注入脚本 / 顶部菜单使用），
 * 实现改为委托给 `right-panel-store`；面板本身由 `preview/plugin.ts` 注册到
 * `shell.overlay`。
 */

import { closeRightPanel, openPreviewTab } from './right-panel-store'

export interface PreviewFile {
  kind: 'file'
  /** 绝对路径，或相对会话 cwd 的路径。 */
  path: string
  /** 会话 id（用于解析相对路径）。 */
  sessionId?: string
  /** 标题（默认取文件名）。 */
  title?: string
}

export type PreviewRequest = PreviewFile

/** 打开文件预览：在右侧面板开一个预览标签页。 */
export function openPreview(request: PreviewRequest): void {
  openPreviewTab(request.path, request.sessionId, request.title)
}

export function closePreview(): void {
  closeRightPanel()
}

/** 系统默认应用打开（预览面板的「在应用中打开」）。 */
type ExternalOpener = (path: string) => Promise<unknown>

const externalOpenerRef: { current: ExternalOpener | null } = { current: null }

export function setExternalOpener(opener: ExternalOpener | null): void {
  externalOpenerRef.current = opener
}

export async function openExternally(path: string): Promise<void> {
  await externalOpenerRef.current?.(path)
}

/** 供注入脚本 / 顶部菜单使用。 */
;(window as unknown as { __wexoraPreview?: unknown }).__wexoraPreview = {
  open: openPreview,
  close: closePreview,
}

