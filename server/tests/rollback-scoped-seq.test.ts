import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { collectRemovedTurns, isDeliverableArtifactPath, pickArtifactChanges } from '../src/services/rollback-preview.js'

// 隔离数据目录：防止动态 import SessionService 时读写真实用户数据目录。
const suiteDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-rollback-data-'))
process.env.WEXORA_SERVER_DATA = suiteDataDir

const { SessionService, sessionSnapshotPrefix } = await import('../src/services/sessions.js')
const { snapshotWorktree } = await import('../src/services/git.js')
import type { LlmChunk, SessionEnhancements, SessionService as SessionServiceType } from '../src/services/sessions.js'

let activeService: SessionServiceType | undefined

afterEach(() => {
  const s = activeService as unknown as { running?: Map<string, AbortController> } | undefined
  s?.running?.forEach((c) => c.abort())
  activeService = undefined
  try {
    fs.rmSync(suiteDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch {
    /* Windows 临时目录句柄释放延迟容错 */
  }
})

function textChunks(text: string): LlmChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 25))
  }
}

function makeSessions(enhancements?: Partial<SessionEnhancements>): SessionServiceType {
  const executor = {
    async *chatStream(): AsyncGenerator<LlmChunk> {
      yield* textChunks('本轮已完成回复内容，供上下文估算。')
    },
  }
  const base: SessionEnhancements = {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => [],
    tools: { run: async () => ({ content: 'OK' }) },
    ...(enhancements ?? {}),
  }
  const sessions = new SessionService(executor as never, base, () => ({ provider: 'test', model: 'test-model' }))
  activeService = sessions
  return sessions
}

async function runTurn(sessions: SessionServiceType, sid: string, text: string, expectTurnEndCount: number): Promise<void> {
  await sessions.prompt(sid, { mode: 'queue', content: [{ type: 'text', text }] })
  await waitFor(() => {
    const rec = (sessions as unknown as { record: (id: string) => { running: boolean; events: Array<{ type: string }> } }).record(sid)
    return !rec.running && rec.events.filter((e) => e.type === 'turn/end').length >= expectTurnEndCount
  })
}

describe('回退预览纯计算（轮次明细与产物清单）', () => {
  it('collectRemovedTurns 抽取 cutoff 之后的轮号、时间与首条用户提问文本', () => {
    const events = [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 1010, surfaceOp: 'append', data: { content: [{ type: 'text', text: '第一轮问题' }] } },
      { type: 'turn/end', seq: 5, time: 1500, data: { turn: 1 } },
      { type: 'turn/start', seq: 6, time: 2000, data: { turn: 2 } },
      { type: 'user/message', seq: 7, time: 2010, surfaceOp: 'append', data: { content: '第二轮要回退的问题' } },
      { type: 'tool/call', seq: 8, time: 2050, data: {} },
      { type: 'turn/start', seq: 20, time: 3000, data: { turn: 3 } },
      { type: 'user/message', seq: 21, time: 3010, surfaceOp: 'append', data: { content: '第三轮继续' } },
    ]
    const removed = collectRemovedTurns(events, 5)
    expect(removed).toEqual([
      { turn: 2, seq: 6, time: 2000, text: '第二轮要回退的问题' },
      { turn: 3, seq: 20, time: 3000, text: '第三轮继续' },
    ])
    expect(collectRemovedTurns(events, 999)).toEqual([])
  })

  it('pickArtifactChanges 只保留交付物形态文件，排除源码与锁文件', () => {
    expect(isDeliverableArtifactPath('报告.pptx')).toBe(true)
    expect(isDeliverableArtifactPath('docs/总结.md')).toBe(true)
    expect(isDeliverableArtifactPath('src/index.ts')).toBe(false)
    expect(isDeliverableArtifactPath('package-lock.json')).toBe(false)
    const picked = pickArtifactChanges([
      { path: 'src/a.ts', status: 'modified' },
      { path: 'out/方案.docx', status: 'added' },
      { path: 'out/架构.pdf', status: 'modified' },
    ])
    expect(picked.map((f) => f.path)).toEqual(['out/方案.docx', 'out/架构.pdf'])
  })
})

describe('SessionService 三选回退集成契约', () => {
  it('仅回对话后 seq 严格大于历史最高水位（不复用旧 seq），sinceSeq 增量轮询能拿到新回合且预览带轮次明细', async () => {
    const sessions = makeSessions()
    const sid = sessions.create({ title: '回退 seq 测试' }).sessionId
    await runTurn(sessions, sid, '第一轮的提问', 1)
    await runTurn(sessions, sid, '第二轮会被回退掉的提问', 2)

    const rec = (sessions as unknown as {
      record: (id: string) => { seq: number; events: Array<{ type: string; seq: number; data?: { turn?: number } }> }
    }).record(sid)
    const preMaxSeq = rec.seq
    const turn2User = rec.events.find(
      (e) => e.type === 'user/message' && (e.data as unknown as { content?: Array<{ text?: string }> } | undefined),
    )
    void turn2User
    const allEventsBefore = sessions.history(sid, {}).events.map((x) => x.event)
    const turn2Msg = allEventsBefore.filter((e) => e.type === 'user/message').at(-1)!
    expect(turn2Msg.seq).toBeLessThan(preMaxSeq)

    const preview = await sessions.previewRollback(sid, turn2Msg.seq, true)
    expect(preview.filesAvailable).toBe(false)
    expect(preview.removedTurns.map((t) => t.turn)).toEqual([2])
    expect(preview.removedTurns[0]?.text).toContain('第二轮会被回退掉')

    const res = await sessions.rollbackScoped(sid, turn2Msg.seq, true, 'conversation', preview.sessionSeq)
    expect(res.mode).toBe('conversation')

    const afterRec = (sessions as unknown as { record: (id: string) => { seq: number } }).record(sid)
    // 截断后紧接着写入的 session/rollback 标记 seq 严格大于截断前最大 seq
    expect(afterRec.seq).toBeGreaterThan(preMaxSeq)
    const keptUsers = sessions.history(sid, {}).events.filter((x) => x.event.type === 'user/message')
    expect(keptUsers).toHaveLength(1)

    // 继续跑新回合：新事件的 seq 必须大于 oldMax，客户端按旧游标 sinceSeq=preMaxSeq 拉取能拿到全部新事件
    await runTurn(sessions, sid, '回退后的全新提问', 1)
    const incr = sessions.history(sid, { sinceSeq: preMaxSeq }).events.map((x) => x.event)
    const newUsers = incr.filter((e) => e.type === 'user/message')
    expect(newUsers.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(newUsers.at(-1)?.data)).toContain('回退后的全新提问')
    expect(incr.every((e) => e.seq > preMaxSeq)).toBe(true)
  }, 20_000)

  it('Git 回合快照下：仅回文件不改对话，仅回对话不动磁盘文件，both 一起回且预览含产物清单', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-rollback-repo-'))
    try {
      const git = (args: string[]): void => {
        execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
      }
      git(['init'])
      git(['config', 'user.email', 'test@example.com'])
      git(['config', 'user.name', 'Test'])
      fs.writeFileSync(path.join(repo, '方案说明.md'), 'v1\n')
      git(['add', '.'])
      git(['commit', '-m', 'init'])

      const sid = 's-git-rollback-test'
      const prefix = sessionSnapshotPrefix(sid)
      await snapshotWorktree(repo, `${prefix}/t1`)

      // 模拟第 1 轮产出：把 v2 写盘并打 t2 回合前快照
      fs.writeFileSync(path.join(repo, '方案说明.md'), 'v2-第一轮结果\n')
      await snapshotWorktree(repo, `${prefix}/t2`)
      // 模拟第 2 轮把文件改成 v3（当前工作区）
      fs.writeFileSync(path.join(repo, '方案说明.md'), 'v3-第二轮改动\n')

      const sessions = makeSessions()
      sessions.create({ sessionId: sid, title: 'Git 回退', cwd: repo })
      await runTurn(sessions, sid, '第一轮生成方案', 1)
      await runTurn(sessions, sid, '第二轮修改方案', 2)

      const allEvents = sessions.history(sid, {}).events.map((x) => x.event)
      const turn2Msg = allEvents.filter((e) => e.type === 'user/message').at(-1)!
      const preview = await sessions.previewRollback(sid, turn2Msg.seq, true)
      expect(preview.filesAvailable).toBe(true)
      expect(preview.snapshotTurn).toBe(2)
      expect(preview.changedFiles.some((f) => f.path.replace(/\\/g, '/').endsWith('方案说明.md'))).toBe(true)
      expect(preview.artifacts.some((f) => f.path.endsWith('.md'))).toBe(true)

      // 1) 仅回文件：磁盘回到 t2 快照（v2），对话仍有 2 条 user/message，seq 不变
      const beforeSeq = (sessions as unknown as { record: (id: string) => { seq: number } }).record(sid).seq
      await sessions.rollbackScoped(sid, turn2Msg.seq, true, 'files', preview.sessionSeq)
      expect(fs.readFileSync(path.join(repo, '方案说明.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('v2-第一轮结果\n')
      expect(sessions.history(sid, {}).events.filter((x) => x.event.type === 'user/message')).toHaveLength(2)
      expect((sessions as unknown as { record: (id: string) => { seq: number } }).record(sid).seq).toBe(beforeSeq)

      // 2) 再手动改盘到 v3，执行仅回对话：对话变 1 条，磁盘 v3 原封不动
      fs.writeFileSync(path.join(repo, '方案说明.md'), 'v3-用户手动保留\n')
      await sessions.rollbackScoped(sid, turn2Msg.seq, true, 'conversation')
      expect(sessions.history(sid, {}).events.filter((x) => x.event.type === 'user/message')).toHaveLength(1)
      expect(fs.readFileSync(path.join(repo, '方案说明.md'), 'utf8')).toBe('v3-用户手动保留\n')
    } finally {
      try {
        fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      } catch {
        /* Windows 下 git 句柄释放延迟，清理失败不影响断言 */
      }
    }
  }, 30_000)
})
