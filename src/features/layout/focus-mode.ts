/**
 * 布局模式：专注模式（focus）。
 *
 * 对齐 dsh 0.2.3 会话头右上角三钮组里的「全屏」钮（pane fullscreen）：
 * 隐藏左栏与右侧面板，让对话列占满窗口。
 *
 * 状态挂 window（与 `preview/right-panel-store` 同策略，避免动态 import
 * 拆包后出现多实例），并同步到 `body` 属性 `data-wexora-focus` 供 CSS
 * 命中（见 `chat/wexora-tune.css` 的 4b-3 节）。
 *
 * 依赖方向：`preview/right-panel-store` 会 import 本模块（打开右侧面板时
 * 自动退出专注模式），本模块不反向依赖，避免成环。
 */

export interface FocusModeSnapshot {
  focus: boolean
}

type Listener = () => void

interface FocusModeState {
  focus: boolean
  listeners: Set<Listener>
}

const globalRef = window as unknown as { __wexoraFocusModeState?: FocusModeState }

function ensureState(): FocusModeState {
  if (globalRef.__wexoraFocusModeState === undefined) {
    globalRef.__wexoraFocusModeState = { focus: false, listeners: new Set<Listener>() }
  }
  return globalRef.__wexoraFocusModeState
}

let snapshot: FocusModeSnapshot = { focus: false }

function emit(): void {
  const state = ensureState()
  snapshot = { focus: state.focus }
  if (typeof document !== 'undefined') {
    if (state.focus) document.body.setAttribute('data-wexora-focus', '')
    else document.body.removeAttribute('data-wexora-focus')
  }
  for (const listener of [...state.listeners]) listener()
}

export function getFocusMode(): FocusModeSnapshot {
  return snapshot
}

export function subscribeFocusMode(listener: Listener): () => void {
  const state = ensureState()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function setFocusMode(value: boolean): void {
  const state = ensureState()
  if (state.focus === value) return
  state.focus = value
  emit()
}

export function toggleFocusMode(): void {
  setFocusMode(!ensureState().focus)
}