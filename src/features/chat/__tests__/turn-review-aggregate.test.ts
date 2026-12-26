import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAggregatedCommentsPrompt,
  fileDiffStats,
  mergeTurnChangeFiles,
  totalDiffStats,
} from '../review-aggregate-utils'
import type { TurnChangeFile } from '../turn-changes-card'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('diff 统计与多轮累计净变更合并', () => {
  it('fileDiffStats 与 totalDiffStats 汇总 +A/-D，截断文件不硬算', () => {
    const files: TurnChangeFile[] = [
      { path: 'a.ts', oldText: 'one\ntwo\n', newText: 'one\nthree\nfour\n', status: 'modified' },
      { path: 'big.ts', oldText: 'x', newText: 'y', status: 'modified', truncated: true },
    ]
    const s1 = fileDiffStats(files[0]!)
    expect(s1.added).toBe(2)
    expect(s1.removed).toBe(1)
    const total = totalDiffStats(files)
    expect(total.added).toBe(2)
    expect(total.removed).toBe(1)
  })

  it('mergeTurnChangeFiles 合并跨轮同文件改动，并剔除净零文件', () => {
    const merged = mergeTurnChangeFiles([
      [
        { path: 'src/a.ts', oldText: 'v1\n', newText: 'v2\n', status: 'modified' },
        { path: 'src/b.ts', oldText: null, newText: '临时新增\n', status: 'added' },
      ],
      [
        { path: 'src/a.ts', oldText: 'v2\n', newText: 'v3\n更多\n', status: 'modified' },
        // 第 2 轮把第 1 轮新增的 b.ts 又删了 → 净变更应为空
        { path: 'src/b.ts', oldText: '临时新增\n', newText: '', status: 'deleted' },
        { path: 'src/c.ts', oldText: null, newText: '新文件\n', status: 'added' },
      ],
    ])
    const paths = merged.map((f) => f.path)
    expect(paths).toEqual(['src/a.ts', 'src/c.ts'])
    expect(merged[0]).toMatchObject({ oldText: 'v1\n', newText: 'v3\n更多\n', status: 'modified' })
    // added 文件 oldText 规整为 null，使 RichDiffCard 的「撤销新建」走删除分支
    expect(merged[1]).toMatchObject({ oldText: null, status: 'added' })
  })
})

describe('跨文件批注提示词拼装', () => {
  it('按文件分组、保留行号标签并附可选补充说明', () => {
    const text = buildAggregatedCommentsPrompt(
      [
        { path: 'src/a.ts', label: '新第 12 行', text: '这里需要做空值保护' },
        { path: 'src/a.ts', label: '原第 5 行', text: '删除多余日志' },
        { path: 'src/b.ts', label: '新第 3 行', text: '函数名改成 camelCase' },
      ],
      '改完后跑一下单测',
    )
    expect(text).toContain('文件 `src/a.ts`：\n- 新第 12 行：这里需要做空值保护\n- 原第 5 行：删除多余日志')
    expect(text).toContain('文件 `src/b.ts`：\n- 新第 3 行：函数名改成 camelCase')
    expect(text.endsWith('补充说明：改完后跑一下单测')).toBe(true)
  })
})

describe('共享批注存储（diff-comment-store）', () => {
  async function freshStore(local?: Storage) {
    vi.resetModules()
    if (local !== undefined) vi.stubGlobal('localStorage', local)
    return import('../diff-comment-store')
  }

  function makeFakeStorage(): Storage {
    const map = new Map<string, string>()
    return {
      get length() { return map.size },
      clear: () => map.clear(),
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      key: (i: number) => [...map.keys()][i] ?? null,
      removeItem: (k: string) => { map.delete(k) },
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
    }
  }

  it('同卡 upsert 覆盖、跨卡汇总按路径+行号+内容去重、折叠不丢草稿并持久化', async () => {
    const storage = makeFakeStorage()
    const s1 = await freshStore(storage)
    const keyA1 = 'review-A-v1'
    const keyA2 = 'review-A-v2' // 同一文件不同时期快照的 ownerKey
    const keyB = 'review-B-v1'

    s1.upsertCardComment(keyA1, { sessionId: 'sess-1', path: 'src/a.ts' }, { id: 'r1', label: '新第 3 行', text: '加判空' })
    // 在另一张卡片上对同一行写了同样的批注：汇总去重只算一次
    s1.upsertCardComment(keyA2, { sessionId: 'sess-1', path: 'src/a.ts' }, { id: 'r1', label: '新第 3 行', text: '加判空' })
    s1.upsertCardComment(keyA1, { sessionId: 'sess-1', path: 'src/a.ts' }, { id: 'r2', label: '新第 4 行', text: '加日志' })
    s1.upsertCardComment(keyB, { sessionId: 'sess-1', path: 'src/b.ts' }, { id: 'r3', label: '新第 1 行', text: '改命名' })
    s1.upsertCardComment('review-B-sess2', { sessionId: 'sess-2', path: 'other.ts' }, { id: 'r4', label: '新第 2 行', text: '别的会话' })

    expect(s1.listCardComments(keyA1)).toHaveLength(2)
    const all = s1.listSessionComments('sess-1')
    expect(all).toHaveLength(3)

    // 模拟重新加载模块（页面刷新）：从 localStorage 恢复
    const s2 = await freshStore(storage)
    expect(s2.listSessionComments('sess-1')).toHaveLength(3)
    expect(s2.listCardComments(keyA1).map((c) => c.text)).toEqual(['加判空', '加日志'])

    // 按会话清空已发送项后不再出现在待发列表（跨卡片去重副本也一并清掉）
    s2.clearSessionComments('sess-1')
    expect(s2.listSessionComments('sess-1')).toHaveLength(0)
    expect(s2.listSessionComments('sess-2')).toHaveLength(1)
  })

  it('删除与清空单卡评论触发版本递增与订阅通知', async () => {
    const s = await freshStore()
    const listener = vi.fn()
    const unsub = s.subscribeComments(listener)
    s.upsertCardComment('k', { sessionId: 's', path: 'p.ts' }, { id: 'x', label: 'L1', text: 'a' })
    s.upsertCardComment('k', { sessionId: 's', path: 'p.ts' }, { id: 'x', label: 'L1', text: 'b' })
    expect(s.listCardComments('k')[0]?.text).toBe('b')
    s.removeCardComment('k', 'x')
    expect(s.listCardComments('k')).toHaveLength(0)
    s.clearCardComments('k')
    unsub()
    expect(listener).toHaveBeenCalledTimes(3)
  })
})
