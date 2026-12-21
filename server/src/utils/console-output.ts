/**
 * 子进程（Windows cmd.exe / PowerShell）输出解码。
 *
 * Windows 控制台的默认代码页是 OEM 936（GBK/GB2312），而 Node 的
 * `Buffer#toString('utf-8')` 会把 GBK 字节当成 UTF-8 解码，产生大量
 * U+FFFD 乱码（例如 `'pwd' 不是内部或外部命令` 变成
 * `'pwd' �����ڲ����ⲿ����`）。工具结果一旦以乱码落库就无法恢复，
 * 所以必须在采集端按正确的代码页解码。
 *
 * 探测顺序：
 *   1. UTF-16LE BOM（PowerShell 重定向文件常见）→ UTF-16LE；
 *   2. 合法 UTF-8 → UTF-8（覆盖 chcp 65001 / Python UTF-8 模式）；
 *   3. 否则按 GBK（cp936）解码；
 *   4. 仍失败则回退 UTF-8（保留替换字符，至少不抛异常）。
 *
 * 注意：必须一次性解码完整 Buffer。按 chunk 逐段 `toString('utf-8')`
 * 会把跨 chunk 的多字节字符切断，产生额外的乱码。
 */
import { TextDecoder } from 'node:util'

const UTF8_LENIENT = new TextDecoder('utf-8', { fatal: false })
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true })
const UTF16LE = new TextDecoder('utf-16le', { fatal: false })

let GBK: TextDecoder | null = null
try {
  // 完整 ICU 构建（Node 官方包 / Electron）支持 gbk；小 ICU 构建会抛错。
  GBK = new TextDecoder('gbk', { fatal: false })
} catch {
  GBK = null
}

/** 判断 Buffer 是否是合法 UTF-8（含 BOM 之外的纯 ASCII）。 */
function isValidUtf8(buffer: Buffer): boolean {
  try {
    UTF8_STRICT.decode(buffer)
    return true
  } catch {
    return false
  }
}

/**
 * 解码一段子进程输出。
 * @param buffer 原始字节（应传入完整输出，避免多字节字符被 chunk 边界切断）
 */
export function decodeConsoleOutput(buffer: Buffer): string {
  if (buffer.length === 0) return ''

  // UTF-16LE BOM：FF FE
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return UTF16LE.decode(buffer.subarray(2))
  }

  // UTF-8 BOM：EF BB BF（TextDecoder 默认会保留 BOM，这里显式剥掉）
  const body =
    buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
      ? buffer.subarray(3)
      : buffer

  if (isValidUtf8(body)) return UTF8_LENIENT.decode(body)

  if (GBK !== null) {
    try {
      return GBK.decode(body)
    } catch {
      // 落到下面的 UTF-8 兜底
    }
  }
  return UTF8_LENIENT.decode(body)
}
