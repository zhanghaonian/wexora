/**
 * mammoth 的浏览器预构建包（`mammoth/mammoth.browser.js`）没有自带类型声明。
 * 这里只声明预览器用到的 `convertToHtml` 子集。
 */
declare module 'mammoth/mammoth.browser.js' {
  export interface MammothMessage {
    type: string
    message: string
  }

  export interface MammothResult {
    value: string
    messages: MammothMessage[]
  }

  export function convertToHtml(
    input: { arrayBuffer: ArrayBuffer } | { buffer: Uint8Array } | { path: string },
    options?: Record<string, unknown>,
  ): Promise<MammothResult>
}