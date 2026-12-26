/**
 * 粘贴图片（P7-03，已停用旧 DOM 劫持实现）。
 *
 * 旧实现监听 `window` 的 `paste` 并 `preventDefault()`，再直接改
 * `textarea.value = ...` 插入字面 `attachment://<id>`：
 *   - 绕过官方 `ui-conversation` 自带的草稿图片缩略图栏（`addImages` / `draftImages`），
 *     导致同一次粘贴同时触发官方缩略图与自绘文本标记两条路径；
 *   - 直接赋值 `.value` 会更新 React 内部 value tracker，后续 `input` 事件被 React
 *     判定为「值未变化」而不更新受控草稿 state，出现「看见文字、发送没带」。
 *
 * 现在统一交给官方输入框自带的图片粘贴/拖拽（生成草稿缩略图，发送时序列化为
 * `{ type: 'image', mediaType, data, name }` base64 部件），后端 `session.prompt`
 * 与 `session.attachment` 读接口已完整支持该契约，因此这里保留空 apply 仅作兼容。
 */
import type { Context } from '@deepseek-ai/cordis'

export const inject = [] as const

export function apply(_ctx: Context): void {
  // 无全局 paste 监听：官方 InputBar 的 intakeImages / addImages 已接管图片粘贴。
}
