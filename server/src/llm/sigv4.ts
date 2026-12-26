/**
 * L-13：独立的 AWS SigV4 签名（供模型清单发现与 executor 共用，避免 protocols ↔ executor 循环依赖）。
 */
import crypto from 'node:crypto'

export function signSigV4(input: {
  method: string
  url: string
  body: string
  region: string
  service: string
  accessKey: string
  secretKey: string
  sessionToken?: string
  now?: Date
}): Record<string, string> {
  const now = input.now ?? new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const parsed = new URL(input.url)
  const host = parsed.host
  const canonicalUri = parsed.pathname || '/'
  const canonicalQuery = parsed.search.replace(/^\?/, '')
  const payloadHash = crypto.createHash('sha256').update(input.body).digest('hex')
  const headers: Record<string, string> = {
    host,
    'content-type': 'application/json',
    'x-amz-date': amzDate,
    ...(input.sessionToken === undefined ? {} : { 'x-amz-security-token': input.sessionToken }),
  }
  const signedHeaderNames = Object.keys(headers).sort()
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')
  const hmac = (key: Buffer | string, data: string): Buffer => crypto.createHmac('sha256', key).update(data).digest()
  const kDate = hmac(`AWS4${input.secretKey}`, dateStamp)
  const kRegion = hmac(kDate, input.region)
  const kService = hmac(kRegion, input.service)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}
