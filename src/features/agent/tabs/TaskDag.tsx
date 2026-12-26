/**
 * 任务依赖 DAG（P4-7）。
 *
 * 任务板支持 `dependsOn`，但列表视图看不出阻塞关系。这里按拓扑分层：
 *   - 入度为 0 的节点在第 0 列，逐层往右；
 *   - 有环时把剩余节点放到最后一列并标红（后端不阻止成环，UI 要能显示）；
 *   - 边用贝塞尔曲线，箭头指向被依赖方。
 *
 * 纯 SVG，无第三方依赖。
 */
import { useT } from '../../i18n-bridge'
import { AGENT_NS } from '../locales'
import React from 'react'
import type { TaskItem } from '../host'

interface DagNode {
  id: string
  label: string
  status: string
  level: number
  indexInLevel: number
  cyclic: boolean
}

const NODE_WIDTH = 150
const NODE_HEIGHT = 44
const COLUMN_GAP = 56
const ROW_GAP = 16
const PADDING = 16

const STATUS_COLOR: Record<string, string> = {
  pending: 'var(--wx-label-secondary)',
  in_progress: 'var(--wx-state-business-primary, #3b82f6)',
  completed: 'var(--wx-state-success, #16a34a)',
  blocked: 'var(--wx-error-secondary, #dc2626)',
}

/** 拓扑分层；有环时把剩余节点标成 cyclic 并放到最后一层。 */
function layout(tasks: TaskItem[]): { nodes: DagNode[]; edges: Array<{ from: string; to: string }> } {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const indegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    indegree.set(task.id, 0)
    children.set(task.id, [])
  }
  const edges: Array<{ from: string; to: string }> = []
  for (const task of tasks) {
    for (const dep of task.dependsOn ?? []) {
      if (!byId.has(dep)) continue
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      children.get(dep)?.push(task.id)
      edges.push({ from: dep, to: task.id })
    }
  }
  const levels = new Map<string, number>()
  const queue: string[] = []
  for (const [id, degree] of indegree) if (degree === 0) queue.push(id)
  let cursor = 0
  while (cursor < queue.length) {
    const id = queue[cursor]
    cursor += 1
    if (id === undefined) continue
    const level = levels.get(id) ?? 0
    for (const child of children.get(id) ?? []) {
      levels.set(child, Math.max(levels.get(child) ?? 0, level + 1))
      const next = (indegree.get(child) ?? 1) - 1
      indegree.set(child, next)
      if (next === 0) queue.push(child)
    }
  }
  // 有环：剩下的节点没有入度归零的机会。
  const cyclicIds = tasks.filter((task) => !levels.has(task.id)).map((task) => task.id)
  const maxLevel = Math.max(0, ...levels.values())
  for (const id of cyclicIds) levels.set(id, maxLevel + 1)

  const perLevel = new Map<number, number>()
  const nodes: DagNode[] = tasks.map((task) => {
    const level = levels.get(task.id) ?? 0
    const indexInLevel = perLevel.get(level) ?? 0
    perLevel.set(level, indexInLevel + 1)
    return {
      id: task.id,
      label: task.content,
      status: task.status,
      level,
      indexInLevel,
      cyclic: cyclicIds.includes(task.id),
    }
  })
  return { nodes, edges }
}

export function TaskDag(props: { tasks: TaskItem[] }): React.ReactNode {
  const tUi = useT(AGENT_NS);
  const { tasks } = props
  const { nodes, edges } = React.useMemo(() => layout(tasks), [tasks])
  const columns = React.useMemo(() => {
    const map = new Map<number, DagNode[]>()
    for (const node of nodes) {
      const list = map.get(node.level) ?? []
      list.push(node)
      map.set(node.level, list)
    }
    return map
  }, [nodes])

  const maxRows = Math.max(1, ...[...columns.values()].map((list) => list.length))
  const width = Math.max(320, (columns.size || 1) * (NODE_WIDTH + COLUMN_GAP) + PADDING * 2)
  const height = Math.max(120, maxRows * (NODE_HEIGHT + ROW_GAP) + PADDING * 2)

  const position = (node: DagNode): { x: number; y: number } => ({
    x: PADDING + node.level * (NODE_WIDTH + COLUMN_GAP),
    y: PADDING + node.indexInLevel * (NODE_HEIGHT + ROW_GAP),
  })

  if (tasks.length === 0) {
    return <div style={{ padding: 16, color: 'var(--wx-label-secondary)', fontSize: 13 }}>{tUi('noTasksYet')}</div>
  }

  return (
    <div style={{ overflow: 'auto', padding: 8 }}>
      <svg width={width} height={height} role="img" aria-label={tUi('taskDependencyGraph')}>
        <defs>
          <marker id="wx-dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--wx-label-secondary)" />
          </marker>
        </defs>
        {edges.map((edge) => {
          const from = nodes.find((node) => node.id === edge.from)
          const to = nodes.find((node) => node.id === edge.to)
          if (from === undefined || to === undefined) return null
          const a = position(from)
          const b = position(to)
          const x1 = a.x + NODE_WIDTH
          const y1 = a.y + NODE_HEIGHT / 2
          const x2 = b.x
          const y2 = b.y + NODE_HEIGHT / 2
          const mid = (x1 + x2) / 2
          return (
            <path
              key={`${edge.from}->${edge.to}`}
              d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
              fill="none"
              stroke="var(--wx-label-secondary)"
              strokeWidth={1.2}
              markerEnd="url(#wx-dag-arrow)"
              opacity={0.7}
            />
          )
        })}
        {nodes.map((node) => {
          const { x, y } = position(node)
          return (
            <g key={node.id}>
              <rect
                x={x}
                y={y}
                width={NODE_WIDTH}
                height={NODE_HEIGHT}
                rx={8}
                fill="var(--wx-bg-layer-1, rgba(127,127,127,0.08))"
                stroke={node.cyclic ? 'var(--wx-error-secondary, #dc2626)' : STATUS_COLOR[node.status] ?? 'var(--wx-label-secondary)'}
                strokeWidth={node.cyclic ? 1.6 : 1.2}
              />
              <text x={x + 10} y={y + 18} fontSize={12} fill="var(--wx-label-primary)">
                {node.label.length > 18 ? `${node.label.slice(0, 18)}…` : node.label}
              </text>
              <text x={x + 10} y={y + 34} fontSize={10} fill="var(--wx-label-secondary)">
                {node.cyclic ? tUi('dependencyCycle') : node.status}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}