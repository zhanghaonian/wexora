/**
 * SSH 端口转发（P6-07）。
 *
 * 用系统 `ssh -N -L <local>:127.0.0.1:<remote> <user>@<host>` 建隧道；
 * 返回本地端口，MCP / HTTP 客户端可指向 `http://127.0.0.1:<local>`。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import { randomUUID } from 'node:crypto'

export interface Tunnel {
  id: string
  host: string
  port: number
  localPort: number
  user?: string
  pid?: number
}

const tunnels = new Map<string, { tunnel: Tunnel; proc: ChildProcess }>()

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export async function openTunnel(input: {
  host: string
  port: number
  user?: string
  localPort?: number
}): Promise<Tunnel> {
  const host = String(input.host ?? '').trim()
  const port = Number(input.port)
  if (host.length === 0 || !Number.isFinite(port) || port <= 0) throw new Error('host / port is required')
  const localPort = input.localPort ?? (await freePort())
  const target = input.user !== undefined && input.user.length > 0 ? `${input.user}@${host}` : host
  const proc = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${localPort}:127.0.0.1:${port}`, target], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const tunnel: Tunnel = {
    id: `tun-${randomUUID()}`,
    host,
    port,
    localPort,
    ...(input.user === undefined ? {} : { user: input.user }),
    ...(proc.pid === undefined ? {} : { pid: proc.pid }),
  }
  proc.stderr?.on('data', (chunk: Buffer) => {
    console.warn('[wexora-server] ssh tunnel：', chunk.toString('utf8').trim())
  })
  proc.on('exit', (code) => {
    if (code !== null && code !== 0) console.warn(`[wexora-server] ssh tunnel ${tunnel.id} 退出：${code}`)
  })
  tunnels.set(tunnel.id, { tunnel, proc })
  return tunnel
}

export function closeTunnel(id: string): boolean {
  const entry = tunnels.get(id)
  if (entry === undefined) return false
  try {
    entry.proc.kill()
  } catch {
    /* ignore */
  }
  tunnels.delete(id)
  return true
}

export function listTunnels(): { tunnels: Tunnel[] } {
  return { tunnels: [...tunnels.values()].map((entry) => ({ ...entry.tunnel })) }
}
