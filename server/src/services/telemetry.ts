/**
 * 使用埋点（P9-08，opt-in、本地）。
 *
 * 默认关闭；`telemetry.set({enabled:true})` 后才记录。只写本地 JSONL，
 * 不发起任何网络请求。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface TelemetryEvent {
  type: string
  props?: Record<string, unknown>
  at: number
}

const FILE = path.join(ensureDataDir(), 'telemetry.jsonl')
let enabled = false
let events: TelemetryEvent[] = load()

function load(): TelemetryEvent[] {
  try {
    return fs
      .readFileSync(FILE, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as TelemetryEvent)
  } catch {
    return []
  }
}

function persist(): void {
  safeAtomicWriteFileSync(FILE, `${events.map((item) => JSON.stringify(item)).join('\n')}\n`, 'telemetry')
}

export function telemetryEnabled(): boolean {
  return enabled
}

export function setTelemetryEnabled(value: boolean): { enabled: boolean } {
  enabled = value
  return { enabled }
}

export function recordTelemetry(type: string, props?: Record<string, unknown>): void {
  if (!enabled) return
  events.push({ type: String(type ?? ''), ...(props === undefined ? {} : { props }), at: Date.now() })
  if (events.length > 5_000) events = events.slice(-5_000)
  persist()
}

export function listTelemetry(limit = 200): { events: TelemetryEvent[] } {
  return { events: events.slice(-Math.max(1, limit)).reverse() }
}
