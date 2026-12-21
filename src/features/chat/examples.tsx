/**
 * 示例任务（P8-13）：点一下把示例 prompt 插到输入框。
 */
import React from 'react'

const EXAMPLES: Array<{ title: string; prompt: string }> = [
  {
    title: '整理当前工作区',
    prompt: '请列出当前工作区的文件结构，找出可以整理的重复 / 临时文件，并给我一个清理建议（先不要删除）。',
  },
  {
    title: '解释一段代码',
    prompt: '请读取当前工作区里最相关的代码文件，解释它的整体结构和关键函数，并指出可能的风险。',
  },
  {
    title: '写一个日报',
    prompt: '请根据今天的任务和会话记录，生成一份 Markdown 日报，包含完成事项、风险和明日计划。',
  },
  {
    title: '做一个方案对比',
    prompt: '针对当前任务给出 3 种可行方案，比较成本、风险和可维护性，最后推荐一个并说明理由。',
  },
]

function insert(text: string): void {
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
  if (textarea === undefined) return
  textarea.focus()
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  textarea.value = `${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`
  textarea.selectionStart = textarea.selectionEnd = start + text.length
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

export function ExampleTasks(): React.ReactNode {
  const [open, setOpen] = React.useState(false)
  return (
    <div style={{ position: 'fixed', right: 14, bottom: 14, zIndex: 9997 }}>
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        style={{
          height: 34,
          padding: '0 12px',
          borderRadius: 999,
          border: '1px solid var(--wx-border-l2)',
          background: 'var(--wx-bg-layer-1)',
          color: 'var(--wx-label-secondary)',
          cursor: 'pointer',
          fontSize: 12,
        }}
      >
        示例任务
      </button>
      {open && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            bottom: 42,
            width: 300,
            padding: 10,
            background: 'var(--wx-bg-layer-1)',
            border: '1px solid var(--wx-border-l2)',
            borderRadius: 12,
            boxShadow: '0 8px 30px rgba(0,0,0,0.2)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {EXAMPLES.map((example) => (
            <button
              key={example.title}
              type="button"
              onClick={() => {
                insert(example.prompt)
                setOpen(false)
              }}
              style={{
                textAlign: 'left',
                padding: '8px 10px',
                border: '1px solid var(--wx-border-l2)',
                borderRadius: 8,
                background: 'transparent',
                color: 'var(--wx-label-primary)',
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600 }}>{example.title}</div>
              <div style={{ color: 'var(--wx-label-tertiary)', fontSize: 11, marginTop: 2 }}>{example.prompt.slice(0, 42)}…</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
