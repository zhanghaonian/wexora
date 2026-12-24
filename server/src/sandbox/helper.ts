/**
 * 定位 OS 沙箱辅助进程（`wexora-sandbox.exe`）。
 *
 * 候选位置：
 *   1. 与编译产物同目录（`server/dist/sandbox/`）；
 *   2. 仓库内 `shell/launcher/`（开发态）；
 *   3. 打包态 `resources/sandbox/`。
 *
 * 找不到返回 undefined，调用方回退到普通 `spawn` / `fork`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function findSandboxHelper(): string | undefined {
  // P5-4：沙箱辅助进程是 Windows-only（Job Object）。macOS / Linux 上直接
  // 返回 undefined，工具回落到普通 spawn；否则打包时放一个占位 exe 会被
  // 误当成可用沙箱，运行时报错。
  if (process.platform !== 'win32') return undefined
  const here = path.dirname(fileURLToPath(import.meta.url))
  // `process.resourcesPath` 是 Electron 注入的，Node 类型里没有。
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates = [
    path.join(here, 'wexora-sandbox.exe'),
    path.join(here, '..', '..', '..', 'shell', 'launcher', 'wexora-sandbox.exe'),
    resourcesPath === undefined ? '' : path.join(resourcesPath, 'sandbox', 'wexora-sandbox.exe'),
  ].filter((item) => item.length > 0)
  return candidates.find((item) => fs.existsSync(item))
}

/**
 * 是否启用工具执行的 OS 沙箱（P0-1）。
 *
 * 默认开启；`WEXORA_TOOL_SANDBOX=0` 显式关闭（辅助进程缺失的开发环境 /
 * 排查问题时用）。辅助进程不存在时也会回退，但会打一条 warn。
 */
export function toolSandboxEnabled(): boolean {
  return process.env.WEXORA_TOOL_SANDBOX !== '0'
}