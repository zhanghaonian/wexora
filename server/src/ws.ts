/**
 * 极简 WebSocket 服务端（仅服务框架的下行事件流）。
 *
 * 浏览器客户端的两条下行（`/api/events.mux` / `/api/events.host`）是
 * **只收不发**的 WebSocket：客户端在 `open` 后不发任何帧，只解析服务端推的
 * `ServerRequest` 文本帧。所以这里只需要实现「握手 + 推文本帧 + 处理 ping/close」，
 * 不引入 `ws` 依赖（打包后 server/dist 进 asar，外部依赖解析不到）。
 *
 * 协议要点（RFC 6455）：
 *   - 握手：`Sec-WebSocket-Accept = base64(sha1(key + GUID))`；
 *   - 服务端 → 客户端的帧不掩码；客户端 → 服务端的帧必须掩码，要解；
 *   - ping(0x9) 要回 pong(0xA)，close(0x8) 要回 close 后断开。
 */
import crypto from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 下行链路只收 ping/close，单帧载荷给个硬上限，防止恶意 / 损坏帧撑爆内存。 */
const MAX_FRAME_PAYLOAD = 1024 * 1024
const MAX_BUFFER_BYTES = 4 * 1024 * 1024

/**
 * 下行背压阈值与宽限（C-5：与 `server.ts` 的 `openSse` 对齐成同一套策略）。
 *
 * `write()` 返回 false 只说明内核缓冲暂时满了。旧实现一超 4MB 就立刻断开，
 * 瞬时抖动（GC、一次大批量投影帧）就会误杀连接；这里先给 30s 宽限，仍不
 * 下降才断开，既避免慢客户端把服务端内存拖爆，也不误杀健康连接。
 */
const MAX_PENDING_BYTES = 4 * 1024 * 1024
const SLOW_GRACE_MS = 30_000

/** 一条已建立的下行连接。 */
export interface WsDownlink {
  /** 推一帧文本（ServerRequest 的 JSON）。 */
  send(text: string): void
  /** 主动断开。 */
  close(): void
  readonly closed: boolean
}

/** 一条双向连接（终端用）：既能推帧，也能收到客户端发来的文本帧。 */
export interface WsLink {
  /** 推一帧文本。 */
  send(text: string): void
  /** 主动断开。 */
  close(): void
  readonly closed: boolean
  /** 收到客户端文本帧。 */
  onMessage(listener: (text: string) => void): () => void
  /** 连接关闭。 */
  onClose(listener: () => void): () => void
}

/**
 * 把一个 upgrade 请求升级成**双向**连接（终端用）。
 *
 * 与 `acceptDownlink` 的区别：这里会把客户端发来的文本帧交给 `onMessage`，
 * 而不是一律忽略——终端要收 `{type:'write', data}` 这类输入。
 */
export function acceptLink(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onOpen: (link: WsLink) => void,
): void {
  const sock = socket as Socket
  const key = req.headers['sec-websocket-key']
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  if (upgrade !== 'websocket' || typeof key !== 'string' || key.length === 0) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const accept = crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
  )
  sock.setNoDelay(true)

  let closed = false
  const messageListeners = new Set<(text: string) => void>()
  const closeListeners = new Set<() => void>()

  const link: WsLink = {
    send(text: string): void {
      if (closed) return
      const ok = writeFrame(sock, 0x1, Buffer.from(text, 'utf8'))
      if (!ok && sock.writableLength > 4 * 1024 * 1024) {
        closed = true
        sock.end()
      }
    },
    close(): void {
      if (closed) return
      closed = true
      try {
        writeFrame(sock, 0x8, Buffer.alloc(0))
      } catch {
        /* 对端已经走了 */
      }
      sock.end()
      for (const listener of [...closeListeners]) listener()
      messageListeners.clear()
      closeListeners.clear()
    },
    get closed(): boolean {
      return closed
    },
    onMessage(listener): () => void {
      messageListeners.add(listener)
      return () => {
        messageListeners.delete(listener)
      }
    },
    onClose(listener): () => void {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
  }

  let buffer = head
  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_BUFFER_BYTES) {
      link.close()
      return
    }
    for (const frame of takeFrames()) handleFrame(frame)
  }
  socket.on('data', onData)
  socket.on('error', () => {
    link.close()
    socket.off('data', onData)
  })
  socket.on('close', () => {
    link.close()
    socket.off('data', onData)
  })
  onOpen(link)

  function handleFrame(frame: { opcode: number; payload: Buffer }): void {
    switch (frame.opcode) {
      case 0x8:
        link.close()
        return
      case 0x9:
        if (!closed) writeFrame(sock, 0xa, frame.payload)
        return
      case 0xa:
        return
      case 0x1:
        // 文本帧：交给上层（终端输入）。
        for (const listener of [...messageListeners]) listener(frame.payload.toString('utf8'))
        return
      default:
        return
    }
  }

  function takeFrames(): Array<{ opcode: number; payload: Buffer }> {
    const out: Array<{ opcode: number; payload: Buffer }> = []
    while (true) {
      const buf = buffer
      if (buf.length < 2) break
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let length = buf[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buf.length < offset + 2) break
        length = buf.readUInt16BE(offset)
        offset += 2
      } else if (length === 127) {
        if (buf.length < offset + 8) break
        const big = buf.readBigUInt64BE(offset)
        if (big > BigInt(MAX_FRAME_PAYLOAD)) {
          socket.destroy()
          return out
        }
        length = Number(big)
        offset += 8
      }
      const maskLength = masked ? 4 : 0
      if (buf.length < offset + maskLength + length) break
      let payload = buf.subarray(offset + maskLength, offset + maskLength + length)
      if (masked) {
        const mask = buf.subarray(offset, offset + 4)
        const unmasked = Buffer.allocUnsafe(length)
        for (let index = 0; index < length; index += 1) {
          unmasked[index] = payload[index] ^ mask[index & 3]
        }
        payload = unmasked
      }
      buffer = buf.subarray(offset + maskLength + length)
      out.push({ opcode, payload })
    }
    return out
  }
}

/** 把一个 upgrade 请求升级成下行连接；不是 WebSocket 握手就销毁 socket。 */
export function acceptDownlink(req: IncomingMessage, socket: Duplex, head: Buffer, onOpen: (link: WsDownlink) => void): void {
  const sock = socket as Socket
  const key = req.headers['sec-websocket-key']
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  if (upgrade !== 'websocket' || typeof key !== 'string' || key.length === 0) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const accept = crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
  )
  sock.setNoDelay(true)

  let closed = false
  // 慢客户端宽限计时：0 表示当前不在「缓冲超阈值」状态。
  let slowSince = 0
  const link: WsDownlink = {
    send(text: string): void {
      if (closed) return
      const ok = writeFrame(sock, 0x1, Buffer.from(text, 'utf8'))
      // 背压：write 返回 false 说明内核缓冲已满。排队但设上限，超过上限的
      // 慢客户端先给宽限，仍不下降才断开，避免 ws 流无限堆积拖垮服务端。
      const buffered = sock.writableLength
      if (!ok && buffered > MAX_PENDING_BYTES) {
        if (slowSince === 0) slowSince = Date.now()
        else if (Date.now() - slowSince > SLOW_GRACE_MS) {
          closed = true
          sock.end()
        }
      } else if (buffered < MAX_PENDING_BYTES / 2) {
        slowSince = 0
      }
    },
    close(): void {
      if (closed) return
      closed = true
      try {
        writeFrame(sock, 0x8, Buffer.alloc(0))
      } catch {
        /* 对端已经走了 */
      }
      sock.end()
    },
    get closed(): boolean {
      return closed
    },
  }

  // 握手后首帧就带来的数据（正常为空）也要喂给解析器。
  let buffer = head
  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_BUFFER_BYTES) {
      socket.destroy()
      return
    }
    for (const frame of takeFrames()) handleFrame(frame)
  }
  socket.on('data', onData)
  socket.on('error', () => {
    closed = true
    socket.off('data', onData)
  })
  socket.on('close', () => {
    closed = true
    socket.off('data', onData)
  })
  onOpen(link)

  /** 处理一帧客户端发来的数据（下行链路里预期只有 ping/close）。 */
  function handleFrame(frame: { opcode: number; payload: Buffer }): void {
    switch (frame.opcode) {
      case 0x8:
        link.close()
        return
      case 0x9:
        if (!closed) writeFrame(sock, 0xa, frame.payload)
        return
      case 0xa:
        return
      default:
        // 客户端不该发文本/二进制；忽略，保持下行纯净。
        return
    }
  }

  /** 从缓冲里逐个取出完整的客户端帧（含掩码解析）。 */
  function takeFrames(): Array<{ opcode: number; payload: Buffer }> {
    const out: Array<{ opcode: number; payload: Buffer }> = []
    while (true) {
      const buf = buffer
      if (buf.length < 2) break
      const fin = (buf[0] & 0x80) !== 0
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let length = buf[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buf.length < offset + 2) break
        length = buf.readUInt16BE(offset)
        offset += 2
      } else if (length === 127) {
        if (buf.length < offset + 8) break
        const big = buf.readBigUInt64BE(offset)
        if (big > BigInt(MAX_FRAME_PAYLOAD)) {
          // 声称超大载荷：直接断链，别把内存喂给对方。
          socket.destroy()
          return out
        }
        length = Number(big)
        offset += 8
      }
      const maskLength = masked ? 4 : 0
      if (buf.length < offset + maskLength + length) break
      let payload = buf.subarray(offset + maskLength, offset + maskLength + length)
      if (masked) {
        const mask = buf.subarray(offset, offset + 4)
        const unmasked = Buffer.allocUnsafe(length)
        for (let index = 0; index < length; index += 1) {
          unmasked[index] = payload[index] ^ mask[index & 3]
        }
        payload = unmasked
      }
      buffer = buf.subarray(offset + maskLength + length)
      void fin
      out.push({ opcode, payload })
    }
    return out
  }
}

/** 写一帧服务端帧（不掩码）；返回底层 write 是否接受（false = 有背压）。 */
function writeFrame(socket: Socket, opcode: number, payload: Buffer): boolean {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  return socket.write(Buffer.concat([header, payload]))
}
