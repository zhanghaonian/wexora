/**
 * 零依赖图片元信息识别：MIME、尺寸与扩展名。
 * 支持 PNG / JPEG / GIF / WebP，供图片生成、Office 嵌入和预览统一使用。
 */

export interface ImageMeta {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/svg+xml'
  ext: 'png' | 'jpg' | 'gif' | 'webp' | 'svg'
  width?: number
  height?: number
}

export function detectImageMeta(buffer: Buffer, fallbackMime = 'image/png'): ImageMeta {
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1] as number
      if (marker === 0xff) {
        offset += 1
        continue
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      const segmentLength = buffer.readUInt16BE(offset + 2)
      if (segmentLength < 2) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 9 <= buffer.length) {
        return {
          mimeType: 'image/jpeg',
          ext: 'jpg',
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        }
      }
      offset += 2 + segmentLength
    }
    return { mimeType: 'image/jpeg', ext: 'jpg' }
  }
  if (buffer.length >= 10 && (buffer.toString('ascii', 0, 6) === 'GIF89a' || buffer.toString('ascii', 0, 6) === 'GIF87a')) {
    return { mimeType: 'image/gif', ext: 'gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16)
    if (chunk === 'VP8X') {
      return {
        mimeType: 'image/webp',
        ext: 'webp',
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
      }
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return {
        mimeType: 'image/webp',
        ext: 'webp',
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      }
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      return {
        mimeType: 'image/webp',
        ext: 'webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      }
    }
    return { mimeType: 'image/webp', ext: 'webp' }
  }
  const head = buffer.subarray(0, 256).toString('utf8').trimStart()
  if (head.startsWith('<svg') || head.startsWith('<?xml')) {
    return { mimeType: 'image/svg+xml', ext: 'svg' }
  }
  const known = fallbackMime as ImageMeta['mimeType']
  return {
    mimeType: known.startsWith('image/') ? known : 'image/png',
    ext: known.includes('jpeg') ? 'jpg' : known.includes('webp') ? 'webp' : 'png',
  }
}

export function mimeToImageExtension(mimeType: string): string {
  const normalized = mimeType.toLowerCase()
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return '.jpg'
  if (normalized.includes('webp')) return '.webp'
  if (normalized.includes('gif')) return '.gif'
  if (normalized.includes('svg')) return '.svg'
  return '.png'
}
