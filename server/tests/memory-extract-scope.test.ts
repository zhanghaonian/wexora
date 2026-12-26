import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryService, classifyMemoryScope } from '../src/services/memory.js'

let suiteRoot = ''

beforeAll(() => {
  suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-mem-scope-'))
  process.env.WEXORA_SERVER_DATA = path.join(suiteRoot, 'data')
})

afterAll(() => {
  try {
    fs.rmSync(suiteRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('自动记忆提取的作用域分流与开关语义', () => {
  it('classifyMemoryScope 把个人偏好归全局、项目约定归工作区', () => {
    expect(classifyMemoryScope('以后回复请简洁一点，我喜欢直接给代码')).toBe('global')
    expect(classifyMemoryScope('记住本项目构建必须用 pnpm run build，不要用 npm')).toBe('workspace')
  })

  it('传 workspaceId 时工作区约定只在同工作区召回，个人偏好跨工作区召回；默认旧调用保持 global', () => {
    const mem = new MemoryService()
    const transcript = [
      { role: 'user', content: '以后回复我喜欢简洁直接的风格\n记住本项目安装依赖必须用 pnpm install 不要 npm\n记住约定构建前必须先跑 lint 检查' },
      { role: 'assistant', content: '好的，记住了。' },
    ]
    const res = mem.extractFromTranscript(transcript, { workspaceId: 'ws-alpha' })
    expect(res.extracted.length).toBeGreaterThanOrEqual(3)

    const globalList = mem.list('global').facts
    const wsList = mem.list('workspace', 'ws-alpha').facts
    expect(globalList.some((f) => f.text.includes('我喜欢简洁直接'))).toBe(true)
    expect(wsList.some((f) => f.text.includes('pnpm install'))).toBe(true)
    expect(wsList.some((f) => f.text.includes('lint 检查'))).toBe(true)

    // 高重要性（标签 auto 默认 importance 0.5）条目在 buildPrompt 里按关键词召回：
    // 用文本直接包含「pnpm」的用户输入验证工作区隔离召回
    const pA = mem.buildPrompt({ workspaceId: 'ws-alpha', text: 'pnpm install 依赖怎么装' })
    const pB = mem.buildPrompt({ workspaceId: 'ws-beta', text: 'pnpm install 依赖怎么装' })
    expect(pA).toContain('pnpm install')
    expect(pB).not.toContain('本项目安装依赖必须用 pnpm')

    // enabled 字段关闭时召回为空（与设置注入开关的服务端语义一致）
    mem.enabled = false
    expect(mem.buildPrompt({ workspaceId: 'ws-alpha', text: 'pnpm install' })).toBe('')
    mem.enabled = true

    // 旧的不传 workspaceId 调用仍全部写 global
    const fresh = new MemoryService()
    fresh.extractFromTranscript([{ role: 'user', content: '记住本项目部署只能用 make deploy 命令发布' }])
    expect(fresh.list('global').facts.some((f) => f.text.includes('make deploy'))).toBe(true)
  })
})
