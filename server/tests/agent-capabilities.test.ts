import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { detectImageMeta } from '../src/utils/imageMeta.js'
import { toSendKeysLiteral, parseKeyCombo } from '../src/services/computer.js'
import { findBrowserExecutable, BrowserCdp } from '../src/services/browserCdp.js'
import { normalizeBrowserUrl } from '../src/services/browser.js'
import { buildCapabilityGuidance } from '../src/services/capabilityGuidance.js'
import { buildDesignHtml, wrapCustomHtml, blocksToPrintHtml } from '../src/services/designRender.js'
import {
  generateImage,
  resolveImageBackend,
  openaiImageEndpoint,
  geminiGenerateContentEndpoint,
} from '../src/services/imageGen.js'
import { writeDocx, writeXlsx, writePptx, chartSvg, PPTX_THEMES } from '../src/services/officeWrite.js'

// ------------------------------------------------------------------ 最小 ZIP 解包（同步，供测试验证 OOXML）

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('EOCD not found')
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  const out = new Map<string, Buffer>()
  for (let n = 0; n < count; n += 1) {
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const nameLength = buf.readUInt16LE(offset + 28)
    const extraLength = buf.readUInt16LE(offset + 30)
    const commentLength = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(start, start + compressedSize)
    out.set(name, method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw))
    offset += 46 + nameLength + extraLength + commentLength
  }
  return out
}

const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const tempDirs: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-cap-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('图片元信息识别', () => {
  it('识别 PNG 魔数与尺寸', () => {
    const meta = detectImageMeta(PIXEL_PNG)
    expect(meta.mimeType).toBe('image/png')
    expect(meta.ext).toBe('png')
    expect(meta.width).toBe(1)
    expect(meta.height).toBe(1)
  })

  it('识别 JPEG 尺寸（SOF0 段）', () => {
    const jpg = Buffer.alloc(32)
    jpg[0] = 0xff; jpg[1] = 0xd8
    jpg[2] = 0xff; jpg[3] = 0xc0
    jpg.writeUInt16BE(17, 4)
    jpg[6] = 0x08
    jpg.writeUInt16BE(480, 7)
    jpg.writeUInt16BE(640, 9)
    jpg[18] = 0xff; jpg[19] = 0xd9
    const meta = detectImageMeta(jpg)
    expect(meta.mimeType).toBe('image/jpeg')
    expect(meta.width).toBe(640)
    expect(meta.height).toBe(480)
  })
})

describe('电脑键盘输入纯函数', () => {
  it('特殊 SendKeys 字符转义且换行变为 ENTER', () => {
    const out = toSendKeysLiteral('a+b(1){x}\n下一行')
    expect(out).toContain('{PLUS}')
    expect(out).toContain('{LPAREN}')
    expect(out).toContain('{{}')
    expect(out).toContain('{ENTER}')
    expect(out).toContain('下一行')
  })

  it('解析友好按键与组合键为虚拟键码', () => {
    expect(parseKeyCombo('{ENTER}')?.vk).toBe(0x0d)
    expect(parseKeyCombo('ctrl+c')).toEqual({ vk: 0x43, modifiers: [0x11] })
    expect(parseKeyCombo('CTRL+SHIFT+S')).toEqual({ vk: 0x53, modifiers: [0x11, 0x10] })
    expect(parseKeyCombo('alt+f4')).toEqual({ vk: 0x73, modifiers: [0x12] })
    expect(parseKeyCombo('win+d')).toEqual({ vk: 0x44, modifiers: [0x5b] })
    expect(parseKeyCombo('arrowdown')?.vk).toBe(0x28)
    expect(parseKeyCombo('ctrl+notakey')).toBeNull()
    expect(parseKeyCombo('')).toBeNull()
  })
})

describe('浏览器 URL 归一化与浏览器发现', () => {
  it('保留显式 http，裸域名公网补 https、本机补 http，拒绝危险协议', () => {
    expect(normalizeBrowserUrl('http://Example.com/a')).toBe('http://Example.com/a')
    expect(normalizeBrowserUrl('example.com')).toBe('https://example.com')
    expect(normalizeBrowserUrl('127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080/x')
    expect(normalizeBrowserUrl('javascript:alert(1)')).toBe('')
    expect(normalizeBrowserUrl('file:///C:/Windows/win.ini')).toBe('')
  })

  it('能在本机找到 Chromium 系浏览器（无则返回 undefined 不抛错）', () => {
    const found = findBrowserExecutable()
    if (process.platform === 'win32' && found !== undefined) {
      expect(found.toLowerCase()).toMatch(/msedge\.exe$|chrome\.exe$/)
    }
  })

  it('BrowserCdp 暴露高层方法（不启动浏览器）', () => {
    for (const method of ['navigate', 'snapshot', 'clickTarget', 'fill', 'selectOption', 'press', 'waitFor', 'screenshot', 'printPdf', 'uploadFiles', 'tabs', 'newTab', 'switchTab', 'closeTab']) {
      expect(typeof (BrowserCdp.prototype as unknown as Record<string, unknown>)[method]).toBe('function')
    }
  })
})

describe('能力指引按工具面动态裁剪', () => {
  it('只包含可用工具对应的工作流段落', () => {
    const onlyBrowser = buildCapabilityGuidance([{ name: 'browser_cdp' }])
    expect(onlyBrowser).toContain('## 浏览器自动化')
    expect(onlyBrowser).not.toContain('## 电脑桌面操作')
    expect(onlyBrowser).not.toContain('image_generate')
    expect(onlyBrowser).not.toContain('design_render`')

    const full = buildCapabilityGuidance(['design_render', 'image_generate', 'office_write', 'browser_cdp', 'computer_use'])
    expect(full).toContain('## 视觉设计与图片创作')
    expect(full).toContain('## 文件与办公交付物')
    expect(full).toContain('## 浏览器自动化')
    expect(full).toContain('## 电脑桌面操作')
    expect(buildCapabilityGuidance(['read_file'])).toBe('')
  })
})

describe('设计模板与 HTML 安全包装', () => {
  it('内置模板转义用户输入并带完整 SVG/CSS 结构', () => {
    const html = buildDesignHtml({ template: 'poster', theme: 'ink', title: '<script>alert(1)</script>', badge: '标签', items: [{ title: 'A&B', value: '99' }] })
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('A&amp;B')
    expect(html).toContain('99')
  })

  it('片段 HTML 注入 base href 与字体样式，完整 HTML 不重复包 body', () => {
    const wrapped = wrapCustomHtml('<h1>你好</h1>', { baseDir: tempDir(), title: '测试' })
    expect(wrapped).toContain('<base href="file:///')
    expect(wrapped).toContain('<h1>你好</h1>')
    const full = wrapCustomHtml('<!doctype html><html><head></head><body><main>ok</main></body></html>', { baseDir: tempDir() })
    expect(full).toContain('<base href=')
    expect(full.match(/<body>/g)?.length).toBe(1)
  })

  it('办公块转打印 HTML 支持分页与表格', () => {
    const html = blocksToPrintHtml('季度报告', [{ text: '第一章', level: 1 }, { type: 'table', headers: ['A'], rows: [[1]] }, { type: 'pagebreak' }])
    expect(html).toContain('季度报告')
    expect(html).toContain('<th>A</th>')
    expect(html).toContain('break-after:page')
  })
})

describe('文生图端点与凭据解析', () => {
  it('端点拼接兼容 baseURL / 完整路径 / chat completions 后缀', () => {
    expect(openaiImageEndpoint('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/images/generations')
    expect(openaiImageEndpoint('https://api.openai.com/v1/chat/completions')).toBe('https://api.openai.com/v1/images/generations')
    expect(openaiImageEndpoint('https://api.openai.com/v1/images/generations', true)).toBe('https://api.openai.com/v1/images/edits')
    expect(geminiGenerateContentEndpoint('https://generativelanguage.googleapis.com/v1beta', 'gemini-2.5-flash-image')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
    )
  })

  it('优先使用图像设置与已配置 LLM 提供方凭据', () => {
    const llm = {
      resolveRoute: (provider: string) => ({
        api: provider === 'gemini' ? 'gemini-generateContent' : 'openai-completions',
        baseURL: provider === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.openai.com/v1',
        apiKey: `${provider}-key`,
        models: provider === 'gemini' ? [{ id: 'gemini-2.5-flash-image' }] : [{ id: 'gpt-image-1' }],
      }),
    }
    const fromLlm = resolveImageBackend(
      { prompt: 'x', path: 'x.png' },
      { llm, settingsValue: (ns) => (ns === 'image-generation' ? { provider: 'gemini' } : { providers: {} }) },
    )
    expect('kind' in fromLlm && fromLlm.kind).toBe('gemini')
    expect('model' in fromLlm && fromLlm.model).toBe('gemini-2.5-flash-image')

    const explicit = resolveImageBackend(
      { prompt: 'x', path: 'x.png', apiKey: 'explicit-key', model: 'gpt-image-1' },
      { llm },
    )
    expect('apiKey' in explicit && explicit.apiKey).toBe('explicit-key')
  })
})

describe('文生图 API 本地 mock 集成', () => {
  async function withMockServer(handler: http.RequestListener, fn: (baseUrl: string, received: Array<{ url: string; contentType: string; body: Buffer }>) => Promise<void>): Promise<void> {
    const received: Array<{ url: string; contentType: string; body: Buffer }> = []
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        received.push({ url: req.url ?? '', contentType: String(req.headers['content-type'] ?? ''), body: Buffer.concat(chunks) })
        handler(req, res)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      await fn(`http://127.0.0.1:${port}`, received)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('gpt-image 请求不发送 response_format，支持多图落盘与尺寸识别', async () => {
    const dir = tempDir()
    await withMockServer(
      (req, res) => {
        if (req.url === '/img1.png') {
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(PIXEL_PNG)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: PIXEL_PNG.toString('base64'), revised_prompt: 'better prompt' }] }))
      },
      async (baseUrl, received) => {
        const out = path.join(dir, 'out.png')
        const result = await generateImage({
          prompt: '一只猫',
          path: out,
          url: `${baseUrl}/v1/images/generations`,
          apiKey: 'test-key',
          model: 'gpt-image-1',
          count: 2,
        })
        expect(result.ok).toBe(true)
        expect(result.paths?.length).toBe(2)
        expect(fs.existsSync(path.join(dir, 'out-2.png'))).toBe(true)
        expect(result.width).toBe(1)
        expect(result.mimeType).toBe('image/png')
        const body = JSON.parse(received[0]!.body.toString('utf8')) as Record<string, unknown>
        expect('response_format' in body).toBe(false)
        expect(body.n).toBe(2)
      },
    )
  })

  it('参考图走 multipart edits 上传图像二进制', async () => {
    const dir = tempDir()
    const ref = path.join(dir, 'ref.png')
    fs.writeFileSync(ref, PIXEL_PNG)
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: PIXEL_PNG.toString('base64') }] }))
      },
      async (baseUrl, received) => {
        const result = await generateImage({
          prompt: '改成蓝色背景',
          path: path.join(dir, 'edit.png'),
          url: `${baseUrl}/v1/images/generations`,
          apiKey: 'test-key',
          model: 'gpt-image-1',
          referencePaths: [ref],
        })
        expect(result.ok).toBe(true)
        expect(received[0]!.url).toContain('/images/edits')
        expect(received[0]!.contentType).toContain('multipart/form-data')
        expect(received[0]!.body.includes(PIXEL_PNG)).toBe(true)
      },
    )
  })

  it('Gemini 原生接口解析 inlineData 图像块', async () => {
    const dir = tempDir()
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'done' }, { inlineData: { mimeType: 'image/png', data: PIXEL_PNG.toString('base64') } }] } }] }))
      },
      async (baseUrl, received) => {
        const result = await generateImage({
          prompt: '画一只水彩鲸鱼',
          path: path.join(dir, 'gemini.png'),
          provider: 'gemini',
          model: 'gemini-2.5-flash-image',
          size: '1536x1024',
          url: `${baseUrl}/v1beta/models/gemini-2.5-flash-image:generateContent`,
          apiKey: 'g-key',
        })
        expect(result.ok).toBe(true)
        const body = JSON.parse(received[0]!.body.toString('utf8')) as { generationConfig?: { imageConfig?: { aspectRatio?: string } } }
        expect(body.generationConfig?.imageConfig?.aspectRatio).toBe('3:2')
      },
    )
  })
})

describe('Office 生成器增强（ZIP + OOXML 结构）', () => {
  it('DOCX 嵌入图片、多级标题、引用、页眉页脚与页码', () => {
    const dir = tempDir()
    const png = path.join(dir, 'pic.png')
    fs.writeFileSync(png, PIXEL_PNG)
    const file = path.join(dir, 'report.docx')
    writeDocx(
      file,
      [
        { text: '一级标题', level: 1 },
        { text: '二级标题', level: 2 },
        { text: '引用说明', type: 'quote' },
        { type: 'table', headers: ['列A', '列B'], rows: [['值1', 2]] },
        { type: 'image', path: png, widthCm: 10 },
        { type: 'pagebreak' },
      ],
      { title: '测试报告', pageNumbers: true },
    )
    const entries = readZipEntries(fs.readFileSync(file))
    expect(entries.has('word/media/image1.png')).toBe(true)
    expect(entries.has('word/header1.xml')).toBe(true)
    expect(entries.has('word/footer1.xml')).toBe(true)
    const docXml = entries.get('word/document.xml')!.toString('utf8')
    expect(docXml).toContain('Heading2')
    expect(docXml).toContain('<w:drawing>')
    expect(entries.get('word/_rels/document.xml.rels')!.toString('utf8')).toContain('relationships/image')
  })

  it('XLSX 支持公式、货币/百分比格式、合并标题与自动筛选', () => {
    const dir = tempDir()
    const file = path.join(dir, 'sheet.xlsx')
    writeXlsx(file, [
      {
        name: '销售明细',
        title: '季度销售汇总',
        headers: ['产品', '收入', '占比'],
        rows: [
          ['A', 1000, 0.4],
          ['B', 1500, 0.6],
          ['合计', '=SUM(B2:B3)', { formula: 'SUM(C2:C3)', format: 'percent' }],
        ],
        columnFormats: ['text', 'currency', 'percent'],
      },
    ])
    const entries = readZipEntries(fs.readFileSync(file))
    const s1 = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8')
    expect(s1).toContain('<f>SUM(B2:B3)</f>')
    expect(s1).toContain('<mergeCell ref="A1:C1"/>')
    expect(s1).toContain('<autoFilter')
    expect(entries.get('xl/workbook.xml')!.toString('utf8')).toContain('fullCalcOnLoad="1"')
  })

  it('PPTX 支持图片版式、指标卡、原生图表与演讲者备注', () => {
    const dir = tempDir()
    const png = path.join(dir, 'cover.png')
    fs.writeFileSync(png, PIXEL_PNG)
    const file = path.join(dir, 'deck.pptx')
    expect(Object.keys(PPTX_THEMES).length).toBeGreaterThanOrEqual(10)
    writePptx(
      file,
      [
        { title: '封面', layout: 'cover' },
        { title: '图文页', image: png, imageCaption: '图 1', bullets: ['要点一', '要点二'], notes: '这页讲重点' },
        { title: '指标', layout: 'metrics', metrics: [{ value: '99%', label: '达成率' }] },
        { title: '趋势', layout: 'chart', chart: { type: 'bar', labels: ['1月', '2月'], values: [10, 20] } },
        { title: '折线', layout: 'chart', chart: { type: 'line', labels: ['1月', '2月'], values: [10, 20] } },
      ],
      'business',
    )
    const entries = readZipEntries(fs.readFileSync(file))
    const s2 = entries.get('ppt/slides/slide2.xml')!.toString('utf8')
    expect(s2).toContain('<p:pic>')
    expect(s2).not.toContain('WEXORA')
    expect(entries.get('ppt/slides/_rels/slide2.xml.rels')!.toString('utf8')).toContain('relationships/image')
    expect(entries.get('ppt/notesSlides/notesSlide2.xml')!.toString('utf8')).toContain('这页讲重点')
    expect(entries.get('ppt/slides/slide3.xml')!.toString('utf8')).toContain('99%')
    expect(entries.get('ppt/slides/slide4.xml')!.toString('utf8')).toContain('name="Bar0"')
    expect(entries.get('ppt/slides/slide5.xml')!.toString('utf8')).toContain('straightConnector1')
  })

  it('SVG 图表支持多系列负值柱状与环形图', () => {
    const bar = chartSvg({ type: 'bar', title: '收支', labels: ['A', 'B'], values: [], series: [{ name: '收入', values: [10, -5] }, { name: '支出', values: [8, 6] }] })
    expect(bar).toContain('#4f7cff')
    expect(bar).toContain('收入')
    const donut = chartSvg({ type: 'donut', title: '占比', labels: ['甲', '乙'], values: [60, 40] })
    expect(donut).toContain('60.0%')
    expect(donut).toContain('合计')
  })
})
