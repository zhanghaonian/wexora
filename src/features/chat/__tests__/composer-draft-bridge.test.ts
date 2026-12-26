import { afterEach, describe, expect, it } from 'vitest'
import {
  fillComposerDraft,
  hasDraftBridge,
  registerSessionDraftBridge,
  type SessionDraftBridge,
} from '../composer-draft-bridge'

function fakeBridge(sessionId: string, calls: Array<{ text: string; images: readonly string[]; mode: string }>): SessionDraftBridge {
  return {
    sessionId,
    fillDraft: async (text, images, mode) => {
      calls.push({ text, images, mode })
      return { ok: true }
    },
  }
}

afterEach(() => {
  registerSessionDraftBridge('s-a', null)
  registerSessionDraftBridge('s-b', null)
})

describe('Composer 草稿桥注册表', () => {
  it('优先按 sessionId 精确路由，未指定时走当前活跃桥；注销活跃桥后回落到剩余桥', async () => {
    const callsA: Array<{ text: string; images: readonly string[]; mode: string }> = []
    const callsB: Array<{ text: string; images: readonly string[]; mode: string }> = []
    registerSessionDraftBridge('s-a', fakeBridge('s-a', callsA))
    registerSessionDraftBridge('s-b', fakeBridge('s-b', callsB))
    expect(hasDraftBridge('s-a')).toBe(true)

    const r1 = await fillComposerDraft('s-a', '改按钮', [], 'draft')
    expect(r1.ok).toBe(true)
    expect(r1.sessionId).toBe('s-a')
    expect(callsA.length).toBe(1)
    expect(callsB.length).toBe(0)

    const r2 = await fillComposerDraft(undefined, '截图批注', ['data:image/png;base64,AAAA'], 'send')
    expect(r2.ok).toBe(true)
    expect(r2.sessionId).toBe('s-b')
    expect(callsB[0]?.images).toEqual(['data:image/png;base64,AAAA'])
    expect(callsB[0]?.mode).toBe('send')

    registerSessionDraftBridge('s-b', null)
    const r3 = await fillComposerDraft(undefined, '回落到 A', [], 'draft')
    expect(r3.ok).toBe(true)
    expect(r3.sessionId).toBe('s-a')
  })

  it('无桥可用时返回 ok:false 与清晰提示而不是抛错', async () => {
    const res = await fillComposerDraft(undefined, 'hello', [], 'draft')
    expect(res.ok).toBe(false)
    expect(res.reason).toBeTruthy()
  })
})
