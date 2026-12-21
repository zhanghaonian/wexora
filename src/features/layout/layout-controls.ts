/**
 * 布局控制组的行为面（会话头右上角三钮 / blank 态右上角三钮共用）。
 *
 * 三个动作：
 *   - `toggleLeftSidebar`：左栏开关（框架 `layout.toggleSidebar`）；
 *   - `toggleFocusMode`：专注模式（隐藏左右栏，见 `focus-mode.ts`）；
 *   - `toggleRightSidebar`：右栏开关（`preview` 的「开始」面板）。
 *
 * 专注模式会同时隐藏左右栏，此时再点左 / 右栏钮如果只做切换就会「点了没
 * 反应」，所以这里统一约定：**专注模式下点左 / 右栏钮先退出专注模式**，
 * 右栏钮还会顺手把面板展开，保证每次点击都有可见变化。
 *
 * 依赖方向：本模块 → `focus-mode` + `preview/right-panel-store`（后者只依赖
 * `focus-mode`），不成环。
 */

import { getFocusMode, setFocusMode, toggleFocusMode } from './focus-mode'
import { getRightPanel, openRightPanel, toggleRightPanel } from '@/features/preview/right-panel-store'

export { toggleFocusMode }

/** 左栏开关。专注模式下先退出专注模式（恢复原布局），否则切换框架侧栏。 */
export function toggleLeftSidebar(): void {
  if (getFocusMode().focus) {
    setFocusMode(false)
    return
  }
  window.__wexoraLayout?.toggleSidebar()
}

/** 右栏开关。专注模式下先退出并展开面板，否则切换面板。 */
export function toggleRightSidebar(): void {
  if (!getFocusMode().focus) {
    toggleRightPanel()
    return
  }
  setFocusMode(false)
  if (!getRightPanel().open) openRightPanel()
}