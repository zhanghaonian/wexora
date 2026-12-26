/**
 * 跑 `npm audit --json` 的小工具（门禁脚本共用）。
 *
 * 两个平台坑：
 *   1. Windows 上 npm 是 `npm.cmd`，`spawnSync` 不经过 shell 会直接 ENOENT，
 *      表现成「npm audit 没有输出」——历史上 `scripts/sca.mjs` 就因此永远 exit 2；
 *   2. 但 `shell: true` 又会在 Node 24 上触发 DEP0190（参数不转义）。
 *   所以优先用 `process.env.npm_execpath`（经 `npm run` 启动时指向 npm-cli.js）
 *   配 `process.execPath` 直接跑，只有在拿不到它时才退回 shell。
 */
import { spawnSync } from 'node:child_process'

function spawnNpm(args, options) {
  const execPath = process.env.npm_execpath
  if (typeof execPath === 'string' && execPath.length > 0) {
    return spawnSync(process.execPath, [execPath, ...args], options)
  }
  return spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    ...options,
    shell: process.platform === 'win32',
  })
}

/** 返回 `{ raw, stderr, ok }`；`raw` 已去掉 BOM 与首尾空白。 */
export function npmAuditJson(args, options = {}) {
  const result = spawnNpm(args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    raw: (result.stdout ?? '').trim().replace(/^\uFEFF/, ''),
    stderr: String(result.stderr ?? ''),
    status: result.status,
  }
}