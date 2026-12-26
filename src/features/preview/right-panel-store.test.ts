import { beforeEach, describe, expect, it, vi } from 'vitest'

type Store = typeof import('./right-panel-store')

async function loadStore(): Promise<Store> {
  vi.resetModules()
  vi.stubGlobal('window', {})
  return import('./right-panel-store')
}

describe('right-panel-store', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('单标签时点分屏自动补次栏，保持当前主标签不变，再次点击退出分屏', async () => {
    const store = await loadStore()
    store.openRightPanel()
    expect(store.getRightPanel().tabs.map((t) => t.id)).toEqual(['guide'])

    store.toggleSplit()
    let snap = store.getRightPanel()
    expect(snap.split).toBe(true)
    expect(snap.activeId).toBe('guide')
    expect(snap.secondaryId).not.toBeNull()
    expect(snap.secondaryId).not.toBe('guide')
    expect(snap.tabs.some((t) => t.id === snap.secondaryId)).toBe(true)

    store.toggleSplit()
    snap = store.getRightPanel()
    expect(snap.split).toBe(false)
    expect(snap.secondaryId).toBeNull()
    expect(snap.activeId).toBe('guide')
  })

  it('非 guide 单标签进入分屏时次栏优先补工作区文件而非 guide', async () => {
    const store = await loadStore()
    store.openOutlineTab('session-1')
    store.toggleSplit()
    const snap = store.getRightPanel()
    expect(snap.split).toBe(true)
    expect(snap.activeId).toBe('outline')
    const secondary = snap.tabs.find((t) => t.id === snap.secondaryId)
    expect(secondary?.kind).toBe('files')
  })

  it('全屏状态下关闭面板会重置全屏与分屏，重开后面板为正常停靠态', async () => {
    const store = await loadStore()
    store.openRightPanel()
    store.openPreviewTab('a.ts', 'session-1')
    store.toggleSplit()
    store.toggleFullscreen()
    expect(store.getRightPanel().fullscreen).toBe(true)
    expect(store.getRightPanel().split).toBe(true)

    store.closeRightPanel()
    let snap = store.getRightPanel()
    expect(snap.open).toBe(false)
    expect(snap.fullscreen).toBe(false)
    expect(snap.split).toBe(false)
    expect(snap.secondaryId).toBeNull()

    store.toggleFullscreen()
    store.openRightPanel()
    snap = store.getRightPanel()
    expect(snap.open).toBe(true)
    expect(snap.fullscreen).toBe(false)
  })

  it('openRightPanel 在面板已打开时不抢占当前激活标签', async () => {
    const store = await loadStore()
    store.openRightPanel()
    store.openFilesTab()
    expect(store.getRightPanel().activeId).toBe('files')
    store.openRightPanel()
    expect(store.getRightPanel().activeId).toBe('files')
  })
})
