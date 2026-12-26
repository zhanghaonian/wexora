/**
 * 自定义斜杠命令管理弹窗的全局开关状态（与 CommandPalette 同级挂在 ChatDomain）。
 */
export interface CustomCommandsModalState {
  open: boolean
  cwd?: string
}

type Listener = () => void

const globalRef = window as unknown as {
  __wexoraCustomCommandsModal?: { state: CustomCommandsModalState; listeners: Set<Listener> }
}

function ensure() {
  if (globalRef.__wexoraCustomCommandsModal === undefined) {
    globalRef.__wexoraCustomCommandsModal = { state: { open: false }, listeners: new Set<Listener>() }
  }
  return globalRef.__wexoraCustomCommandsModal
}

export function getCustomCommandsModalState(): CustomCommandsModalState {
  return ensure().state
}

export function subscribeCustomCommandsModal(listener: Listener): () => void {
  const box = ensure()
  box.listeners.add(listener)
  return () => {
    box.listeners.delete(listener)
  }
}

export function openCustomCommandsModal(cwd?: string): void {
  const box = ensure()
  box.state = { open: true, ...(cwd !== undefined && cwd.length > 0 ? { cwd } : {}) }
  for (const fn of [...box.listeners]) fn()
}

export function closeCustomCommandsModal(): void {
  const box = ensure()
  if (!box.state.open) return
  box.state = { open: false, ...(box.state.cwd !== undefined ? { cwd: box.state.cwd } : {}) }
  for (const fn of [...box.listeners]) fn()
}
