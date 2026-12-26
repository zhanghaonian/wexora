import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { zh as chatZh, en as chatEn } from '../locales'
import { zh as agentZh, en as agentEn } from '@/features/agent/locales'
import { AGENT_TAB_CATALOG } from '@/features/agent/tab-catalog'

const root = process.cwd()
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8')

describe('U-11 命令面板：移除 about、检查更新、全量标签直达、键盘导航', () => {
  it('中英 locale 同步提供 cmdCheckUpdate 且不再残留 cmdAbout', () => {
    expect(chatZh.cmdCheckUpdate).toBe('检查更新')
    expect(chatEn.cmdCheckUpdate).toBe('Check for Updates')
    expect('cmdAbout' in chatZh).toBe(false)
    expect('cmdAbout' in chatEn).toBe(false)
    expect(Object.keys(chatZh).sort()).toEqual(Object.keys(chatEn).sort())
  })

  it('命令面板含 check-update、键盘上下选择、listbox 语义，且不含 shellCommand(about)', () => {
    const src = read('src/features/chat/command-palette.tsx')
    expect(src).toContain("shellCommand('check-update')")
    expect(src).not.toContain("shellCommand('about')")
    expect(src).toContain("'ArrowDown'")
    expect(src).toContain("'ArrowUp'")
    expect(src).toContain('activeIndex')
    expect(src).toContain('orderedCommands')
    expect(src).toContain('role="combobox"')
    expect(src).toContain('role="listbox"')
    expect(src).toContain('role="option"')
    expect(src).toContain('aria-activedescendant')
    expect(src).not.toContain('filteredCommands[0]')
  })

  it('智能体目录覆盖全部标签且「工具权限」支持按权限过滤', () => {
    const ids = AGENT_TAB_CATALOG.map((item) => item.id)
    expect(ids).toContain('permissions')
    expect(ids).toContain('rules')
    expect(ids).toContain('memory')
    expect(ids).toContain('hooks')
    expect(ids).toContain('trace')
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of AGENT_TAB_CATALOG) {
      expect(agentZh[item.key]).toBeTruthy()
      expect(agentEn[item.key]).toBeTruthy()
    }
    const perm = AGENT_TAB_CATALOG.find((item) => item.id === 'permissions')
    expect(perm).toBeDefined()
    expect(agentZh[perm!.key].toLowerCase()).toContain('权限')
    const palette = read('src/features/chat/command-palette.tsx')
    expect(palette).toContain('AGENT_TAB_CATALOG.map')
    expect(palette).toContain("openPage('agent', { tab: tab.id })")
  })
})

describe('U-12 右栏：关闭/跨会话/排序/分屏补位逻辑 + 标签关闭按钮独立可聚焦', () => {
  type Store = typeof import('@/features/preview/right-panel-store')
  let store: Store
  const prevWindow = (globalThis as Record<string, unknown>).window

  beforeAll(async () => {
    ;(globalThis as Record<string, unknown>).window = globalThis
    store = await import('@/features/preview/right-panel-store')
  })

  afterAll(() => {
    const g = (globalThis as Record<string, unknown>).__wexoraRightPanelState as { tabs: unknown[]; split: boolean; secondaryId: string | null; activeId: string | null } | undefined
    if (g) {
      g.tabs = []
      g.split = false
      g.secondaryId = null
      g.activeId = null
    }
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
  })

  it('跨会话打开同路径预览标签会更新 sessionId', () => {
    store.openPreviewTab('src/a.ts', 'session-A', 'a.ts')
    store.openPreviewTab('src/a.ts', 'session-B', 'a.ts')
    const tab = store.getRightPanel().tabs.find((t) => t.id === 'preview:src/a.ts')
    expect(tab?.sessionId).toBe('session-B')
    // 不传 sessionId 时保留原值
    store.openPreviewTab('src/a.ts')
    expect(tab?.sessionId).toBe('session-B')
  })

  it('关掉次栏标签时退出分屏，activeId 与 secondaryId 不会相同', () => {
    store.openTerminalTab('session-A')
    store.splitWithTab('preview:src/a.ts', 'terminal')
    let snap = store.getRightPanel()
    expect(snap.split).toBe(true)
    expect(snap.activeId).not.toBe(snap.secondaryId)

    store.closeTab(snap.secondaryId!)
    snap = store.getRightPanel()
    expect(snap.split).toBe(false)
    expect(snap.secondaryId).toBeNull()

    // 再开分屏，点次栏标签不崩且主副不同
    store.toggleSplit()
    snap = store.getRightPanel()
    if (snap.split && snap.secondaryId !== null) {
      store.setActiveTab(snap.secondaryId)
      const after = store.getRightPanel()
      if (after.split) expect(after.activeId).not.toBe(after.secondaryId)
    }
  })

  it('moveTab 调整标签顺序，splitWithTab 不会把不存在的标签放进次栏', () => {
    for (const tab of store.getRightPanel().tabs) store.closeTab(tab.id)
    store.openBrowserTab('https://example.com')
    const before = store.getRightPanel().tabs.map((t) => t.id)
    const first = before[0]!
    const last = before[before.length - 1]!
    store.moveTab(last, first)
    const after = store.getRightPanel().tabs.map((t) => t.id)
    expect(after[0]).toBe(last)
    expect(after[after.length - 1]).toBe(first)

    store.splitWithTab('non-existent-tab')
    expect(store.getRightPanel().split).toBe(false)
    store.closeTab('browser')
  })

  it('RightPanel.tsx 标签关闭按钮为独立可聚焦 button，无嵌套 role=button 的 span', () => {
    const ui = read('src/features/preview/RightPanel.tsx')
    expect(ui).not.toContain('role="button"')
    expect(ui).toContain('wxrp-tabCloseBtn')
    expect(ui).toContain('moveTab(draggedId, tab.id)')
    expect(ui).toContain('splitWithTab(draggedId, active?.id)')
    expect(ui).toContain('splitActive && secondaryTab !== null')
    expect(ui).toContain('setSecondaryTab(event.target.value)')
  })
})

describe('U-13 终端：FitAddon 自适应、会话切换重连、结构化 needs-approval 授权码', () => {
  it('TerminalTab 接入 @xterm/addon-fit 与 ResizeObserver，按 message.code 判断授权而非文案匹配', () => {
    const src = read('src/features/preview/TerminalTab.tsx')
    expect(src).toContain("from '@xterm/addon-fit'")
    expect(src).toContain('new FitAddon()')
    expect(src).toContain('ResizeObserver')
    expect(src).toContain("message.code === 'needs-approval'")
    expect(src).not.toContain("text.includes('授权')")
    expect(src).not.toContain("text.includes('审批')")
    expect(src).toContain('connectRef.current(shellRef.current)')
  })

  it('后端 open 拒绝时带 code: needs-approval 并经 server.ts 下发到 WS error 帧', () => {
    const indexSrc = read('server/src/index.ts')
    expect(indexSrc).toContain("{ code: 'needs-approval' }")
    const serverSrc = read('server/src/server.ts')
    expect(serverSrc).toContain('type: \'error\'')
    expect(serverSrc).toContain("typeof errCode === 'string' ? { code: errCode } : {}")
  })
})
