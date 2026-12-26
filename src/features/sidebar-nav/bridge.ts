/**
 * 打开设置面板并定位到某个分区。
 *
 * 设置面板由 `dsh-client-ui-settings-general` / `-models` 等官方包渲染，
 * Wexora 没有它的命令式句柄，只能点它自己的入口：先点侧栏「设置」打开面板，
 * 再点左侧导航里对应的分区。
 */

function fire(el: Element | undefined, opts: MouseEventInit): boolean {
  if (el === undefined) return false
  const base: MouseEventInit = { bubbles: true, cancelable: true, view: window, ...opts }
  el.dispatchEvent(new PointerEvent('pointerdown', base))
  el.dispatchEvent(new MouseEvent('mousedown', base))
  el.dispatchEvent(new PointerEvent('pointerup', base))
  el.dispatchEvent(new MouseEvent('mouseup', base))
  el.dispatchEvent(new MouseEvent('click', base))
  return true
}

function leaf(text: string): Element | undefined {
  // 排除 Wexora 自己注入的节点（侧栏入口），否则点「插件」会命中侧栏那一项。
  return [...document.querySelectorAll('*')].find(
    (el) =>
      el.children.length === 0 &&
      el.textContent?.trim() === text &&
      el.closest('[data-wexora]') === null,
  )
}

function firstLeaf(labels: readonly string[]): Element | undefined {
  for (const label of labels) {
    const found = leaf(label)
    if (found !== undefined) return found
  }
  return undefined
}

function sectionLabels(section: string): string[] {
  const normalized = section.trim().toLowerCase()
  if (normalized === 'system' || section === '系统') return ['系统', 'System']
  if (normalized === 'model' || normalized === 'models' || section === '模型') return ['模型', 'Model', 'Models']
  return [section]
}

export function openWexoraSettings(section?: string): void {
  const trigger = firstLeaf(['设置', 'Settings'])
  if (trigger === undefined) return
  fire(trigger, {})
  if (section === undefined || section.trim() === '') return
  const labels = sectionLabels(section)
  // 设置面板是异步打开的，轮询等目标分区出现再点；兼容中英文界面与 'system' 语义键。
  const deadline = Date.now() + 4000
  const tick = (): void => {
    const target = firstLeaf(labels)
    if (target !== undefined) {
      fire(target, {})
      return
    }
    if (Date.now() < deadline) window.setTimeout(tick, 250)
  }
  window.setTimeout(tick, 400)
}
