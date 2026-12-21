/**
 * 内置（随附）插件清单。
 *
 * 事实来源：桌面版「插件 → 已安装」页展示的随附组合包（见桌面版的
 * plugin-manager 页面）。Wexora 是这套客户端的壳，这里按同一份清单做**展示**，
 * 让「插件」页与桌面版一致。
 *
 * 诚实边界：Wexora 的渲染进程不跑 cordis Loader，这些内置包并没有在本机运行；
 * 启停只写进本地账本（`marketStore`），不影响任何真实插件。页面底部有一行
 * tertiary 说明，避免把展示读成运行状态。
 */

export type BuiltinGroup = 'installed' | 'beta'

export type BuiltinActionKind = 'panel' | 'config' | 'permissions' | 'organize'

export interface BuiltinPlugin {
  /** 稳定 id（写进本地账本的 disabled 列表）。 */
  id: string
  /** 显示名。 */
  name: string
  /** 一句话说明（中文）。 */
  description: string
  /** 图标字形（emoji）；没有真实图标资源时用它着色呈现。 */
  glyph: string
  /** 图标底色。 */
  tint: string
  group: BuiltinGroup
  /** 标题旁的动作按钮。 */
  action?: { kind: BuiltinActionKind; label: string }
  /** 默认是否启用。 */
  enabledByDefault: boolean
}

/** 与桌面版「已安装」列表同序。 */
export const BUILTIN_PLUGINS: readonly BuiltinPlugin[] = [
  {
    id: 'builtin.remote-control',
    name: '远程控制',
    description: '通过 Agents Anywhere 从手机或其他设备连接。启用后，在侧边栏的“远程控制”中完成配对。',
    glyph: '🎛️',
    tint: '#4C6EF5',
    group: 'installed',
    action: { kind: 'panel', label: '打开面板' },
    enabledByDefault: false,
  },
  {
    id: 'builtin.tokens-anywhere',
    name: 'Tokens Anywhere',
    description: '登录 Tokens Anywhere 账户，自动配置模型，查看余额和用量。',
    glyph: '🔑',
    tint: '#0CA678',
    group: 'installed',
    action: { kind: 'config', label: '打开配置' },
    enabledByDefault: true,
  },
  {
    id: 'builtin.computer-use',
    name: 'Computer Use (Next)',
    description: '让 AI 查看屏幕、操作鼠标和键盘。支持 macOS、Windows 和 Linux。截图理解需要支持图片输入的模型。',
    glyph: '🖥️',
    tint: '#F76707',
    group: 'installed',
    action: { kind: 'permissions', label: '权限设置' },
    enabledByDefault: false,
  },
  {
    id: 'builtin.plugin-organize',
    name: '插件整理',
    description: '在插件页添加“整理”标签页，支持自定义分类、拖拽归类排序与一键启停。',
    glyph: '🧩',
    tint: '#7950F2',
    group: 'installed',
    action: { kind: 'organize', label: '打开整理' },
    enabledByDefault: false,
  },
  {
    id: 'builtin.agent-bridge',
    name: 'Agent 接入',
    description: '通过 ACP 与原生 AAP v0.1 协议，让外部应用、脚本和 Agents Anywhere 共用 Wexora 会话、模型与工具。',
    glyph: '🤖',
    tint: '#1098AD',
    group: 'installed',
    action: { kind: 'config', label: '打开配置' },
    enabledByDefault: true,
  },
  {
    id: 'builtin.oar-subagent',
    name: 'OAR 子智能体',
    description: '通过 OAR 向已安装的编程智能体委派任务，并提供 Codex 和 Claude Code 配置。',
    glyph: '🧪',
    tint: '#E8590C',
    group: 'beta',
    enabledByDefault: false,
  },
]

/** 按 id 取内置条目。 */
export function builtinPlugin(id: string): BuiltinPlugin | undefined {
  return BUILTIN_PLUGINS.find((row) => row.id === id)
}

/** 图标底色（供图标方块使用）。 */
export function builtinTint(id: string): string {
  return builtinPlugin(id)?.tint ?? '#7C3AED'
}
