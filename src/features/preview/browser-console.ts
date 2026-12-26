/**
 * 右栏内嵌浏览器 Console / 运行时错误抓取与反馈格式化（清单第 10 项缺口补齐）。
 *
 * 抓取方式：通过既有桌面壳 `window.wexora.browserFrameEval`（主进程
 * `WebFrameMain.executeJavaScript`，仅允许直接子 iframe）把轻量 hook 注入网页
 * `window`，拦截 `console.error` / `console.warn`，并监听 `window` 的 `error`
 * （含运行时异常与 `<script>`/`<img>` 资源加载失败）与 `unhandledrejection`。
 * 日志保存在页面内 `window.__wexoraConsoleCapture.logs`（上限 200 条，相邻同文本合并计数），
 * 宿主按 2s 轮询读回纯 JSON 快照；页面刷新 / 跳转后由 `onLoad` 重新注入。
 *
 * 不附加 CDP Debugger，因此不会触发 Electron 的「正在调试此页面」提示条，也不用改壳层。
 */

import type { PickedElementInfo } from './element-picker'

export type ConsoleLevel = 'error' | 'warn' | 'exception' | 'rejection'

export interface ConsoleLogEntry {
  seq: number
  level: ConsoleLevel
  text: string
  time: number
  count: number
}

export interface ConsoleSnapshot {
  installed: boolean
  logs: ConsoleLogEntry[]
}

const LEVELS = new Set<string>(['error', 'warn', 'exception', 'rejection'])

/** 注入幂等 hook 脚本（重复注入不会重复包装 console）。 */
export function buildConsoleHookScript(): string {
  return `(() => {
    try {
      const existing = window.__wexoraConsoleCapture;
      if (existing && existing.installedAt) return { installed: true, count: existing.logs.length };
      const MAX_ITEMS = 200;
      const state = { installedAt: Date.now(), seq: 0, logs: [] };
      const safeText = (v, depth, seen) => {
        try {
          if (typeof v === 'string') return v;
          if (v instanceof Error) return (v.stack || (v.name + ': ' + v.message)).split('\\n').slice(0, 6).join(' | ');
          if (v === null || typeof v !== 'object') return String(v);
          if (depth > 2 || seen.indexOf(v) >= 0) return Object.prototype.toString.call(v);
          seen.push(v);
          if (Array.isArray(v)) return '[' + v.slice(0, 12).map((x) => safeText(x, depth + 1, seen)).join(', ') + ']';
          const keys = Object.keys(v).slice(0, 12);
          return '{' + keys.map((k) => k + ': ' + safeText(v[k], depth + 1, seen)).join(', ') + '}';
        } catch (e) { return String(v); }
      };
      const push = (level, text) => {
        const clean = String(text || '').replace(/\\u0000/g, '').trim().slice(0, 1200);
        if (!clean) return;
        const now = Date.now();
        const last = state.logs[state.logs.length - 1];
        if (last && last.level === level && last.text === clean) {
          last.count += 1;
          last.time = now;
          return;
        }
        state.logs.push({ seq: ++state.seq, level, text: clean, time: now, count: 1 });
        if (state.logs.length > MAX_ITEMS) state.logs.splice(0, state.logs.length - MAX_ITEMS);
      };
      for (const level of ['error', 'warn']) {
        const orig = console[level];
        if (typeof orig !== 'function') continue;
        console[level] = function () {
          const args = Array.prototype.slice.call(arguments);
          try { push(level, args.map((a) => safeText(a, 0, [])).join(' ')); } catch (e) {}
          return orig.apply(this, args);
        };
      }
      window.addEventListener('error', (ev) => {
        try {
          const t = ev.target;
          if (t && t !== window && t.tagName) {
            const url = t.src || t.href || '';
            push('error', '[资源加载失败] <' + String(t.tagName).toLowerCase() + '> ' + String(url));
            return;
          }
          const where = ev.filename ? (' (' + String(ev.filename).split('/').slice(-2).join('/') + ':' + (ev.lineno || 0) + ')') : '';
          push('exception', String(ev.message || 'Uncaught runtime error') + where);
        } catch (e) {}
      });
      window.addEventListener('unhandledrejection', (ev) => {
        try { push('rejection', 'Unhandled promise rejection: ' + safeText(ev.reason, 0, [])); } catch (e) {}
      });
      window.__wexoraConsoleCapture = state;
      return { installed: true, count: 0 };
    } catch (e) { return { installed: false, error: String(e) }; }
  })()`
}

/** 只读拉取当前日志快照（纯 JSON 可结构化克隆）。 */
export function buildConsoleReadScript(): string {
  return `(() => {
    const s = window.__wexoraConsoleCapture;
    if (!s || !Array.isArray(s.logs)) return { installed: false, logs: [] };
    return {
      installed: true,
      logs: s.logs.map((x) => ({ seq: Number(x.seq) || 0, level: String(x.level), text: String(x.text), time: Number(x.time) || 0, count: Number(x.count) || 1 })),
    };
  })()`
}

/** 清空已抓取的日志（保留 hook 继续监听新日志）。 */
export function buildConsoleClearScript(): string {
  return `(() => {
    const s = window.__wexoraConsoleCapture;
    if (s && Array.isArray(s.logs)) s.logs.length = 0;
    return { cleared: true };
  })()`
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined
}

/** 对桥返回的 unknown 结果做防御性校验与归一。 */
export function normalizeConsoleSnapshot(raw: unknown): ConsoleSnapshot {
  const r = asRecord(raw)
  if (r === undefined) return { installed: false, logs: [] }
  const installed = r.installed === true
  const rawLogs = Array.isArray(r.logs) ? r.logs : []
  const logs: ConsoleLogEntry[] = []
  for (const item of rawLogs) {
    const obj = asRecord(item)
    if (obj === undefined) continue
    const text = typeof obj.text === 'string' ? obj.text.slice(0, 1200) : ''
    if (text.trim().length === 0) continue
    const level = LEVELS.has(String(obj.level)) ? (obj.level as ConsoleLevel) : 'error'
    logs.push({
      seq: typeof obj.seq === 'number' ? obj.seq : logs.length + 1,
      level,
      text,
      time: typeof obj.time === 'number' ? obj.time : 0,
      count: typeof obj.count === 'number' && obj.count > 0 ? Math.min(9999, obj.count) : 1,
    })
  }
  return { installed, logs: logs.slice(-200) }
}

export function filterConsoleLogs(logs: readonly ConsoleLogEntry[], mode: 'all' | 'error'): ConsoleLogEntry[] {
  if (mode === 'all') return [...logs]
  return logs.filter((l) => l.level !== 'warn')
}

export function summarizeConsoleLogs(logs: readonly ConsoleLogEntry[]): { total: number; errors: number; warnings: number } {
  let errors = 0
  let warnings = 0
  for (const l of logs) {
    if (l.level === 'warn') warnings += 1
    else errors += 1
  }
  return { total: logs.length, errors, warnings }
}

function levelTag(level: ConsoleLevel): string {
  if (level === 'warn') return '[WARN]'
  if (level === 'exception') return '[异常]'
  if (level === 'rejection') return '[Promise]'
  return '[ERROR]'
}

export interface FormatConsoleFeedbackOptions {
  pageUrl: string
  logs: readonly ConsoleLogEntry[]
  note?: string
  includeElements?: boolean
  elements?: readonly PickedElementInfo[]
  maxLogs?: number
}

/** 把日志（可选连同已选元素）格式化为发给模型的紧凑 Markdown 反馈。 */
export function formatConsoleFeedbackMarkdown(opts: FormatConsoleFeedbackOptions): string {
  const filtered = opts.logs.slice(-(opts.maxLogs ?? 40))
  const counts = summarizeConsoleLogs(opts.logs)
  const lines: string[] = [
    '请根据以下页面 Console 报错与运行日志定位并修复问题：',
    `- 页面地址：${opts.pageUrl || '（未知地址）'}`,
    `- 日志规模：共 ${counts.total} 条（错误/异常 ${counts.errors} · 警告 ${counts.warnings}）${opts.logs.length > filtered.length ? `，下面列出最近 ${filtered.length} 条` : ''}`,
  ]

  const withElements = opts.includeElements === true && Array.isArray(opts.elements) && opts.elements.length > 0
  if (withElements) {
    lines.push('', `相关页面元素（已选取 ${opts.elements!.length} 个）：`)
    opts.elements!.slice(0, 10).forEach((el, idx) => {
      lines.push(`${idx + 1}. 选择器 \`${el.selector.replace(/`/g, '')}\`（\`${el.tag}\`）${el.text ? `：${el.text.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`)
    })
  }

  if (filtered.length > 0) {
    lines.push('', 'Console 日志：', '```text')
    for (const entry of filtered) {
      const repeat = entry.count > 1 ? ` (×${entry.count})` : ''
      lines.push(`${levelTag(entry.level)} ${entry.text.replace(/```/g, '`\\`\\`')}${repeat}`)
    }
    lines.push('```')
  }

  const note = opts.note?.trim()
  lines.push(
    '',
    `我的修改要求：${note && note.length > 0 ? note : '请结合报错堆栈定位到对应前端源码文件，做最小修改修复；改完简要列出修改文件与原因。'}`,
  )
  const full = lines.join('\n')
  return full.length > 12_000 ? `${full.slice(0, 12_000)}\n（内容过长已截断）` : full
}

export function formatConsoleTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
