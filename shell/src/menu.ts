/**
 * 顶部应用栏的菜单与命令（对齐桌面版的「应用 / 编辑」）。
 *
 * Windows 上桌面版不使用原生菜单栏（`Menu.setApplicationMenu(null)`），
 * 而是页面上两个按钮，点击后主进程在按钮旁边 `Menu.popup`。
 * 这里沿用同一形态：渲染进程通过 `wexora:menu` 报上按钮坐标，
 * 主进程弹原生菜单（role 项由 Electron 直接执行，不需要额外逻辑）。
 *
 * 刷新界面 / 打开设置 / 重新启动 / 关于 都在「应用」菜单里 —— 顶栏不再单绘
 * 图标按钮，与桌面版的形态一致。
 */
import { Menu, dialog, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'

/** 「应用」菜单。 */
export function applicationMenuTemplate(window: BrowserWindow | null): MenuItemConstructorOptions[] {
  return [
    {
      label: '关于Wexora',
      click: () => {
        if (window === null || window.isDestroyed()) return
        void dialog
          .showMessageBox(window, {
            type: 'info',
            title: '关于Wexora',
            message: 'Wexora',
            detail: '抵达未至之境\n\n本地智能体工作台：Electron 壳 + 客户端 + Wexora 自研后端。',
            buttons: ['好'],
            noLink: true,
          })
          .catch(() => undefined)
      },
    },
    { type: 'separator' },
    {
      label: '打开设置…',
      accelerator: 'CmdOrCtrl+,',
      click: () => {
        // 由主进程转发给渲染进程（前端打开设置面板）。
        broadcastCommand('settings')
      },
    },
    { type: 'separator' },
    {
      label: '检查更新',
      click: () => broadcastCommand('check-update'),
    },
    {
      label: '刷新界面',
      accelerator: 'CmdOrCtrl+R',
      click: () => broadcastCommand('reload'),
    },
    {
      label: '重新启动',
      click: () => broadcastCommand('restart'),
    },
    { type: 'separator' },
    {
      label: '退出',
      accelerator: 'CmdOrCtrl+Q',
      role: 'quit',
    },
  ]
}

/** 「编辑」菜单：全部走 Electron role，由系统对当前焦点元素执行。 */
export function editMenuTemplate(): MenuItemConstructorOptions[] {
  return [
    { label: '撤销', accelerator: 'CmdOrCtrl+Z', role: 'undo' },
    { label: '重做', accelerator: 'CmdOrCtrl+Shift+Z', role: 'redo' },
    { type: 'separator' },
    { label: '剪切', accelerator: 'CmdOrCtrl+X', role: 'cut' },
    { label: '复制', accelerator: 'CmdOrCtrl+C', role: 'copy' },
    { label: '粘贴', accelerator: 'CmdOrCtrl+V', role: 'paste' },
    { label: '全选', accelerator: 'CmdOrCtrl+A', role: 'selectAll' },
  ]
}

/** 供 main.ts 注入的广播钩子（避免 menu.ts 反向依赖 main.ts）。 */
let broadcaster: ((command: string) => void) | null = null

export function setCommandBroadcaster(fn: (command: string) => void): void {
  broadcaster = fn
}

function broadcastCommand(command: string): void {
  broadcaster?.(command)
}

/** 弹出菜单。 */
export function popupMenu(
  name: 'application' | 'edit',
  x: number,
  y: number,
  window: BrowserWindow | null,
): void {
  if (window === null || window.isDestroyed()) return
  const template = name === 'application' ? applicationMenuTemplate(window) : editMenuTemplate()
  Menu.buildFromTemplate(template).popup({
    window,
    x: Math.round(x),
    y: Math.round(y),
  })
}
