/**
 * 五大核心能力增强工具：视觉设计 / 文生图 / 办公与 PDF / 浏览器自动化 / 电脑操作。
 *
 * 通过 `registry.register(def, { overwrite: true })` 覆盖旧的同名最小实现，
 * 并新增 `design_render` 与 `computer_use` 两个高层闭环工具。权限在 `toolPermissions.ts` 登记。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ToolDefinition, ToolRegistry, ToolResult } from './registry.js'
import {
  writeDocx,
  writeCsv,
  writePptx,
  writeXlsx,
  PPTX_THEMES,
  chartSvg,
  writeSvg,
  type PptxSlide,
  type PptxPreset,
  type PptxThemeId,
  type XlsxSheet,
  type XlsxColumnFormat,
  type XlsxCellValue,
  type DocxBlock,
} from '../services/officeWrite.js'
import { buildDesignHtml, wrapCustomHtml, blocksToPrintHtml, renderHtmlToFile, type DesignTemplateId, type DesignThemeId } from '../services/designRender.js'
import { generateImage, openaiImageEndpoint } from '../services/imageGen.js'
import { withBrowser, closeBrowser, type BrowserCdp } from '../services/browserCdp.js'
import { openBrowser, normalizeBrowserUrl } from '../services/browser.js'
import { mouseClick, mouseMove, mouseDrag, mouseScroll, typeText, pressKey, focusWindow, desktopInfo } from '../services/computer.js'
import { captureScreen, recordScreen } from '../services/screenshot.js'
import { listWindows, clickWindow, listUiElements, uiElementAction, type UiActionKind } from '../services/windows.js'
import { assertToolNetworkTarget } from '../services/networkPolicy.js'
import { ToolError } from '../services/urlGuard.js'

export interface CapabilityToolDeps {
  registry: ToolRegistry
  llm?: {
    resolveRoute(provider: string): {
      api: string
      baseURL: string
      apiKey?: string
      models?: Array<{ id: string }>
    }
  }
  credentials?: { resolve(ref: string): string | undefined }
  settingsValue?: (ns: string) => unknown
}

function ok(output: unknown, content: string, image?: { data: string; mimeType: string }): ToolResult {
  return { output, content, ...(image === undefined ? {} : { image }) }
}

function fail(code: string, error: unknown): ToolResult {
  if (error instanceof ToolError) {
    return { content: error.message, isError: true, error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } }
  }
  const message = error instanceof Error ? error.message : String(error)
  const effective = typeof code === 'string' && code.length > 0 ? code : 'TOOL_FAILED'
  return { content: message, isError: true, error: { code: effective, message } }
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function objectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
    : []
}

function defaultRelativePath(subdir: string, prefix: string, ext: string): string {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  return `${subdir.replace(/\\/g, '/')}/${prefix}-${stamp}.${ext}`
}

function resolveOptionalPath(registry: ToolRegistry, value: unknown, fallbackRelative: string): string {
  return registry.resolvePath(typeof value === 'string' && value.trim() !== '' ? value : fallbackRelative)
}

/** 校验浏览器导航 URL：http(s) 过域名 allowlist + SSRF（允许回环便于本地调试），file:// 仅允许工作区内文件。 */
async function assertNavigableUrl(rawUrl: string, workspaceRoot: string): Promise<string> {
  const normalized = normalizeBrowserUrl(rawUrl)
  if (normalized.length === 0) {
    if (/^file:\/\//i.test(rawUrl.trim())) {
      const fileUrl = new URL(rawUrl.trim())
      const filePath = path.resolve(decodeURIComponent(fileUrl.pathname.replace(/^\/([A-Za-z]:)/, '$1')))
      const root = path.resolve(workspaceRoot)
      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        throw new ToolError('PATH_OUT_OF_BOUNDS', 'file:// 浏览器打开仅允许工作区内的 HTML 文件')
      }
      return pathToFileURL(filePath).href
    }
    throw new ToolError('INVALID_ARGUMENTS', '只支持 http:// 或 https:// 地址（file:// 仅限工作区内文件）')
  }
  const checked = await assertToolNetworkTarget(normalized, { allowLoopback: true })
  return checked.toString()
}

function snapshotSummary(snap: import('../services/browserCdp.js').SnapshotResult): string {
  const lines = snap.elements.map((e) => {
    const label = String(e.text ?? '') || String(e.label ?? '')
    const value = typeof e.value === 'string' && e.value !== '' ? ` value=${JSON.stringify(e.value.slice(0, 40))}` : ''
    return `${e.ref} ${e.tag}/${e.role}${e.type !== undefined ? `(${e.type})` : ''} "${label.slice(0, 70)}"${value} @(${e.x},${e.y} ${e.width}x${e.height})${e.disabled === true ? ' [disabled]' : ''}`
  })
  const body = lines.join('\n')
  const textPreview = snap.text.length > 6_000 ? `${snap.text.slice(0, 6_000)}\n…（正文共 ${snap.text.length} 字，可用 text / selector 继续读取）` : snap.text
  return `页面：${snap.title}（${snap.url}）\n可交互/标题元素（${snap.elements.length} 个，后续 click/fill 可直接传 ref，如 "e3"）：\n${body}\n\n正文摘录：\n${textPreview}`
}

export function registerEnhancedCapabilityTools(deps: CapabilityToolDeps): void {
  const { registry } = deps

  // ------------------------------------------------------------ 设计渲染
  const designRenderTool: ToolDefinition = {
    name: 'design_render',
    group: 'design',
    timeoutMs: 120_000,
    description:
      '高质量视觉设计渲染器：内置海报 poster、社媒卡片 social-card、信息图 infographic、横幅封面 cover、UI 界面稿 ui-mockup、品牌视觉板 brand-board 六种模板，' +
      '也支持自定义 HTML（html 或工作区 html_path，可用相对路径引用本地图片）。输出 PNG / JPEG / PDF，自动保留可编辑 HTML，' +
      '并自动检测文字截断/超出版心、把预览图回给你检查。做中文海报、UI 稿、精确排版优先用它而不是文生图模型。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出文件路径（相对工作区，如 output/poster.png；扩展名按 format 自动校正）' },
        template: { type: 'string', enum: ['poster', 'social-card', 'infographic', 'cover', 'ui-mockup', 'brand-board'] },
        theme: { type: 'string', enum: ['minimal', 'dark-tech', 'editorial', 'gradient', 'fresh', 'ink'] },
        format: { type: 'string', enum: ['png', 'jpeg', 'pdf'] },
        width: { type: 'integer', description: '画布宽度 px（默认随模板：海报 1080、封面 1600、UI 1440）' },
        height: { type: 'integer', description: '画布高度 px（默认随模板）' },
        scale: { type: 'integer', description: '导出清晰度倍数 1-3（默认 2，模型预览固定为 1x 小图）' },
        full_page: { type: 'boolean' },
        transparent: { type: 'boolean', description: 'PNG 透明背景' },
        quality: { type: 'integer' },
        landscape: { type: 'boolean', description: 'PDF 横向' },
        page_size: { type: 'string', enum: ['A4', 'Letter', 'A3', '16:9'] },
        save_html: { type: 'boolean', description: '同时保存同名 .html 源文件（默认 true）' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        body: { type: 'string', description: '正文或说明文字' },
        badge: { type: 'string', description: '角标/胶囊标签文字' },
        footer: { type: 'string' },
        accent: { type: 'string', description: '主色（如 #2F6BFF）' },
        background: { type: 'string', description: '背景色或 CSS 渐变' },
        button_text: { type: 'string' },
        url: { type: 'string', description: '封面角标文字或 UI 地址栏 URL' },
        css: { type: 'string', description: '自定义 HTML 渲染时附加的 CSS' },
        html: { type: 'string', description: '自定义 HTML（片段或完整文档），提供后覆盖 template' },
        html_path: { type: 'string', description: '工作区内已有 HTML 文件路径' },
        items: {
          type: 'array',
          description: '模板数据项：卡片/指标/列表/色板（按模板不同读取 title/label/value/text/color/tag/image）',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
              title: { type: 'string' },
              text: { type: 'string' },
              color: { type: 'string' },
              tag: { type: 'string' },
              image: { type: 'string', description: '图片路径（相对工作区或绝对路径）' },
            },
          },
        },
      },
      required: ['path'],
    },
    run: async (args) => {
      try {
        const rawPath = str(args.path).trim()
        if (rawPath === '') return fail('INVALID_TOOL_ARGS', 'path 不能为空')
        const format = args.format === 'jpeg' ? 'jpeg' : args.format === 'pdf' ? 'pdf' : 'png'
        const ext = format === 'pdf' ? '.pdf' : format === 'jpeg' ? '.jpg' : '.png'
        const stemPath = rawPath.replace(/\.(png|jpe?g|pdf|html?)$/i, '')
        const target = registry.resolvePath(`${stemPath}${ext}`)
        const baseDir = registry.workspaceRoot()
        const template = (typeof args.template === 'string' ? args.template : 'poster') as DesignTemplateId
        const theme = (typeof args.theme === 'string' ? args.theme : 'minimal') as DesignThemeId
        const defaultSizes: Record<DesignTemplateId, { width: number; height: number }> = {
          poster: { width: 1080, height: 1440 },
          'social-card': { width: 1080, height: 1440 },
          infographic: { width: 1200, height: 1500 },
          cover: { width: 1600, height: 900 },
          'ui-mockup': { width: 1440, height: 900 },
          'brand-board': { width: 1600, height: 1000 },
        }
        const size = defaultSizes[template] ?? defaultSizes.poster
        const width = Math.max(200, Math.min(6000, Math.round(num(args.width, size.width))))
        const height = Math.max(200, Math.min(8000, Math.round(num(args.height, size.height))))

        let html: string
        let htmlBaseDir = baseDir
        if (typeof args.html_path === 'string' && args.html_path.trim() !== '') {
          const htmlFile = registry.resolvePath(args.html_path.trim())
          if (!fs.existsSync(htmlFile)) return fail('FILE_NOT_FOUND', `html_path 不存在：${args.html_path}`)
          html = wrapCustomHtml(fs.readFileSync(htmlFile, 'utf8'), {
            baseDir: path.dirname(htmlFile),
            title: str(args.title, 'Design'),
            ...(typeof args.css === 'string' ? { css: args.css } : {}),
          })
          htmlBaseDir = path.dirname(htmlFile)
        } else if (typeof args.html === 'string' && args.html.trim() !== '') {
          html = wrapCustomHtml(args.html, {
            baseDir,
            title: str(args.title, 'Design'),
            ...(typeof args.background === 'string' ? { background: args.background } : {}),
            ...(typeof args.css === 'string' ? { css: args.css } : {}),
          })
        } else {
          const items: Array<Record<string, unknown>> = objectArray(args.items).map((item) => ({
            ...item,
            ...(typeof item.image === 'string' && item.image.trim() !== '' && !/^(https?:|data:|file:)/i.test(item.image)
              ? { image: registry.resolvePath(item.image) }
              : {}),
          }))
          // buildDesignHtml 对相对图片按 baseDir 解析：若模板 items 已解析成绝对路径则原样使用。
          void htmlBaseDir
          html = buildDesignHtml({
            template,
            theme,
            title: args.title === undefined ? undefined : str(args.title),
            subtitle: args.subtitle === undefined ? undefined : str(args.subtitle),
            body: args.body === undefined ? undefined : str(args.body),
            badge: args.badge === undefined ? undefined : str(args.badge),
            footer: args.footer === undefined ? undefined : str(args.footer),
            accent: args.accent === undefined ? undefined : str(args.accent),
            background: args.background === undefined ? undefined : str(args.background),
            buttonText: args.button_text === undefined ? undefined : str(args.button_text),
            url: args.url === undefined ? undefined : str(args.url),
            items: items.map((item) => ({
              ...(item.label !== undefined ? { label: str(item.label) } : {}),
              ...(item.value !== undefined ? { value: item.value as string } : {}),
              ...(item.title !== undefined ? { title: str(item.title) } : {}),
              ...(item.text !== undefined ? { text: str(item.text) } : {}),
              ...(item.color !== undefined ? { color: str(item.color) } : {}),
              ...(item.tag !== undefined ? { tag: str(item.tag) } : {}),
              ...(item.image !== undefined ? { image: str(item.image) } : {}),
            })),
          }, { baseDir, width, height })
        }

        const result = await renderHtmlToFile({
          html,
          path: target,
          format,
          width,
          height,
          scale: num(args.scale, 2),
          fullPage: bool(args.full_page, false),
          transparent: bool(args.transparent, false),
          quality: num(args.quality, 90),
          landscape: bool(args.landscape, false),
          ...(typeof args.page_size === 'string' ? { pageSize: args.page_size as 'A4' | 'Letter' | 'A3' | '16:9' } : {}),
          saveHtml: bool(args.save_html, true),
          baseDir: htmlBaseDir,
        })
        if (!result.ok) return fail('DESIGN_RENDER_FAILED', result.error ?? '渲染失败')
        const out = {
          path: result.path,
          ...(result.htmlPath === undefined ? {} : { htmlPath: result.htmlPath }),
          format: result.format,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
          warnings: result.warnings,
        }
        const warnText = result.warnings.length > 0
          ? `\n⚠ 自动版式检查发现 ${result.warnings.length} 条提示：\n- ${result.warnings.join('\n- ')}\n请结合预览图判断是否需要调整字号/文案/画布尺寸后重新渲染。`
          : '\n自动版式检查未发现溢出或裁切问题。'
        return ok(
          out,
          `已生成设计稿：${result.path}${result.htmlPath !== undefined ? `（可编辑 HTML：${result.htmlPath}）` : ''}（${result.width}×${result.height}，${Math.round(result.bytes / 1024)} KB）${warnText}`,
          result.preview,
        )
      } catch (error) {
        return fail('DESIGN_RENDER_FAILED', error)
      }
    },
  }
  registry.register(designRenderTool)

  // ------------------------------------------------------------ 文生图 / 图片编辑
  registry.register({
    name: 'image_generate',
    group: 'design',
    timeoutMs: 240_000,
    description:
      'AI 文生图与参考图编辑。自动复用已配置的模型 API Key（OpenAI / Gemini 或兼容端点），也支持 WEXORA_IMAGE_API_KEY / OPENAI_API_KEY。' +
      '支持多图（count 1-4）、横竖比例（size 如 1024x1024 / 1536x1024 / 1024x1536）、透明背景、负向提示词、参考图/蒙版（reference_paths 触发图生图/局部重绘）。' +
      '生成后返回首张预览图供你检查，文件路径在 output.paths 中。需要图上有精确中文文字时，用本工具生成无字底图再用 design_render 叠加文字。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '图像描述：主体、构图、光线、材质、风格、镜头、色彩、氛围；建议具体而非堆砌形容词' },
        path: { type: 'string', description: '输出图片路径（相对工作区，如 assets/hero.png）' },
        count: { type: 'integer', description: '生成张数 1-4（默认 1）' },
        size: { type: 'string', description: '尺寸，如 1024x1024、1536x1024（横版）、1024x1536（竖版）；默认 1024x1024' },
        model: { type: 'string', description: '覆盖模型名（默认自动选 gpt-image-1 或 gemini-2.5-flash-image，或读图像设置）' },
        provider: { type: 'string', enum: ['auto', 'openai', 'gemini'], description: '强制接口协议（默认自动识别）' },
        quality: { type: 'string', description: '质量档位（如 low / medium / high，视模型而定）' },
        background: { type: 'string', enum: ['transparent', 'opaque', 'auto'], description: '透明背景（gpt-image 系列支持）' },
        output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        style: { type: 'string', description: 'dall-e-3 风格参数（natural / vivid）' },
        negative_prompt: { type: 'string', description: '需要避免的元素（如 text, watermark, blurry）' },
        reference_paths: { type: 'array', items: { type: 'string' }, description: '工作区内参考图路径数组（传入后走图像编辑接口）' },
        mask_path: { type: 'string', description: '可选蒙版图路径（局部重绘，OpenAI 兼容接口）' },
        base_url: { type: 'string', description: '可选自定义 OpenAI 兼容接口地址（baseURL 或完整 generations URL）' },
        preview: { type: 'boolean', description: '是否把首图回传给模型查看（默认 true）' },
      },
      required: ['prompt', 'path'],
    },
    run: async (args) => {
      try {
        const refs = stringArray(args.reference_paths).map((p) => registry.resolvePath(p))
        const mask = typeof args.mask_path === 'string' && args.mask_path.trim() !== '' ? registry.resolvePath(args.mask_path) : undefined
        const baseUrlArg = typeof args.base_url === 'string' && args.base_url.trim() !== '' ? args.base_url.trim() : undefined
        const providerArg = args.provider === 'openai' || args.provider === 'gemini' ? args.provider : 'auto'
        const url = baseUrlArg === undefined
          ? undefined
          : providerArg === 'gemini' || baseUrlArg.includes('generativelanguage.googleapis.com')
            ? baseUrlArg
            : openaiImageEndpoint(baseUrlArg, false)
        if (url !== undefined) await assertToolNetworkTarget(url, { allowLoopback: true })

        const result = await generateImage(
          {
            prompt: str(args.prompt),
            path: registry.resolvePath(str(args.path)),
            ...(typeof args.model === 'string' ? { model: args.model } : {}),
            ...(typeof args.size === 'string' ? { size: args.size } : {}),
            count: num(args.count, 1),
            provider: providerArg,
            ...(typeof args.quality === 'string' ? { quality: args.quality } : {}),
            ...(typeof args.background === 'string' ? { background: args.background } : {}),
            ...(args.output_format === 'png' || args.output_format === 'jpeg' || args.output_format === 'webp' ? { outputFormat: args.output_format } : {}),
            ...(typeof args.style === 'string' ? { style: args.style } : {}),
            ...(typeof args.negative_prompt === 'string' ? { negativePrompt: args.negative_prompt } : {}),
            ...(refs.length > 0 ? { referencePaths: refs } : {}),
            ...(mask !== undefined ? { maskPath: mask } : {}),
            ...(url !== undefined ? { url } : {}),
          },
          {
            ...(deps.llm === undefined ? {} : { llm: deps.llm }),
            ...(deps.credentials === undefined ? {} : { credentials: deps.credentials }),
            ...(deps.settingsValue === undefined ? {} : { settingsValue: deps.settingsValue }),
          },
        )
        if (!result.ok) return fail('IMAGE_GENERATE_FAILED', result.error ?? '图像生成失败')
        const allPaths = result.paths ?? [result.path]
        const lines = allPaths.map((p) => `已生成图片：${p}`)
        lines.push(`（模型 ${result.model ?? ''} · ${result.width ?? '?'}×${result.height ?? '?'}${result.revisedPrompt ? ` · 优化提示词：${result.revisedPrompt.slice(0, 200)}` : ''}）`)
        if (allPaths.length > 1) lines.push('如需查看其余图片可用 view_image 逐张读取。')

        let preview: { data: string; mimeType: string } | undefined
        if (bool(args.preview, true) && fs.existsSync(result.path)) {
          const buf = fs.readFileSync(result.path)
          if (buf.length <= 15 * 1024 * 1024) preview = { data: buf.toString('base64'), mimeType: result.mimeType ?? 'image/png' }
        }
        return ok(
          {
            path: result.path,
            paths: allPaths,
            mimeType: result.mimeType,
            width: result.width,
            height: result.height,
            bytes: result.bytes,
            model: result.model,
            provider: result.provider,
          },
          lines.join('\n'),
          preview,
        )
      } catch (error) {
        return fail('IMAGE_GENERATE_FAILED', error)
      }
    },
  }, { overwrite: true })

  // ------------------------------------------------------------ 办公文件与 PDF
  const docxBlockSchema = {
    type: 'object',
    properties: {
      text: { type: 'string' },
      heading: { type: 'boolean' },
      level: { type: 'integer', description: '标题级别 1/2/3（优先于 heading）' },
      type: { type: 'string', enum: ['paragraph', 'table', 'pagebreak', 'image', 'quote', 'code', 'callout'] },
      bold: { type: 'boolean' },
      italic: { type: 'boolean' },
      size: { type: 'integer', description: '字号半磅（32 = 16pt）' },
      color: { type: 'string' },
      align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
      list: { type: 'string', enum: ['bullet', 'number'] },
      image_path: { type: 'string', description: 'type=image 时的工作区图片路径（PNG/JPG）' },
      width_cm: { type: 'number', description: '图片宽度 cm' },
      headers: { type: 'array', items: { type: 'string' } },
      rows: { type: 'array', items: { type: 'array', items: {} } },
      spaceBefore: { type: 'integer' },
      spaceAfter: { type: 'integer' },
    },
  }

  registry.register({
    name: 'office_write',
    group: 'office',
    timeoutMs: 120_000,
    description:
      '生成高质量办公文件：docx（多级标题/表格/图片/引用/代码块/页眉页脚页码）、xlsx（多表/公式/货币百分比格式/筛选/冻结）、' +
      'pptx（10 主题 × 12 版式，支持配图、原生矢量图表 chart、指标卡 metrics、演讲者备注 notes）、csv、pdf（支持自定义 html 或段落内容块，Chromium 排版打印）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出文件路径（扩展名可省略，按 format 自动补全）' },
        format: { type: 'string', enum: ['docx', 'csv', 'xlsx', 'pptx', 'pdf'] },
        title: { type: 'string', description: '文档标题（docx 元数据/页眉、pdf 大标题）' },
        author: { type: 'string' },
        header_text: { type: 'string' },
        footer_text: { type: 'string', description: '页脚文字（pptx 也用作页脚品牌文字）' },
        page_numbers: { type: 'boolean', description: 'docx 是否插入页码（默认 true）' },
        theme: { type: 'string', enum: Object.keys(PPTX_THEMES) },
        preset: { type: 'string', enum: ['training', 'pitch', 'report', 'academic'] },
        paragraphs: { type: 'array', description: 'docx 与 pdf 内容块数组（支持段落/表格/图片/分页/引用/代码/提示框）', items: docxBlockSchema },
        rows: { type: 'array', description: 'csv 二维表', items: { type: 'array', items: {} } },
        sheets: {
          type: 'array',
          description: 'xlsx 工作表。单元格可用数字、字符串、以 = 开头的公式字符串（如 =SUM(B2:B10)）或 {formula, format} 对象',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              title: { type: 'string', description: '表格顶部合并标题横幅' },
              headers: { type: 'array', items: { type: 'string' } },
              rows: { type: 'array', items: { type: 'array', items: {} } },
              widths: { type: 'array', items: { type: 'number' } },
              freezeHeader: { type: 'boolean' },
              autoFilter: { type: 'boolean' },
              tabColor: { type: 'string' },
              columnFormats: { type: 'array', items: { type: 'string', enum: ['text', 'number', 'int', 'currency', 'percent', 'date'] } },
            },
            required: ['name'],
          },
        },
        slides: {
          type: 'array',
          description: 'pptx 幻灯片数组。layout: cover/section/content/quote/two-col/timeline/compare/table/image/metrics/chart/closing。含 image 时自动左文右图。',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              subtitle: { type: 'string' },
              bullets: { type: 'array', items: { type: 'string' } },
              body: { type: 'string' },
              layout: { type: 'string', enum: ['cover', 'section', 'content', 'quote', 'two-col', 'timeline', 'compare', 'table', 'image', 'metrics', 'chart', 'closing'] },
              leftTitle: { type: 'string' },
              left: { type: 'array', items: { type: 'string' } },
              rightTitle: { type: 'string' },
              right: { type: 'array', items: { type: 'string' } },
              quote: { type: 'string' },
              author: { type: 'string' },
              steps: { type: 'array', items: { type: 'string' } },
              notes: { type: 'string', description: '演讲者备注' },
              image: { type: 'string', description: '配图路径（相对工作区，PNG/JPG）' },
              image_position: { type: 'string', enum: ['right', 'top', 'background'] },
              image_caption: { type: 'string' },
              table: { type: 'object', properties: { headers: { type: 'array', items: { type: 'string' } }, rows: { type: 'array', items: { type: 'array', items: {} } } } },
              metrics: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' }, label: { type: 'string' }, note: { type: 'string' } }, required: ['value', 'label'] } },
              chart: { type: 'object', properties: { type: { type: 'string', enum: ['bar', 'line'] }, title: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } }, values: { type: 'array', items: { type: 'number' } } }, required: ['type', 'labels', 'values'] },
            },
            required: ['title'],
          },
        },
        html: { type: 'string', description: 'format=pdf 时的自定义 HTML（优先于 paragraphs）' },
        page_size: { type: 'string', enum: ['A4', 'Letter', 'A3', '16:9'] },
        landscape: { type: 'boolean' },
        save_html: { type: 'boolean', description: 'PDF 同时保留同名 HTML（默认 true）' },
        margin_in: { type: 'number', description: 'PDF 页边距（英寸，默认 0；内置 blocks 排版自带内边距）' },
      },
      required: ['path', 'format'],
    },
    run: async (args) => {
      try {
        const format = str(args.format, 'docx') as 'docx' | 'csv' | 'xlsx' | 'pptx' | 'pdf'
        const rawPath = str(args.path).trim()
        if (rawPath === '') return fail('INVALID_TOOL_ARGS', 'path 不能为空')
        const ext = `.${format}`
        const target = registry.resolvePath(rawPath.replace(/\.(docx|csv|xlsx|pptx|pdf)$/i, '') + ext)

        if (format === 'pdf') {
          const blocks = objectArray(args.paragraphs).map((item) => parseDocxBlock(item, (p) => registry.resolvePath(p)))
          const html = typeof args.html === 'string' && args.html.trim() !== ''
            ? wrapCustomHtml(args.html, { baseDir: registry.workspaceRoot(), title: str(args.title, 'Document') })
            : blocksToPrintHtml(args.title === undefined ? undefined : str(args.title), blocks.map((b) => Object.fromEntries(Object.entries(b))))
          const result = await renderHtmlToFile({
            html,
            path: target,
            format: 'pdf',
            pageSize: (args.page_size === 'Letter' || args.page_size === 'A3' || args.page_size === '16:9' ? args.page_size : 'A4') as 'A4' | 'Letter' | 'A3' | '16:9',
            landscape: bool(args.landscape, false),
            marginIn: num(args.margin_in, 0),
            saveHtml: bool(args.save_html, true),
            baseDir: registry.workspaceRoot(),
          })
          if (!result.ok) return fail('PDF_WRITE_FAILED', result.error ?? 'PDF 导出失败')
          return ok(
            { path: result.path, format: 'pdf', htmlPath: result.htmlPath, bytes: result.bytes, warnings: result.warnings },
            `已生成 PDF：${result.path}（${Math.round(result.bytes / 1024)} KB${result.warnings.length > 0 ? `；版式提示：${result.warnings[0]}` : ''}）`,
            result.preview,
          )
        }

        if (format === 'docx') {
          const blocks: DocxBlock[] = objectArray(args.paragraphs).map((item) => parseDocxBlock(item, (p) => registry.resolvePath(p)))
          if (blocks.length === 0) return fail('INVALID_TOOL_ARGS', 'paragraphs 不能为空（docx 至少需要一个内容块）')
          const pageNumbers = args.page_numbers !== false
          writeDocx(target, blocks, {
            ...(args.title !== undefined ? { title: str(args.title) } : {}),
            ...(args.author !== undefined ? { author: str(args.author) } : {}),
            ...(args.header_text !== undefined ? { headerText: str(args.header_text) } : {}),
            ...(args.footer_text !== undefined ? { footerText: str(args.footer_text) } : {}),
            ...(pageNumbers ? { pageNumbers: true } : {}),
          })
          return ok({ path: target, format, blocks: blocks.length, images: blocks.filter((b) => b.type === 'image').length }, `已生成 DOCX：${target}（${blocks.length} 个内容块）`)
        }

        if (format === 'xlsx') {
          const rawSheets = objectArray(args.sheets)
          if (rawSheets.length === 0) return fail('INVALID_TOOL_ARGS', 'sheets 不能为空（xlsx 至少需要一个工作表）')
          const sheets: XlsxSheet[] = rawSheets.map((item, index) => {
            const columnFormats = Array.isArray(item.columnFormats)
              ? (item.columnFormats.filter((f): f is XlsxColumnFormat => typeof f === 'string') as XlsxColumnFormat[])
              : undefined
            const rows: Array<Array<XlsxCellValue>> = Array.isArray(item.rows)
              ? (item.rows as unknown[]).map((row) =>
                  (Array.isArray(row) ? row : [row]).map((cell): XlsxCellValue => {
                    if (typeof cell === 'number' || typeof cell === 'boolean') return cell
                    if (cell !== null && typeof cell === 'object' && typeof (cell as { formula?: unknown }).formula === 'string') {
                      const obj = cell as { formula: string; value?: unknown; format?: XlsxColumnFormat }
                      return { formula: obj.formula, ...(obj.value !== undefined && obj.value !== null ? { value: obj.value as string | number } : {}), ...(obj.format !== undefined ? { format: obj.format } : {}) }
                    }
                    return String(cell ?? '')
                  }),
                )
              : []
            return {
              name: typeof item.name === 'string' && item.name.length > 0 ? item.name : `Sheet${index + 1}`,
              ...(Array.isArray(item.headers) ? { headers: item.headers.map((v) => String(v ?? '')) } : {}),
              rows,
              ...(Array.isArray(item.widths) ? { widths: item.widths.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) } : {}),
              ...(item.freezeHeader === false ? { freezeHeader: false } : {}),
              ...(item.autoFilter === false ? { autoFilter: false } : {}),
              ...(columnFormats !== undefined ? { columnFormats } : {}),
              ...(typeof item.title === 'string' && item.title !== '' ? { title: item.title } : {}),
              ...(typeof item.tabColor === 'string' && item.tabColor !== '' ? { tabColor: item.tabColor } : {}),
            }
          })
          writeXlsx(target, sheets)
          const formulaCount = sheets.reduce(
            (sum, s) => sum + s.rows.reduce((rs, row) => rs + row.filter((c) => (typeof c === 'string' && c.startsWith('=')) || (typeof c === 'object' && c !== null && 'formula' in c)).length, 0),
            0,
          )
          return ok(
            { path: target, format, sheets: sheets.length, rows: sheets.reduce((sum, s) => sum + s.rows.length, 0), formulas: formulaCount },
            `已生成 XLSX：${target}（${sheets.length} 个工作表${formulaCount > 0 ? `，${formulaCount} 个公式，Excel 打开时自动重算` : ''}）`,
          )
        }

        if (format === 'pptx') {
          const rawSlides = objectArray(args.slides)
          if (rawSlides.length === 0) return fail('INVALID_TOOL_ARGS', 'slides 不能为空（pptx 至少需要一张幻灯片）')
          const warnings: string[] = []
          const slides: PptxSlide[] = rawSlides.map((item, index) => {
            const page = index + 1
            const strings = (key: string): string[] | undefined => (Array.isArray(item[key]) ? (item[key] as unknown[]).map((v) => String(v ?? '')) : undefined)
            const layoutRaw = str(item.layout)
            const validLayouts = ['cover', 'section', 'content', 'quote', 'two-col', 'timeline', 'compare', 'table', 'image', 'metrics', 'chart', 'closing']
            const imageRel = str(item.image).trim()
            const metrics = objectArray(item.metrics)
              .filter((m) => m.value !== undefined || m.label !== undefined)
              .map((m) => ({ value: String(m.value ?? ''), label: str(m.label), ...(m.note !== undefined ? { note: str(m.note) } : {}) }))
            const chartRaw = item.chart !== null && typeof item.chart === 'object' ? (item.chart as Record<string, unknown>) : undefined
            const chart = chartRaw !== undefined
              ? {
                  type: (chartRaw.type === 'line' ? 'line' : 'bar') as 'bar' | 'line',
                  ...(chartRaw.title !== undefined ? { title: str(chartRaw.title) } : {}),
                  labels: stringArray(chartRaw.labels),
                  values: Array.isArray(chartRaw.values) ? chartRaw.values.map(Number) : [],
                }
              : undefined
            const title = str(item.title)
            if (title.length > 34) warnings.push(`第 ${page} 页标题 ${title.length} 字偏长（建议 ≤30 字），易换行挤压版式`)
            const bullets = strings('bullets')
            if (bullets !== undefined && bullets.length > 7) warnings.push(`第 ${page} 页有 ${bullets.length} 条要点（建议 ≤6 条），建议拆成两页`)
            const longBullets = (bullets ?? []).filter((b) => b.length > 52).length
            if (longBullets > 0) warnings.push(`第 ${page} 页有 ${longBullets} 条要点超过 52 字，建议提炼关键词`)

            const tableRaw = item.table !== null && typeof item.table === 'object' ? (item.table as Record<string, unknown>) : undefined
            return {
              title,
              ...(item.subtitle !== undefined ? { subtitle: str(item.subtitle) } : {}),
              ...(bullets !== undefined ? { bullets } : {}),
              ...(item.body !== undefined ? { body: str(item.body) } : {}),
              ...(validLayouts.includes(layoutRaw) ? { layout: layoutRaw as PptxSlide['layout'] } : {}),
              ...(item.leftTitle !== undefined ? { leftTitle: str(item.leftTitle) } : {}),
              ...(strings('left') !== undefined ? { left: strings('left')! } : {}),
              ...(item.rightTitle !== undefined ? { rightTitle: str(item.rightTitle) } : {}),
              ...(strings('right') !== undefined ? { right: strings('right')! } : {}),
              ...(item.quote !== undefined ? { quote: str(item.quote) } : {}),
              ...(item.author !== undefined ? { author: str(item.author) } : {}),
              ...(strings('steps') !== undefined ? { steps: strings('steps')! } : {}),
              ...(item.notes !== undefined ? { notes: str(item.notes) } : {}),
              ...(imageRel !== '' ? { image: registry.resolvePath(imageRel) } : {}),
              ...(item.image_position === 'top' || item.image_position === 'background' || item.image_position === 'right' ? { imagePosition: item.image_position } : {}),
              ...(item.image_caption !== undefined ? { imageCaption: str(item.image_caption) } : {}),
              ...(tableRaw !== undefined
                ? { table: { headers: stringArray(tableRaw.headers), rows: Array.isArray(tableRaw.rows) ? (tableRaw.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map((c) => (typeof c === 'number' ? c : String(c ?? ''))) : [String(r ?? '')])) : [] } }
                : {}),
              ...(metrics.length > 0 ? { metrics } : {}),
              ...(chart !== undefined ? { chart } : {}),
            }
          })
          const theme = typeof args.theme === 'string' && args.theme in PPTX_THEMES ? (args.theme as PptxThemeId) : 'dark-tech'
          const preset = args.preset === 'training' || args.preset === 'pitch' || args.preset === 'report' || args.preset === 'academic' ? (args.preset as PptxPreset) : undefined
          writePptx(target, slides, theme, preset, { ...(args.footer_text !== undefined ? { footerText: str(args.footer_text) } : {}) })
          return ok(
            { path: target, format, slides: slides.length, theme, ...(preset === undefined ? {} : { preset }), warnings },
            `已生成 PPTX：${target}（${slides.length} 页，主题 ${PPTX_THEMES[theme].name}${preset === undefined ? '' : `，预设 ${preset}`}）${warnings.length > 0 ? `\n版式密度提示：\n- ${warnings.join('\n- ')}` : ''}`,
          )
        }

        const rows = Array.isArray(args.rows) ? args.rows.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [String(row ?? '')])) : []
        writeCsv(target, rows)
        return ok({ path: target, format: 'csv', rows: rows.length }, `已生成 CSV：${target}（${rows.length} 行）`)
      } catch (error) {
        return fail('OFFICE_WRITE_FAILED', error)
      }
    },
  }, { overwrite: true })

  // ------------------------------------------------------------ 图表 SVG
  registry.register({
    name: 'chart_svg',
    group: 'design',
    timeoutMs: 30_000,
    description: '生成专业 SVG 图表：bar 柱状（多系列/负值）、line 折线（多系列）、area 面积、pie 饼图、donut 环形图，支持图例、网格、自动刻度与深浅色主题。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        type: { type: 'string', enum: ['bar', 'line', 'area', 'pie', 'donut'] },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        values: { type: 'array', items: { type: 'number' } },
        series: { type: 'array', description: '多系列数据（提供后优先于 values）', items: { type: 'object', properties: { name: { type: 'string' }, values: { type: 'array', items: { type: 'number' } }, color: { type: 'string' } }, required: ['name', 'values'] } },
        width: { type: 'integer' },
        height: { type: 'integer' },
        dark: { type: 'boolean' },
        background: { type: 'string' },
        show_values: { type: 'boolean' },
      },
      required: ['path'],
    },
    run: async (args) => {
      try {
        const labels = stringArray(args.labels)
        const series = objectArray(args.series).map((s) => ({
          name: str(s.name, '系列'),
          values: Array.isArray(s.values) ? s.values.map(Number) : [],
          ...(typeof s.color === 'string' ? { color: s.color } : {}),
        }))
        const values = Array.isArray(args.values) ? args.values.map(Number).filter((v) => Number.isFinite(v)) : []
        if (labels.length === 0 || (series.length === 0 && values.length === 0)) {
          return fail('INVALID_TOOL_ARGS', 'labels 不能为空，且 values 或 series 至少提供一项')
        }
        const svg = chartSvg({
          type: args.type === 'line' || args.type === 'area' || args.type === 'pie' || args.type === 'donut' ? args.type : 'bar',
          title: str(args.title, '图表'),
          ...(typeof args.subtitle === 'string' ? { subtitle: args.subtitle } : {}),
          labels,
          values,
          ...(series.length > 0 ? { series } : {}),
          ...(typeof args.width === 'number' ? { width: args.width } : {}),
          ...(typeof args.height === 'number' ? { height: args.height } : {}),
          ...(args.dark === true ? { dark: true } : {}),
          ...(typeof args.background === 'string' ? { background: args.background } : {}),
          ...(typeof args.show_values === 'boolean' ? { showValues: args.show_values } : {}),
        })
        const target = registry.resolvePath(str(args.path).trim())
        writeSvg(target, svg)
        return ok({ path: target, type: args.type ?? 'bar' }, `已生成图表 SVG：${target}`)
      } catch (error) {
        return fail('CHART_FAILED', error)
      }
    },
  }, { overwrite: true })

  // ------------------------------------------------------------ 浏览器自动化
  registry.register({
    name: 'browser_cdp',
    group: 'browser',
    timeoutMs: 90_000,
    description:
      'Chrome / Edge 浏览器自动化（CDP）。推荐流程：open(url) → snapshot() 获取元素 ref → click/fill/select(ref=...) → 必要时 wait / text / screenshot 验证。' +
      '优先用 ref 或 selector 而不是猜坐标；视觉核对用 screenshot（回传截图图像）。其他动作：tabs/new_tab/switch_tab/close_tab/press/scroll/upload/back/forward/reload/console/downloads/eval/pdf/close。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['open', 'tabs', 'new_tab', 'switch_tab', 'close_tab', 'snapshot', 'click', 'fill', 'type', 'select', 'press', 'scroll', 'wait', 'text', 'html', 'screenshot', 'pdf', 'upload', 'back', 'forward', 'reload', 'console', 'downloads', 'eval', 'close'],
        },
        url: { type: 'string', description: 'open / new_tab 的目标 URL（支持裸域名，自动补 http/https）' },
        ref: { type: 'string', description: 'snapshot 返回的元素引用（如 e3）' },
        selector: { type: 'string', description: 'CSS 选择器' },
        text: { type: 'string', description: 'type 输入的文本 / click、wait 定位的可见文本' },
        value: { type: 'string', description: 'fill 的值或 select 的选项 value/label' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double_click: { type: 'boolean' },
        clear: { type: 'boolean', description: 'type 前是否清空输入框' },
        press_enter: { type: 'boolean', description: 'fill/type 后按回车' },
        key: { type: 'string', description: 'press 按键：Enter、Tab、Escape、ArrowDown、Control+a 等（修饰键用 + 连接）' },
        delta_y: { type: 'number', description: 'scroll 垂直滚动量（正数向下）' },
        delta_x: { type: 'number' },
        to_bottom: { type: 'boolean' },
        target_id: { type: 'string', description: 'switch_tab / close_tab 的 targetId' },
        index: { type: 'number', description: 'switch_tab / close_tab 的标签下标（从 0 开始）' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        full_page: { type: 'boolean' },
        quality: { type: 'number' },
        path: { type: 'string', description: 'screenshot / pdf 保存路径（相对工作区；不传自动放到 .wexora/exports 下）' },
        expression: { type: 'string', description: 'eval 执行的 JS 表达式（在页面上下文运行）' },
        timeout_ms: { type: 'number', description: 'open / wait 超时毫秒数' },
        wait_until: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] },
        ms: { type: 'number', description: 'wait 无条件等待毫秒数' },
        files: { type: 'array', items: { type: 'string' }, description: 'upload 工作区内文件路径数组' },
        max_items: { type: 'number', description: 'snapshot 最多返回元素数（默认 120）' },
        max_chars: { type: 'number', description: 'text/html 最大返回字符数（默认 30000）' },
        headless: { type: 'boolean', description: '首次启动浏览器时是否无头模式（默认 false，用户可看见操作过程）' },
        clear_logs: { type: 'boolean', description: 'console 动作读取后清空日志' },
      },
      required: ['action'],
    },
    run: async (args) => {
      const action = str(args.action)
      try {
        if (action === 'close') {
          closeBrowser()
          return ok({ closed: true }, '已关闭浏览器')
        }
        const headless = args.headless === true
        const result = await withBrowser(
          async (browser: BrowserCdp): Promise<{ output: unknown; text: string; image?: { data: string; mimeType: string } }> => {
            if (action === 'open') {
              const url = await assertNavigableUrl(str(args.url), registry.workspaceRoot())
              await browser.navigate(url, {
                ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
                ...(args.wait_until === 'domcontentloaded' || args.wait_until === 'networkidle' || args.wait_until === 'load' ? { waitUntil: args.wait_until } : {}),
              })
              const info = await browser.evaluate<{ url: string; title: string }>('({ url: location.href, title: document.title })')
              return {
                output: { url: info?.url ?? url, title: info?.title ?? '' },
                text: `已在浏览器中打开：${info?.title ?? ''}（${info?.url ?? url}）。下一步用 action:"snapshot" 获取元素 ref 再点击/填写。`,
              }
            }
            if (action === 'tabs') {
              const tabs = await browser.tabs()
              return { output: tabs, text: tabs.map((t, i) => `${i}. ${t.active ? '[当前]' : '      '} ${t.title} — ${t.url} (${t.targetId.slice(0, 8)})`).join('\n') || '无打开标签页' }
            }
            if (action === 'new_tab') {
              const url = str(args.url).trim() !== '' ? await assertNavigableUrl(str(args.url), registry.workspaceRoot()) : 'about:blank'
              const tab = await browser.newTab(url)
              return { output: tab, text: `已新建标签页：${tab.url}（${tab.targetId}）` }
            }
            if (action === 'switch_tab') {
              const tab = await browser.switchTab({ ...(args.target_id !== undefined ? { targetId: str(args.target_id) } : {}), ...(typeof args.index === 'number' ? { index: args.index } : {}) })
              return { output: tab, text: `已切换到标签页：${tab.title}（${tab.url}）` }
            }
            if (action === 'close_tab') {
              const out = await browser.closeTab({ ...(args.target_id !== undefined ? { targetId: str(args.target_id) } : {}), ...(typeof args.index === 'number' ? { index: args.index } : {}) })
              return { output: out, text: `已关闭标签页，剩余 ${out.remaining} 个` }
            }
            if (action === 'snapshot') {
              const snap = await browser.snapshot({ maxItems: num(args.max_items, 120), ...(typeof args.selector === 'string' ? { selector: args.selector } : {}) })
              return { output: { url: snap.url, title: snap.title, viewport: snap.viewport, elements: snap.elements }, text: snapshotSummary(snap) }
            }
            if (action === 'click') {
              const pos = await browser.clickTarget({
                ...(args.ref !== undefined ? { ref: str(args.ref) } : {}),
                ...(args.selector !== undefined ? { selector: str(args.selector) } : {}),
                ...(args.ref === undefined && args.selector === undefined && args.text !== undefined ? { text: str(args.text) } : {}),
                x: num(args.x, NaN),
                y: num(args.y, NaN),
                ...(args.button === 'left' || args.button === 'right' || args.button === 'middle' ? { button: args.button } : {}),
                doubleClick: bool(args.double_click, false),
              })
              return { output: pos, text: `已点击 (${pos.x}, ${pos.y})。如涉及页面跳转或异步渲染，请 snapshot / text / screenshot 确认结果。` }
            }
            if (action === 'fill') {
              const value = str(args.value, args.text !== undefined ? str(args.text) : '')
              await browser.fill({
                ...(args.ref !== undefined ? { ref: str(args.ref) } : {}),
                ...(args.selector !== undefined ? { selector: str(args.selector) } : {}),
                ...(args.ref === undefined && args.selector === undefined && args.text !== undefined ? { text: str(args.text) } : {}),
                value,
                clear: bool(args.clear, true),
                pressEnter: bool(args.press_enter, false),
              })
              return { output: { filled: value.length }, text: `已填充 ${value.length} 个字符${args.press_enter === true ? '并按回车' : ''}` }
            }
            if (action === 'type') {
              const content = str(args.text)
              if (content.length === 0) throw new Error('type 需要非空 text')
              if (args.ref !== undefined || args.selector !== undefined) {
                await browser.fill({
                  ...(args.ref !== undefined ? { ref: str(args.ref) } : {}),
                  ...(args.selector !== undefined ? { selector: str(args.selector) } : {}),
                  value: content,
                  clear: args.clear !== false,
                })
              } else {
                if (bool(args.clear, false)) {
                  await browser.press('Control+a')
                }
                await browser.typeText(content)
              }
              if (args.press_enter === true) await browser.press('Enter')
              return { output: { typed: content.length }, text: `已输入 ${content.length} 个字符${args.press_enter === true ? '并按回车' : ''}` }
            }
            if (action === 'select') {
              await browser.selectOption({
                ...(args.ref !== undefined ? { ref: str(args.ref) } : {}),
                ...(args.selector !== undefined ? { selector: str(args.selector) } : {}),
                value: str(args.value),
              })
              return { output: { selected: str(args.value) }, text: `已选择选项：${str(args.value)}` }
            }
            if (action === 'press') {
              await browser.press(str(args.key))
              return { output: { key: str(args.key) }, text: `已按键：${str(args.key)}` }
            }
            if (action === 'scroll') {
              await browser.scroll({
                ...(typeof args.delta_y === 'number' ? { deltaY: args.delta_y } : {}),
                ...(typeof args.delta_x === 'number' ? { deltaX: args.delta_x } : {}),
                ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
                ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
                toBottom: bool(args.to_bottom, false),
              })
              return { output: { scrolled: true }, text: '已执行滚动' }
            }
            if (action === 'wait') {
              const waited = await browser.waitFor({
                ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
                ...(typeof args.text === 'string' && args.ref === undefined && args.selector === undefined ? { text: args.text } : {}),
                ...(typeof args.url === 'string' ? { urlContains: args.url } : {}),
                ...(typeof args.ms === 'number' ? { ms: args.ms } : {}),
                ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
              })
              if (!waited.matched) throw new Error('等待超时（条件未满足），请 snapshot 或 screenshot 检查当前页面状态')
              return { output: waited, text: '等待条件已满足' }
            }
            if (action === 'text') {
              const raw = await browser.pageText(typeof args.selector === 'string' ? args.selector : undefined)
              const maxChars = Math.max(500, Math.min(60_000, num(args.max_chars, 30_000)))
              return { output: { chars: raw.length, text: raw.slice(0, maxChars) }, text: raw.slice(0, maxChars) }
            }
            if (action === 'html') {
              const raw = await browser.html(typeof args.selector === 'string' ? args.selector : undefined)
              const maxChars = Math.max(500, Math.min(60_000, num(args.max_chars, 30_000)))
              return { output: { chars: raw.length, html: raw.slice(0, maxChars) }, text: raw.slice(0, maxChars) }
            }
            if (action === 'screenshot') {
              const format = args.format === 'jpeg' ? 'jpeg' : 'png'
              const ext = format === 'jpeg' ? 'jpg' : 'png'
              const target = resolveOptionalPath(registry, args.path, defaultRelativePath('.wexora/exports', 'browser', ext))
              const shot = await browser.screenshot({
                format,
                ...(typeof args.quality === 'number' ? { quality: args.quality } : {}),
                fullPage: bool(args.full_page, false),
                ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
                ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
              })
              fs.mkdirSync(path.dirname(target), { recursive: true })
              fs.writeFileSync(target, Buffer.from(shot.data, 'base64'))
              return {
                output: { path: target, mimeType: shot.mimeType },
                text: `已保存浏览器截图：${target}（已附上图像供你查看）`,
                image: { data: shot.data, mimeType: shot.mimeType },
              }
            }
            if (action === 'pdf') {
              const target = resolveOptionalPath(registry, args.path, defaultRelativePath('.wexora/exports', 'page', 'pdf')).replace(/\.pdf$/i, '') + '.pdf'
              const pdf = await browser.printPdf({ landscape: args.landscape === true, printBackground: true })
              fs.mkdirSync(path.dirname(target), { recursive: true })
              fs.writeFileSync(target, pdf)
              return { output: { path: target, bytes: pdf.length }, text: `已导出 PDF：${target}（${Math.round(pdf.length / 1024)} KB）` }
            }
            if (action === 'upload') {
              const files = stringArray(args.files).map((f) => {
                const resolved = registry.resolvePath(f)
                if (!fs.existsSync(resolved)) throw new Error(`上传文件不存在：${f}`)
                return resolved
              })
              if (files.length === 0) throw new Error('upload 需要非空 files 数组')
              await browser.uploadFiles({ ...(args.ref !== undefined ? { ref: str(args.ref) } : {}), ...(args.selector !== undefined ? { selector: str(args.selector) } : {}) }, files)
              return { output: { uploaded: files }, text: `已设置文件输入框：${files.join(', ')}` }
            }
            if (action === 'back' || action === 'forward') {
              await browser.historyGo(action)
              await new Promise((r) => setTimeout(r, 800))
              const info = await browser.evaluate<{ url: string; title: string }>('({ url: location.href, title: document.title })')
              return { output: info, text: `已${action === 'back' ? '后退' : '前进'}至：${info?.title ?? ''}（${info?.url ?? ''}）` }
            }
            if (action === 'reload') {
              await browser.reload()
              return { output: { reloaded: true }, text: '页面已重新加载' }
            }
            if (action === 'console') {
              const logs = browser.consoleLogs(bool(args.clear_logs, false))
              return { output: logs, text: logs.length > 0 ? logs.join('\n') : '（控制台暂无日志）' }
            }
            if (action === 'downloads') {
              const list = browser.downloads()
              return { output: list, text: list.length > 0 ? JSON.stringify(list, null, 2) : '（尚无下载记录）' }
            }
            if (action === 'eval') {
              const expression = str(args.expression)
              if (expression.trim() === '') throw new Error('eval 需要 expression')
              const value = await browser.evaluate(expression)
              const serialized = value === undefined ? 'undefined' : JSON.stringify(value, null, 2)
              return { output: { value: value === undefined ? null : value }, text: (serialized ?? 'null').slice(0, 20_000) }
            }
            throw new Error(`不支持的 browser_cdp action：${action}`)
          },
          { headless },
        )
        return ok(result.output, result.text, result.image)
      } catch (error) {
        return fail('BROWSER_CDP_FAILED', error)
      }
    },
  }, { overwrite: true })

  registry.register({
    name: 'browser_open',
    group: 'browser',
    timeoutMs: 60_000,
    description: '打开网页。mode="system"（默认）用系统默认浏览器交给用户浏览；mode="agent" 在受控 Chrome/Edge 中打开，便于后续用 browser_cdp 操作。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        mode: { type: 'string', enum: ['system', 'agent'] },
      },
      required: ['url'],
    },
    run: async (args) => {
      try {
        const url = str(args.url)
        if (args.mode === 'agent') {
          const target = await assertNavigableUrl(url, registry.workspaceRoot())
          await withBrowser(async (b) => b.navigate(target))
          return ok({ mode: 'agent', url: target }, `已在受控浏览器打开：${target}（可继续用 browser_cdp snapshot 操作）`)
        }
        const result = openBrowser(url)
        return result.ok
          ? ok({ mode: 'system', url: result.url }, `已在系统默认浏览器打开：${result.url}`)
          : fail('BROWSER_OPEN_FAILED', result.error ?? '打开失败')
      } catch (error) {
        return fail('BROWSER_OPEN_FAILED', error)
      }
    },
  }, { overwrite: true })

  // ------------------------------------------------------------ 电脑操作
  const computerTool: ToolDefinition = {
    name: 'computer_use',
    group: 'computer',
    timeoutMs: 60_000,
    description:
      'Windows 桌面电脑操作统一入口。安全高效闭环：observe（截图+前台窗口+光标位置，grid=true 加坐标网格）→ focus_window / ui_tree 定位 → click / ui_action / type / key → 再 observe 验证。' +
      '操作优先级：UIAutomation ui_action（按控件名/AutomationId，不受窗口遮挡坐标漂移影响）> focus_window 后 key/type > 精确坐标点击。不要在未确认窗口焦点时盲输文本。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['observe', 'screenshot', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'focus_window', 'window_list', 'ui_tree', 'ui_action'] },
        x: { type: 'number', description: '屏幕 X 坐标（屏幕物理像素；observe 截图返回 originX/originY 可作为起点）' },
        y: { type: 'number' },
        to_x: { type: 'number', description: 'drag 终点 X' },
        to_y: { type: 'number' },
        delta_y: { type: 'number', description: '滚轮滚动量（正数向下，负数向上，120 约为一格）' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', description: '点击次数（默认 1）' },
        double_click: { type: 'boolean' },
        text: { type: 'string', description: 'type 输入的文本（中文/长文本自动走剪贴板粘贴并恢复原剪贴板）' },
        method: { type: 'string', enum: ['auto', 'paste', 'keys'], description: 'type 输入方式（默认 auto）' },
        clear_first: { type: 'boolean', description: 'type 前先 Ctrl+A 全选清空' },
        key: { type: 'string', description: 'key 按键：ENTER、ESC、ctrl+c、alt+f4、win+d、shift+tab 等' },
        window_title: { type: 'string', description: '目标窗口标题（子串匹配，不区分大小写）；不传操作前台窗口' },
        pid: { type: 'integer', description: '目标进程 PID' },
        grid: { type: 'boolean', description: 'observe/screenshot 叠加带屏幕坐标的 100px 网格（找坐标时很有用）' },
        path: { type: 'string', description: '截图保存路径（相对工作区，默认自动命名）' },
        width: { type: 'number', description: 'screenshot 区域宽度' },
        height: { type: 'number', description: 'screenshot 区域高度' },
        name: { type: 'string', description: 'ui_action 控件名称（支持子串兜底匹配）' },
        automation_id: { type: 'string', description: 'ui_action 控件 AutomationId（最精确，ui_tree 可获取）' },
        control_type: { type: 'string', description: 'ui_action 控件类型过滤（如 Button / Edit）' },
        value: { type: 'string', description: 'ui_action setValue 的值' },
        ui_mode: { type: 'string', enum: ['invoke', 'setValue', 'toggle', 'select', 'focus', 'click'] },
        max_items: { type: 'integer', description: 'ui_tree 最多返回控件数（默认 120）' },
      },
      required: ['action'],
    },
    run: async (args) => {
      const action = str(args.action)
      try {
        if (action === 'observe' || action === 'screenshot') {
          const [info, winList] = action === 'observe' ? await Promise.all([desktopInfo(), listWindows()]) : [undefined, undefined]
          const target = resolveOptionalPath(registry, args.path, defaultRelativePath('.wexora/screenshots', 'screen', 'png')).replace(/\.[^.]+$/, '') + '.png'
          const hasRegion = typeof args.width === 'number' && typeof args.height === 'number'
          const cap = await captureScreen(target, {
            ...(hasRegion ? { x: num(args.x, 0), y: num(args.y, 0), width: num(args.width, 800), height: num(args.height, 600) } : {}),
            ...(typeof args.window_title === 'string' && args.window_title !== '' ? { windowTitle: args.window_title } : {}),
            grid: bool(args.grid, false),
            previewMaxWidth: 1600,
          })
          if (!cap.ok) return fail('SCREENSHOT_FAILED', cap.error)
          const out = {
            path: cap.path,
            width: cap.width,
            height: cap.height,
            originX: cap.originX,
            originY: cap.originY,
            ...(info?.info !== undefined ? { cursor: info.info.cursor, activeWindow: info.info.activeWindow, screen: info.info.screen } : {}),
            ...(winList?.ok === true ? { windowCount: winList.windows.length, windows: winList.windows.slice(0, 25) } : {}),
          }
          const text = `已保存截图：${cap.path}（区域原点 (${cap.originX ?? 0}, ${cap.originY ?? 0})，尺寸 ${cap.width}×${cap.height}）` +
            (info?.info?.activeWindow ? `\n当前前台窗口：${info.info.activeWindow.title}（PID ${info.info.activeWindow.pid}，位置 ${info.info.activeWindow.x},${info.info.activeWindow.y}，大小 ${info.info.activeWindow.width}×${info.info.activeWindow.height}），光标 (${info.info.cursor.x},${info.info.cursor.y}）` : '')
          return ok(out, text, cap.preview)
        }

        if (action === 'click' || action === 'move' || action === 'drag' || action === 'scroll') {
          const x = num(args.x, NaN)
          const y = num(args.y, NaN)
          if (action === 'move') {
            const r = await mouseMove(x, y)
            return r.ok ? ok(r, `鼠标已移动到 (${Math.round(x)}, ${Math.round(y)})`) : fail('MOUSE_FAILED', r.error)
          }
          if (action === 'drag') {
            const r = await mouseDrag(x, y, num(args.to_x, NaN), num(args.to_y, NaN))
            return r.ok ? ok(r, `已从 (${Math.round(x)},${Math.round(y)}) 拖拽到 (${num(args.to_x, 0)},${num(args.to_y, 0)})`) : fail('MOUSE_FAILED', r.error)
          }
          if (action === 'scroll') {
            const r = await mouseScroll(num(args.delta_y, 360), Number.isFinite(x) ? x : undefined, Number.isFinite(y) ? y : undefined)
            return r.ok ? ok(r, `已滚动（deltaY=${args.delta_y ?? 360}）`) : fail('MOUSE_FAILED', r.error)
          }
          if (Number.isFinite(x) && Number.isFinite(y)) {
            const r = await mouseClick(x, y, {
              ...(args.button === 'right' || args.button === 'middle' || args.button === 'left' ? { button: args.button } : {}),
              ...(typeof args.count === 'number' ? { count: args.count } : {}),
              doubleClick: bool(args.double_click, false),
            })
            return r.ok ? ok(r, `已点击 (${Math.round(x)}, ${Math.round(y)})`) : fail('MOUSE_FAILED', r.error)
          }
          if (typeof args.window_title === 'string' && args.window_title !== '') {
            const r = await clickWindow(args.window_title, { button: args.button === 'right' || args.button === 'middle' ? args.button : 'left' })
            return r.ok ? ok(r, `已点击窗口「${args.window_title}」中心`) : fail('MOUSE_FAILED', r.error)
          }
          throw new Error('click 需要 x, y 坐标或 window_title')
        }

        if (action === 'type') {
          const r = await typeText(str(args.text), {
            method: args.method === 'paste' || args.method === 'keys' ? args.method : 'auto',
            clearFirst: bool(args.clear_first, false),
          })
          return r.ok ? ok({ method: r.detail?.method }, `已向当前焦点窗口输入 ${str(args.text).length} 个字符（方式：${r.detail?.method ?? 'auto'}）`) : fail('TYPE_FAILED', r.error)
        }

        if (action === 'key') {
          const r = await pressKey(str(args.key))
          return r.ok ? ok(r, `已按键：${str(args.key)}`) : fail('KEY_FAILED', r.error ?? '不支持的按键')
        }

        if (action === 'focus_window') {
          const r = await focusWindow({ title: args.window_title === undefined ? undefined : str(args.window_title), pid: typeof args.pid === 'number' ? args.pid : undefined })
          return r.ok ? ok(r.detail ?? { ok: true }, `已聚焦窗口：${str(r.detail?.title, str(args.window_title))}`) : fail('WINDOW_FOCUS_FAILED', r.error)
        }

        if (action === 'window_list') {
          const r = await listWindows()
          if (!r.ok) return fail('WINDOW_LIST_FAILED', r.error)
          return ok({ windows: r.windows }, r.windows.map((w) => `${w.title}（PID ${w.processId}，${w.x},${w.y} ${w.width}×${w.height}）`).join('\n') || '无可见窗口')
        }

        if (action === 'ui_tree') {
          const r = await listUiElements(
            { ...(typeof args.window_title === 'string' ? { title: args.window_title } : {}), ...(typeof args.pid === 'number' ? { pid: args.pid } : {}) },
            { maxItems: num(args.max_items, 120) },
          )
          if (!r.ok) return fail('UI_TREE_FAILED', r.error)
          const lines = r.elements.map((e) => `${e.id} ${e.controlType} "${e.name.slice(0, 60)}"${e.automationId ? ` aid=${e.automationId}` : ''} @(${e.centerX},${e.centerY})${e.enabled ? '' : ' [disabled]'}`)
          return ok(
            { windowTitle: r.windowTitle, elements: r.elements },
            `窗口「${r.windowTitle}」可交互控件（${r.elements.length} 个）。ui_action 可直接传 name / automation_id 调用原生模式：\n${lines.join('\n')}`,
          )
        }

        if (action === 'ui_action') {
          const mode = (args.ui_mode ?? 'invoke') as UiActionKind
          const r = await uiElementAction({
            action: mode,
            ...(typeof args.window_title === 'string' ? { windowTitle: args.window_title } : {}),
            ...(typeof args.pid === 'number' ? { pid: args.pid } : {}),
            ...(typeof args.name === 'string' ? { name: args.name } : {}),
            ...(typeof args.automation_id === 'string' ? { automationId: args.automation_id } : {}),
            ...(typeof args.control_type === 'string' ? { controlType: args.control_type } : {}),
            ...(typeof args.value === 'string' ? { value: args.value } : {}),
          })
          return r.ok
            ? ok(r.detail ?? { ok: true }, `已执行控件操作 ${mode}（${str(r.detail?.name, args.name === undefined ? '' : String(args.name))}）。建议用 observe 或 ui_tree 确认效果。`)
            : fail('UI_ACTION_FAILED', r.error)
        }

        throw new Error(`不支持的 computer_use action：${action}`)
      } catch (error) {
        return fail('COMPUTER_USE_FAILED', error)
      }
    },
  }
  registry.register(computerTool)

  // 旧细粒度电脑工具同步升级，保持老调用兼容。
  registry.register({
    name: 'screenshot',
    group: 'computer',
    timeoutMs: 45_000,
    description: '截取 Windows 屏幕（默认全部显示器，DPI 感知）保存为 PNG 并回传压缩预览图。支持 window_title、区域 x/y/width/height 与坐标网格 grid。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出 PNG 路径（相对工作区，默认自动生成）' },
        window_title: { type: 'string', description: '只截取标题匹配的窗口' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        grid: { type: 'boolean', description: '叠加带屏幕坐标的网格线' },
      },
    },
    run: async (args) => {
      try {
        const target = resolveOptionalPath(registry, args.path, defaultRelativePath('.wexora/screenshots', 'screen', 'png')).replace(/\.[^.]+$/, '') + '.png'
        const r = await captureScreen(target, {
          ...(typeof args.x === 'number' ? { x: args.x } : {}),
          ...(typeof args.y === 'number' ? { y: args.y } : {}),
          ...(typeof args.width === 'number' ? { width: args.width } : {}),
          ...(typeof args.height === 'number' ? { height: args.height } : {}),
          ...(typeof args.window_title === 'string' ? { windowTitle: args.window_title } : {}),
          grid: bool(args.grid, false),
        })
        return r.ok
          ? ok({ ...r, preview: undefined }, `已保存截图：${target}（${r.width ?? '?'}×${r.height ?? '?'}）`, r.preview)
          : fail('SCREENSHOT_FAILED', r.error)
      } catch (error) {
        return fail('SCREENSHOT_FAILED', error)
      }
    },
  }, { overwrite: true })

  registry.register({
    name: 'mouse_click',
    group: 'computer',
    timeoutMs: 20_000,
    description: '在屏幕坐标 (x, y) 模拟鼠标点击（支持左/右/中键、双击，Windows）。',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double_click: { type: 'boolean' } },
      required: ['x', 'y'],
    },
    run: async (args) => {
      const r = await mouseClick(num(args.x, NaN), num(args.y, NaN), { button: args.button === 'right' || args.button === 'middle' ? args.button : 'left', doubleClick: bool(args.double_click, false) })
      return r.ok ? ok(r, `已点击 (${args.x}, ${args.y})`) : fail('MOUSE_FAILED', r.error)
    },
  }, { overwrite: true })

  registry.register({
    name: 'type_text',
    group: 'computer',
    timeoutMs: 30_000,
    description: '向当前焦点窗口输入文本（中文与长文本自动使用剪贴板粘贴并恢复原剪贴板，Windows）。',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    run: async (args) => {
      const r = await typeText(str(args.text))
      return r.ok ? ok(r, `已输入文本（${str(args.text).length} 字）`) : fail('TYPE_FAILED', r.error)
    },
  }, { overwrite: true })

  registry.register({
    name: 'key_press',
    group: 'computer',
    timeoutMs: 20_000,
    description: '模拟按键或组合键：支持 ENTER / {ENTER} / ctrl+c / alt+f4 / win+d / shift+tab 等（Windows）。',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    run: async (args) => {
      const r = await pressKey(str(args.key))
      return r.ok ? ok(r, `已按键：${str(args.key)}`) : fail('KEY_FAILED', r.error ?? 'unsupported key')
    },
  }, { overwrite: true })

  registry.register({
    name: 'window_list',
    group: 'computer',
    timeoutMs: 30_000,
    description: '列出当前 Windows 可见顶层窗口（标题 / PID / 位置 / 大小，JSON 编码无中文乱码）。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await listWindows()
      return r.ok ? ok({ windows: r.windows }, JSON.stringify(r.windows)) : fail('WINDOW_LIST_FAILED', r.error)
    },
  }, { overwrite: true })

  registry.register({
    name: 'window_click',
    group: 'computer',
    timeoutMs: 20_000,
    description: '按窗口标题（支持子串匹配）激活并点击窗口中心（Windows）。',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    run: async (args) => {
      const r = await clickWindow(str(args.title))
      return r.ok ? ok(r, `已点击窗口：${str(args.title)}`) : fail('WINDOW_CLICK_FAILED', r.error)
    },
  }, { overwrite: true })

  registry.register({
    name: 'screen_record',
    group: 'computer',
    timeoutMs: 120_000,
    description: '按 fps 截取主屏幕帧序列到工作区内目录（1-10fps，单次最长 60 秒，Windows）。',
    inputSchema: {
      type: 'object',
      properties: { dir: { type: 'string' }, duration_ms: { type: 'integer' }, fps: { type: 'integer' } },
      required: ['dir'],
    },
    run: async (args) => {
      try {
        const dir = registry.resolvePath(str(args.dir, 'recordings'))
        const durationMs = Math.max(500, Math.min(60_000, num(args.duration_ms, 5000)))
        const fps = Math.max(1, Math.min(10, num(args.fps, 2)))
        const r = await recordScreen(dir, durationMs, fps)
        return r.ok ? ok(r, `已录制 ${r.frames} 帧到 ${dir}`) : fail('SCREEN_RECORD_FAILED', r.error)
      } catch (error) {
        return fail('SCREEN_RECORD_FAILED', error)
      }
    },
  }, { overwrite: true })
}

function parseDocxBlock(item: Record<string, unknown>, resolve: (p: string) => string): DocxBlock {
  const rawType = str(item.type)
  if (rawType === 'pagebreak') return { type: 'pagebreak' }
  if (rawType === 'table') {
    return {
      type: 'table',
      headers: stringArray(item.headers),
      rows: Array.isArray(item.rows) ? item.rows.map((r) => (Array.isArray(r) ? r.map((c) => (typeof c === 'number' ? c : String(c ?? ''))) : [String(r ?? '')])) : [],
    }
  }
  const imagePath = str(item.image_path, str(item.src)).trim()
  if (rawType === 'image' || imagePath !== '') {
    if (imagePath === '') throw new Error('type=image 的块必须提供 image_path')
    return { type: 'image', path: resolve(imagePath), ...(item.width_cm !== undefined ? { widthCm: num(item.width_cm, 14) } : {}), ...(item.alt !== undefined ? { alt: str(item.alt) } : {}), ...(item.align === 'left' || item.align === 'right' || item.align === 'center' ? { align: item.align } : {}) }
  }
  const text = str(item.text)
  if (text.trim() === '') throw new Error('段落块 text 不能为空（分页请用 type:"pagebreak"，表格请用 type:"table"，图片请用 type:"image"）')
  const level = item.level === 1 || item.level === 2 || item.level === 3 ? item.level : undefined
  const variant = rawType === 'quote' || rawType === 'code' || rawType === 'callout' || rawType === 'paragraph' ? rawType : undefined
  const align = item.align === 'center' || item.align === 'right' || item.align === 'justify' || item.align === 'left' ? item.align : undefined
  const list = item.list === 'bullet' || item.list === 'number' ? item.list : undefined
  return {
    text,
    ...(level !== undefined ? { level } : item.heading === true ? { heading: true } : {}),
    ...(variant !== undefined && variant !== 'paragraph' ? { type: variant } : {}),
    ...(item.bold === true ? { bold: true } : {}),
    ...(item.italic === true ? { italic: true } : {}),
    ...(typeof item.size === 'number' ? { size: item.size } : {}),
    ...(typeof item.color === 'string' ? { color: item.color } : {}),
    ...(align !== undefined ? { align } : {}),
    ...(list !== undefined ? { list } : {}),
    ...(typeof item.spaceBefore === 'number' ? { spaceBefore: item.spaceBefore } : {}),
    ...(typeof item.spaceAfter === 'number' ? { spaceAfter: item.spaceAfter } : {}),
  }
}
