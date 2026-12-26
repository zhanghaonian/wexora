import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  deleteCustomCommandPayload,
  findCustomCommandForExecution,
  listCustomCommandFilesForUi,
  listMergedCustomCommands,
  parseCustomCommandDoc,
  renderCommandTemplate,
  saveCustomCommandPayload,
} from '../src/services/customCommands.js'
import { chatProtocolMethods } from '../src/methods/chatProtocol.js'
import { eventBus } from '../src/services/events.js'
import { renderCustomCommandPreview } from '../../src/features/chat/custom-command-utils.js'

let suiteRoot = ''
let projectDir = ''

beforeAll(() => {
  suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-cmd-test-'))
  process.env.WEXORA_SERVER_DATA = path.join(suiteRoot, 'data')
  process.env.WEXORA_USER_COMMANDS_DIR = path.join(suiteRoot, 'user-commands')
  projectDir = path.join(suiteRoot, 'repo')
  fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true })
})

afterAll(() => {
  try {
    fs.rmSync(suiteRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('自定义斜杠命令解析与模板渲染', () => {
  it('parseCustomCommandDoc 解析 frontmatter 与描述回退', () => {
    const doc = parseCustomCommandDoc('review', '---\ndescription: "代码审查"\nargument-hint: [文件路径]\n---\n\n请审查 $ARGUMENTS 的正确性')
    expect(doc.description).toBe('代码审查')
    expect(doc.argumentHint).toBe('[文件路径]')
    expect(doc.usesArgs).toBe(true)
    expect(doc.body).toBe('请审查 $ARGUMENTS 的正确性')

    const fallback = parseCustomCommandDoc('summarize', '## 总结要点\n把下面内容压缩成三点')
    expect(fallback.description).toBe('总结要点')
    expect(fallback.usesArgs).toBe(false)
  })

  it('renderCommandTemplate 支持 $ARGUMENTS / $1 / {{args}} / 无占位符追加，并与前端预览完全一致', () => {
    const cases: Array<[string, string]> = [
      ['审查 $ARGUMENTS 与 {{args}}，重点 $1 和 $2、缺失 $9', 'src/a.ts  鉴权'],
      ['请把以下内容翻译成英文：', '你好 世界'],
      ['没有参数的普通命令', ''],
      ['纯占位 $1 $1 $2', 'alpha beta'],
    ]
    for (const [tpl, args] of cases) {
      const serverOut = renderCommandTemplate(tpl, args)
      expect(renderCustomCommandPreview(tpl, args)).toBe(serverOut)
    }
    expect(renderCommandTemplate('审查 $1 与 $2，全文 $ARGUMENTS', 'src/a.ts 鉴权')).toBe('审查 src/a.ts 与 鉴权，全文 src/a.ts 鉴权')
    expect(renderCommandTemplate('请翻译：', '你好')).toBe('请翻译：\n\n你好')
  })

  it('项目同名覆盖用户全局，内置保留名与越界名称拒绝，UI 列表标记遮蔽', () => {
    saveCustomCommandPayload({ scope: 'user', name: 'review', description: '用户版审查', body: '用户审查 $ARGUMENTS' })
    saveCustomCommandPayload({ scope: 'project', cwd: projectDir, name: 'review', description: '项目版审查', argumentHint: '[文件]', body: '项目审查 $ARGUMENTS' })
    saveCustomCommandPayload({ scope: 'user', name: 'Translate', description: '翻译', body: '翻译：$1' })

    const merged = listMergedCustomCommands(projectDir)
    expect(merged.filter((m) => m.name === 'review')).toHaveLength(1)
    expect(merged.find((m) => m.name === 'review')?.description).toBe('项目版审查')
    expect(merged.some((m) => m.name === 'translate')).toBe(true)

    const found = findCustomCommandForExecution('review', projectDir)
    expect(found?.body).toBe('项目审查 $ARGUMENTS')

    const uiItems = listCustomCommandFilesForUi(projectDir)
    const userReview = uiItems.find((i) => i.name === 'review' && i.scope === 'user')
    expect(userReview?.shadowedByProject).toBe(true)

    expect(() => saveCustomCommandPayload({ scope: 'user', name: 'compact', body: 'x' })).toThrow()
    expect(() => saveCustomCommandPayload({ scope: 'user', name: '../bad', body: 'x' })).toThrow()
    expect(() => saveCustomCommandPayload({ scope: 'user', name: 'ok-name', body: '  ' })).toThrow()
    expect(() => saveCustomCommandPayload({ scope: 'project', cwd: '', name: 'ok-name', body: 'x' })).toThrow()

    expect(deleteCustomCommandPayload({ scope: 'user', name: 'review' }).deleted).toBe(true)
    expect(deleteCustomCommandPayload({ scope: 'user', name: 'review' }).deleted).toBe(false)
  })

  it('chatProtocol 官方 commands/list / execute / help 与管理 RPC 集成（fake sessions.prompt）', async () => {
    const promptCalls: Array<{ sessionId: string; text: string }> = []
    const fakeSessions = {
      cwdOf: (id: string) => (id === 's1' ? projectDir : undefined),
      prompt: async (sessionId: string, payload: { content?: Array<{ text?: string }> }) => {
        promptCalls.push({ sessionId, text: payload.content?.[0]?.text ?? '' })
        return { accepted: true as const }
      },
    }
    const methods = chatProtocolMethods({ sessions: fakeSessions as never })

    // 保存两个命令：带占位符 + 无占位符
    const events: Array<{ method: string; event?: string }> = []
    const unsub = eventBus.subscribe('host', (frame: { method?: string; payload?: { event?: string } }) => {
      if (frame.method === 'host/remote-event') events.push({ method: String(frame.method), event: frame.payload?.event })
    })
    await methods['customCommands.save']?.(
      { scope: 'project', sessionId: 's1', name: 'commit-msg', description: '生成提交信息', argumentHint: '[类型]', body: '按 Conventional Commits 生成提交信息：$1' },
      new AbortController().signal,
    )
    await methods['customCommands.save']?.(
      { scope: 'user', name: 'explain', description: '解释概念', body: '请用通俗例子解释下面的概念。' },
      new AbortController().signal,
    )
    unsub()

    expect(events.some((e) => e.event === 'commands/change')).toBe(true)

    const catalog = (await methods['commands/list']?.({ args: { agentId: 's1' } }, new AbortController().signal)) as Array<{ name: string; input?: { hint: string } }>
    const names = catalog.map((c) => c.name)
    expect(names).toContain('compact')
    expect(names).toContain('commit-msg')
    expect(names).toContain('explain')
    expect(catalog.find((c) => c.name === 'commit-msg')?.input?.hint).toBe('[类型]')

    // 执行带占位符命令：走 sessions.prompt，返回 success 且无报错文本
    const r1 = (await methods['commands/execute']?.({ sessionId: 's1', line: '/commit-msg feat' }, new AbortController().signal)) as { result: { kind: string } }
    expect(r1.result.kind).toBe('success')
    expect(promptCalls[promptCalls.length - 1]).toEqual({
      sessionId: 's1',
      text: '按 Conventional Commits 生成提交信息：feat',
    })

    // 执行无占位符命令带参数：参数自动追加在末尾
    await methods['commands/execute']?.({ sessionId: 's1', line: '/explain 闭包与作用域链' }, new AbortController().signal)
    expect(promptCalls[promptCalls.length - 1]!.text).toBe('请用通俗例子解释下面的概念。\n\n闭包与作用域链')

    // 未知命令报错且不发模型
    const beforeCount = promptCalls.length
    const unknown = (await methods['commands/execute']?.({ sessionId: 's1', line: '/not-exist-cmd' }, new AbortController().signal)) as { result: { kind: string } }
    expect(unknown.result.kind).toBe('error')
    expect(promptCalls.length).toBe(beforeCount)

    // /help 动态包含自定义命令
    const help = (await methods['commands/execute']?.({ sessionId: 's1', line: '/help' }, new AbortController().signal)) as { result: { text: string } }
    expect(help.result.text).toContain('/commit-msg')
    expect(help.result.text).toContain('/explain')

    // 管理列表 RPC 返回用户与项目项
    const list = (await methods['customCommands.list']?.({ sessionId: 's1' }, new AbortController().signal)) as { items: Array<{ name: string }> }
    expect(list.items.some((i) => i.name === 'commit-msg')).toBe(true)
    expect(list.items.some((i) => i.name === 'explain')).toBe(true)
  })
})
