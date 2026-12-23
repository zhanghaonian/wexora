/**
 * 启动性能归因（P3-6）。
 *
 * 对齐 FastPlan 的「日志锚点 + 分段计时」：
 *   - 每个阶段打一个锚点（名称 + 相对启动的耗时）；
 *   - 慢段（> 阈值）在快照里标 `slow`，便于回归；
 *   - `host.startupProfile` 暴露给设置页 / 诊断。
 *
 * 只测服务端；Electron 壳的阶段由 `shell/src/main.ts` 单独打日志。
 */

export interface StartupStage {
  name: string
  /** 相对 `server:start` 的毫秒数。 */
  atMs: number
  /** 相对上一阶段的毫秒数。 */
  durationMs: number
  /** 是否超过慢段阈值。 */
  slow: boolean
}

export interface StartupProfile {
  startedAt: number
  totalMs: number
  stages: StartupStage[]
  slowStages: string[]
}

const SLOW_MS = Number(process.env.WEXORA_STARTUP_SLOW_MS ?? 500)

class StartupProfiler {
  private readonly startedAt = Date.now()
  private lastAt = this.startedAt
  private readonly stages: StartupStage[] = []

  /** 打一个锚点；同名阶段只记第一次（避免重复调用）。 */
  mark(name: string): void {
    if (this.stages.some((stage) => stage.name === name)) return
    const now = Date.now()
    this.stages.push({
      name,
      atMs: now - this.startedAt,
      durationMs: now - this.lastAt,
      slow: now - this.lastAt >= SLOW_MS,
    })
    this.lastAt = now
  }

  snapshot(): StartupProfile {
    return {
      startedAt: this.startedAt,
      totalMs: Date.now() - this.startedAt,
      stages: this.stages.map((stage) => ({ ...stage })),
      slowStages: this.stages.filter((stage) => stage.slow).map((stage) => stage.name),
    }
  }
}

export const startupProfiler = new StartupProfiler()
