import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationDeduper,
  evaluateNotification,
  isQuietHoursActive,
  mergeNotificationSettings,
  normalizeNotificationSettings,
  sanitizeNotifyPayload,
} from '../../../../shell/src/notification-policy'
import {
  cleanReleaseNotes,
  classifyUpdateError,
  compareVersions,
  mergeUpdateSettings,
  normalizeUpdateSettings,
} from '../../../../shell/src/update-policy'
import { NotificationEventTracker } from '../notification-monitor'
import type { NeedsMeItem } from '../needs-me-utils'
import { PollHub } from '../../shared/poll-hub'

describe('notification-policy', () => {
  it('partial merge keeps untouched category flags and normalizes invalid times', () => {
    const current = normalizeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS)
    const next = mergeNotificationSettings(current, {
      enabled: false,
      quietHoursStart: '25:99',
      quietHoursEnd: '7:05',
      categories: { approval: false },
      extra: 'ignored',
    } as never)
    expect(next.enabled).toBe(false)
    expect(next.quietHoursStart).toBe('22:00')
    expect(next.quietHoursEnd).toBe('08:00')
    expect(next.categories.approval).toBe(false)
    expect(next.categories.question).toBe(true)
    expect(next).not.toHaveProperty('extra')
  })

  it('quiet hours supports overnight windows and treats equal endpoints as off', () => {
    const base = { quietHoursStart: '22:00', quietHoursEnd: '08:00' }
    expect(isQuietHoursActive(base, new Date(2026, 11, 25, 23, 30))).toBe(true)
    expect(isQuietHoursActive(base, new Date(2026, 11, 25, 6, 59))).toBe(true)
    expect(isQuietHoursActive(base, new Date(2026, 11, 25, 22, 0))).toBe(true)
    expect(isQuietHoursActive(base, new Date(2026, 11, 25, 8, 0))).toBe(false)
    expect(isQuietHoursActive(base, new Date(2026, 11, 25, 12, 0))).toBe(false)
    expect(isQuietHoursActive({ quietHoursStart: '08:00', quietHoursEnd: '12:00' }, new Date(2026, 11, 25, 10, 0))).toBe(true)
    expect(isQuietHoursActive({ quietHoursStart: '22:00', quietHoursEnd: '22:00' }, new Date(2026, 11, 25, 22, 30))).toBe(false)
  })

  it('evaluateNotification enforces master switch, category, focus and quiet hours; force bypasses only non-master rules', () => {
    const settings = normalizeNotificationSettings({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quietHoursEnabled: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
    })
    const night = new Date(2026, 11, 25, 23, 0)
    expect(evaluateNotification(settings, { category: 'turnComplete', windowFocused: false, now: night })).toEqual({ ok: false, reason: 'quiet-hours' })
    expect(evaluateNotification(settings, { category: 'turnComplete', windowFocused: true, now: new Date(2026, 11, 25, 12, 0) })).toEqual({ ok: false, reason: 'window-focused' })
    expect(evaluateNotification(settings, { category: 'turnComplete', windowFocused: true, force: true, now: night })).toEqual({ ok: true, silent: false })

    const muted = mergeNotificationSettings(settings, { sound: false })
    expect(evaluateNotification(muted, { category: 'turnComplete', windowFocused: false, now: new Date(2026, 11, 25, 12, 0) })).toEqual({ ok: true, silent: true })

    const approvalOff = mergeNotificationSettings(settings, { categories: { approval: false } })
    expect(evaluateNotification(approvalOff, { category: 'approval', windowFocused: false, now: new Date(2026, 11, 25, 12, 0) })).toEqual({ ok: false, reason: 'category-disabled' })
    expect(evaluateNotification(mergeNotificationSettings(settings, { enabled: false }), { category: 'approval', force: true })).toEqual({ ok: false, reason: 'disabled' })
  })

  it('sanitizes payload length, control characters and invalid category/action', () => {
    const payload = sanitizeNotifyPayload({
      title: '  标题\n\r\u0007 测试  ' + 'x'.repeat(120),
      body: '第一行\n第二行 ' + 'y'.repeat(300),
      category: 'bogus' as never,
      key: ' k1 ',
      action: { type: 'session', sessionId: '' } as never,
    })
    expect(payload.title.startsWith('标题 测试')).toBe(true)
    expect(payload.title.length).toBeLessThanOrEqual(80)
    expect(payload.body.length).toBeLessThanOrEqual(220)
    expect(payload.body).not.toContain('\n')
    expect(payload.category).toBe('turnComplete')
    expect(payload.action).toBeUndefined()
  })

  it('deduper enforces TTL and bounded LRU eviction', () => {
    const deduper = new NotificationDeduper(1_000, 2)
    expect(deduper.checkAndMark('a', 0)).toBe(true)
    expect(deduper.checkAndMark('a', 999)).toBe(false)
    expect(deduper.checkAndMark('a', 1_001)).toBe(true)
    // maxEntries=2，插入 b 后再插 c 淘汰最旧的 a（c、b 仍在缓存内应去重，a 已被淘汰可重新发送）
    expect(deduper.checkAndMark('b', 1_002)).toBe(true)
    expect(deduper.checkAndMark('c', 1_003)).toBe(true)
    expect(deduper.checkAndMark('c', 1_004)).toBe(false)
    expect(deduper.checkAndMark('b', 1_004)).toBe(false)
    expect(deduper.checkAndMark('a', 1_005)).toBe(true)
    expect(deduper.checkAndMark(undefined, 1_006)).toBe(true)
    expect(deduper.checkAndMark(undefined, 1_007)).toBe(true)
  })
})

describe('update-policy', () => {
  it('cleans GitHub release HTML/markdown noise and truncates oversized bodies', () => {
    const raw = [
      '<!-- internal note -->',
      '## 0.2.0',
      '<p>修复 &amp; 改进</p>',
      '<ul><li>支持 A</li><li>支持 B</li></ul>',
      '![badge](https://img.shields.io/badge/x-y)',
      '[查看详情](https://example.com/a)',
    ].join('\n')
    const cleaned = cleanReleaseNotes(raw)!
    expect(cleaned).not.toContain('internal note')
    expect(cleaned).not.toContain('<li>')
    expect(cleaned).not.toContain('img.shields.io')
    expect(cleaned).toContain('修复 & 改进')
    expect(cleaned).toContain('- 支持 A')
    expect(cleaned).toContain('查看详情 (https://example.com/a)')
    expect(cleanReleaseNotes('   ')).toBeUndefined()
    expect(cleanReleaseNotes('a'.repeat(100), 40)!.length).toBeLessThanOrEqual(60)
  })

  it('classifies update errors into actionable kinds without leaking ENOENT paths to users', () => {
    expect(classifyUpdateError(new Error('ENOENT: no such file C:\\Users\\x\\app-update.yml')).kind).toBe('unsupported')
    expect(classifyUpdateError(new Error('getaddrinfo ENOTFOUND github.com')).kind).toBe('network')
    expect(classifyUpdateError(new Error('New version sha512 checksum mismatch')).kind).toBe('checksum')
    expect(classifyUpdateError(new Error('VerifyUpdateCodeSignature failed')).kind).toBe('signature')
    expect(classifyUpdateError(new Error('HTTP 404 Not Found')).kind).toBe('not-found')
    expect(classifyUpdateError(new Error('ENOSPC no space left')).kind).toBe('disk')
  })

  it('compares semver including prerelease precedence and merges update settings safely', () => {
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0)
    expect(compareVersions('v2.0.0', '2.0.0')).toBe(0)
    expect(compareVersions('1.2.0', '1.10.0')).toBeLessThan(0)

    const defaults = normalizeUpdateSettings({ channel: 'nightly', autoDownload: 'yes' })
    expect(defaults.channel).toBe('stable')
    expect(defaults.autoDownload).toBe(false)
    const merged = mergeUpdateSettings(defaults, { channel: 'beta', autoDownload: true })
    expect(merged.channel).toBe('beta')
    expect(merged.autoDownload).toBe(true)
    expect(merged.autoCheck).toBe(true)
  })
})

describe('NotificationEventTracker', () => {
  const item = (key: string, kind: 'question' | 'approval' = 'approval'): NeedsMeItem =>
    kind === 'approval'
      ? {
          kind: 'approval', key, sessionId: 's1', sessionTitle: '工程会话', approvalId: key,
          toolName: 'run_command', command: undefined, createdAt: 1, questions: undefined,
        } as unknown as NeedsMeItem
      : ({
          kind: 'question', key, sessionId: 's1', sessionTitle: '工程会话', rpcId: key,
          questions: [{ question: '选哪个方案？' }], detached: false, createdAt: 1,
        } as unknown as NeedsMeItem)

  it('baselines startup state and emits only true→false non-blocked main-session completions once', () => {
    const tracker = new NotificationEventTracker(() => 1000)
    expect(tracker.ingestRunning([{ id: 'a', running: true, displayTitle: '任务 A' }, { id: 'done', running: false, displayTitle: '已完成' }])).toEqual([])

    const first = tracker.ingestRunning([
      { id: 'a', running: false, displayTitle: '任务 A', updatedAt: 10 },
      { id: 'done', running: false, displayTitle: '已完成', updatedAt: 11 },
      { id: 'b', running: false, displayTitle: '等审批', pendingInteraction: 'approval', updatedAt: 12 },
      { id: 'child', running: false, displayTitle: '子代理', origin: 'subagent', parentId: 'a', updatedAt: 13 },
    ])
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ sessionId: 'a', sessionTitle: '任务 A' })
    expect(tracker.ingestRunning([{ id: 'a', running: false, updatedAt: 10 }])).toEqual([])

    // blockedSessionIds 命中的会话不重复播完成通知
    tracker.ingestRunning([{ id: 'c', running: true, updatedAt: 14 }])
    expect(tracker.ingestRunning([{ id: 'c', running: false, updatedAt: 15 }], new Set(['c']))).toEqual([])
  })

  it('ignores stale pending items on first fetch and only reports newly appearing keys once', () => {
    const tracker = new NotificationEventTracker()
    expect(tracker.ingestPending([item('old-1')])).toEqual([])
    expect(tracker.ingestPending([item('old-1')])).toEqual([])
    const fresh = tracker.ingestPending([item('old-1'), item('q-new', 'question')])
    expect(fresh).toHaveLength(1)
    expect(fresh[0]).toMatchObject({ kind: 'question', key: 'q-new' })
    expect(tracker.ingestPending([item('old-1'), item('q-new', 'question')])).toEqual([])
  })
})

describe('PollHub background subscriptions', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps background entries polling while hidden, while ordinary UI entries pause', async () => {
    vi.useFakeTimers()
    let visible = true
    const hub = new PollHub({ isVisible: () => visible })
    let uiCalls = 0
    let bgCalls = 0
    const offUi = hub.subscribe('ui-only', () => { uiCalls += 1 }, 1_000, () => undefined)
    const offBg = hub.subscribe('needs-me-bg', () => { bgCalls += 1; return [] }, 1_000, () => undefined, { background: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(uiCalls).toBe(1)
    expect(bgCalls).toBe(1)

    visible = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(uiCalls).toBe(1)
    expect(bgCalls).toBe(4)

    offUi()
    offBg()
    hub.dispose()
  })
})
