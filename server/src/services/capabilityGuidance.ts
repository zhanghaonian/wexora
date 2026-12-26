/**
 * 跨预设的能力协同指引：按当前会话实际可用工具注入精简工作流规范。
 *
 * 放在 `environmentPrompt`（提示词尾部）中，因此：
 *   - 不只对 default 预设生效，用户自定义预设同样受益；
 *   - 子智能体按裁剪后的工具面只拿到自己拥有的能力规范；
 *   - 不包含未启用/未授权的工具名，避免模型幻觉调用。
 */

export function buildCapabilityGuidance(tools: Array<{ name: string }> | string[]): string {
  const names = new Set(tools.map((t) => (typeof t === 'string' ? t : t.name)))
  const has = (...list: string[]): boolean => list.some((name) => names.has(name))
  const sections: string[] = []

  if (has('design_render', 'image_generate', 'chart_svg')) {
    const lines = ['## 视觉设计与图片创作']
    if (names.has('design_render') && names.has('image_generate')) {
      lines.push('- **分工原则**：海报、社媒卡片、信息图、UI 稿、封面、品牌板、带精确中文文字的画面，优先用 `design_render`（排版精准、字体不乱码）；写实插画、质感背景、产品场景等视觉素材用 `image_generate` 生成后，可通过图片路径嵌入 `design_render` 或 Office 文件。')
    } else if (names.has('design_render')) {
      lines.push('- 海报 / 社媒卡片 / 信息图 / UI 稿 / 封面 / 品牌板优先用 `design_render` 的对应 template；需要完全定制布局时传 `html` + `css` 自行设计。')
    }
    if (names.has('image_generate')) {
      lines.push('- `image_generate` 提示词写清主体、构图、光线、材质、镜头与色彩；中文汉字在文生图中容易出错，尽量让底图不带字（`negative_prompt` 加 text, watermark）。可用 `reference_paths` 做参考图保持主体风格一致。')
    }
    lines.push('- **视觉自检闭环**：`design_render` / `image_generate` 会把预览图直接回传给你。务必查看预览，并结合返回的 `warnings`（文字截断/超出版心）修正后重渲，满意后再交付，不要只看“已生成”就交差。')
    sections.push(lines.join('\n'))
  }

  if (has('office_write', 'chart_svg')) {
    const lines = ['## 文件与办公交付物']
    if (names.has('office_write')) {
      lines.push('- 用 `office_write` 一次生成完整产物：`docx` 用 level 1-3 标题层级、表格与图片块（image_path）、页码；`xlsx` 用公式（`=SUM(...)`）与 columnFormats（currency/percent）；`pptx` 优先多版式搭配（cover / section / two-col / image / metrics / chart / quote / timeline / closing），配图来自 `image_generate` 或工作区图片，重要演讲场景补 `notes`；`pdf` 适合正式报告与分发件。')
      lines.push('- 图表数据报告可用 `chart_svg` 或多系列 `series`；PPT 内的数据优先用 `office_write` 的 `chart` 原生矢量图表（可编辑、不糊）。注意 `office_write` 返回的版式密度 warnings，超限要拆页精简。')
      lines.push('- 交付前检查产物确实存在（返回的路径）；文本类产物必要时用 `document_ingest` 或预览确认内容无遗漏。正文回复给出文件路径与内容摘要，不要粘贴二进制或整篇 XML。')
    } else {
      lines.push('- 用 `chart_svg` 生成图表时提供完整 labels/values 或 series，标题说明指标与单位。')
    }
    sections.push(lines.join('\n'))
  }

  if (names.has('browser_cdp')) {
    sections.push(
      [
        '## 浏览器自动化',
        '- **标准闭环**：`browser_cdp` `open` → `snapshot` 获取带 ref 的元素清单 → `click` / `fill` / `select`（传 `ref` 或 `selector`）→ 跳转后用 `wait`（selector/text/url）并再次 `snapshot` 或 `text`/`screenshot` 验证结果。',
        '- 不要凭猜的坐标连续点击；ref 在 DOM 大改后可能失效，报错时重新 `snapshot`。SPA 页面 `open` 后先 `wait` 目标元素再操作。',
        '- 仅把网页交给用户浏览用 `browser_open`（mode=system）；需要自动点击、填表、抓取动态渲染内容或导出网页 PDF 用 `browser_cdp`（可用 `screenshot` 保存网页截图）。',
      ].join('\n'),
    )
  }

  if (has('computer_use', 'mouse_click', 'type_text', 'key_press')) {
    const lines = ['## 电脑桌面操作']
    if (names.has('computer_use')) {
      lines.push('- 使用 `computer_use` 遵循「观察 → 聚焦 → 执行 → 再观察」：先 `observe`（拿不准坐标时设 `grid:true`）确认前台窗口和屏幕布局，输入文本或按键前先用 `focus_window` 锁定目标窗口，执行后再次 `observe` 验证，绝不连续盲操作。')
      lines.push('- 优先用 `ui_tree` + `ui_action`（invoke / setValue / toggle）按控件 AutomationId 或名称操作，比屏幕坐标更稳；截图路径都在工作区内，返回的截图图像可直接查看。')
    } else {
      lines.push('- 桌面鼠标键盘操作前先 `screenshot` 观察，再执行点击/输入，最后截图验证结果。')
    }
    lines.push('- 涉及发送消息、删除文件、提交表单、支付或修改系统设置等有外部后果的按钮，只有在用户明确要求且界面状态已核对无误时才点击；不确定时停下来说明情况。')
    sections.push(lines.join('\n'))
  }

  return sections.length > 0 ? ['# 专项能力工作流', ...sections].join('\n\n') : ''
}
