/**
 * 智能体页 · 任务标签页。
 *
 * 任务板是会话级的（`task.list`），每条任务有 content / status / dependsOn /
 * note。这里提供逐条 CRUD 与状态切换；依赖只读展示（后端 `task.update` 支持
 * dependsOn，但 UI 不引入多选编辑器，保持与框架任务板一致的轻量形态）。
 */

import React from 'react'
import type { AgentHost, TaskItem, TaskStatus } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  IconButton,
  StatusChip,
  messageOf,
  taskStatusColor,
  taskStatusLabel,
  useProjection,
  type ProjectionFaceResolver,
  type Translate,
} from './shared'
import { TaskDag } from './TaskDag'
import { formatDateTime } from './format'

export interface TasksTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
  workspaceId?: string
  projectionFace?: ProjectionFaceResolver
}

const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'completed', 'blocked']

export function TasksTab(props: TasksTabProps): React.ReactNode {
  const { host, t, sessionId, workspaceId, projectionFace } = props
  const [loadedTasks, setLoadedTasks] = React.useState<TaskItem[]>([])
  const [boardTasks, setBoardTasks] = React.useState<TaskItem[]>([])
  const [boardContent, setBoardContent] = React.useState('')
  const [boardScope, setBoardScope] = React.useState<'workspace' | 'global'>('global')
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [content, setContent] = React.useState('')
  const [editing, setEditing] = React.useState<string | null>(null)
  const [editContent, setEditContent] = React.useState('')
  const [editNote, setEditNote] = React.useState('')
  /** P4-7：任务板视图（列表 / 依赖 DAG）。 */
  const [boardView, setBoardView] = React.useState<'list' | 'dag'>('list')

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setLoadedTasks([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setLoadedTasks(await host.taskList(sessionId))
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, sessionId, t])

  const run = React.useCallback(async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }, [busy, load, t])

  // 会话投影优先：agent 在对话里改任务时，这里即时跟着变。
  const projected = useProjection<TaskItem[]>(projectionFace, sessionId, 'tasks')
  const tasks = projected === undefined ? loadedTasks : projected

  const loadBoard = React.useCallback(async (): Promise<void> => {
    try {
      setBoardTasks(
        await host.taskBoardList(
          boardScope,
          boardScope === 'workspace' ? workspaceId : undefined,
        ),
      )
    } catch (cause) {
      setError(messageOf(cause, t))
    }
  }, [boardScope, host, t, workspaceId])

  React.useEffect(() => {
    void loadBoard()
  }, [loadBoard])

  const addBoardTask = (): void => {
    const text = boardContent.trim()
    if (text.length === 0) return
    void run(async () => {
      await host.taskBoardCreate({
        content: text,
        scope: boardScope,
        ...(boardScope === 'workspace' && workspaceId !== undefined ? { workspaceId } : {}),
      })
      setBoardContent('')
      await loadBoard()
    })
  }

  const setBoardStatus = (taskId: string, status: TaskStatus): void => {
    void run(async () => {
      await host.taskBoardUpdate({ taskId, status })
      await loadBoard()
    })
  }

  const removeBoardTask = (taskId: string): void => {
    void run(async () => {
      await host.taskBoardRemove(taskId)
      await loadBoard()
    })
  }

  React.useEffect(() => {
    void load()
  }, [load])

  if (sessionId === undefined) {
    return (
      <section className="wx-agent-section">
        <Hint text={t('taskNoSession')} />
      </section>
    )
  }

  const createTask = (): void => {
    void run(async () => {
      const trimmed = content.trim()
      if (trimmed.length === 0) throw new Error(t('itemRequired'))
      await host.taskCreate({ sessionId, content: trimmed })
      setContent('')
    })
  }

  const changeStatus = (taskId: string, status: TaskStatus): void => {
    void run(async () => {
      await host.taskSetStatus({ sessionId, taskId, status })
    })
  }

  const removeTask = (taskId: string): void => {
    void run(async () => {
      await host.taskRemove({ sessionId, taskId })
    })
  }

  const startEdit = (task: TaskItem): void => {
    setEditing(task.id)
    setEditContent(task.content)
    setEditNote(task.note ?? '')
  }

  const saveEdit = (taskId: string): void => {
    void run(async () => {
      const next = editContent.trim()
      if (next.length === 0) throw new Error(t('itemRequired'))
      const note = editNote.trim()
      await host.taskUpdate({
        sessionId,
        taskId,
        content: next,
        ...(note.length === 0 ? {} : { note }),
      })
      setEditing(null)
    })
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <div className="wx-agent-toolbar" style={{ flex: 1 }}>
          <input
            className="wx-agent-search"
            style={{ flex: 1, width: 'auto' }}
            placeholder={t('taskContentPlaceholder')}
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
          <AgentButton label={t('taskCreate')} variant="primary" disabled={busy} onClick={createTask} />
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
        </div>
      </div>

      <ErrorText text={error} />

      {tasks.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('tasksEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {tasks.map((task) =>
            editing === task.id ? (
              <div key={task.id} className="wx-agent-row" style={{ alignItems: 'flex-start' }}>
                <div className="wx-agent-row-main" style={{ gap: 6 }}>
                  <input
                    className="wx-agent-field"
                    value={editContent}
                    onChange={(event) => setEditContent(event.target.value)}
                  />
                  <input
                    className="wx-agent-field"
                    placeholder={t('taskNote')}
                    value={editNote}
                    onChange={(event) => setEditNote(event.target.value)}
                  />
                </div>
                <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={() => saveEdit(task.id)} />
                <AgentButton label={t('cancel')} onClick={() => setEditing(null)} />
              </div>
            ) : (
              <div key={task.id} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">{task.content}</span>
                  {task.dependsOn.length > 0 && (
                    <span className="wx-agent-row-meta">
                      {t('taskDependencies')}: {task.dependsOn.join(', ')}
                    </span>
                  )}
                  {task.note !== undefined && task.note.length > 0 && (
                    <span className="wx-agent-row-meta">{task.note}</span>
                  )}
                </div>
                <select
                  className="wx-agent-select"
                  value={task.status}
                  disabled={busy}
                  onChange={(event) => changeStatus(task.id, event.target.value as TaskStatus)}
                >
                  {TASK_STATUSES.map((status) => (
                    <option key={status} value={status}>{taskStatusLabel(t, status)}</option>
                  ))}
                </select>
                <StatusChip label={taskStatusLabel(t, task.status)} color={taskStatusColor(task.status)} />
                <IconButton label={t('taskEdit')} disabled={busy} onClick={() => startEdit(task)}>
                  ✎
                </IconButton>
                <IconButton label={t('taskDelete')} disabled={busy} onClick={() => removeTask(task.id)} />
              </div>
            ),
          )}
        </div>
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 18 }}>
        <div className="wx-agent-toolbar" style={{ flex: 1 }}>
          <input
            className="wx-agent-search"
            style={{ flex: 1, width: 'auto' }}
            placeholder={t('taskBoardContent')}
            value={boardContent}
            onChange={(event) => setBoardContent(event.target.value)}
          />
          <select
            className="wx-agent-select"
            value={boardScope}
            onChange={(event) => setBoardScope(event.target.value as 'workspace' | 'global')}
          >
            <option value="global">{t('taskBoardGlobal')}</option>
            <option value="workspace">{t('taskBoardWorkspace')}</option>
          </select>
          <AgentButton label={t('taskBoardAdd')} variant="primary" disabled={busy} onClick={addBoardTask} />
          <AgentButton label={t('refresh')} disabled={busy} onClick={() => void loadBoard()} />
          {/* P4-7：依赖 DAG 视图。 */}
          <AgentButton
            label={boardView === 'dag' ? t('taskBoardListView') : t('taskBoardDagView')}
            disabled={boardTasks.length === 0}
            onClick={() => setBoardView((current) => (current === 'dag' ? 'list' : 'dag'))}
          />
        </div>
      </div>
      <Hint text={t('taskBoardHint')} />

      {boardTasks.length === 0 ? (
        <EmptyState text={t('taskBoardEmpty')} />
      ) : boardView === 'dag' ? (
        <div className="wx-agent-card">
          <TaskDag tasks={boardTasks} />
        </div>
      ) : (
        <div className="wx-agent-card">
          {boardTasks.map((task) => (
            <div key={task.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{task.content}</span>
                <span className="wx-agent-row-meta">
                  {task.scope === 'workspace' ? t('taskBoardWorkspace') : t('taskBoardGlobal')}
                  {task.priority !== undefined && task.priority !== 'normal' ? ` · ${task.priority}` : ''}
                  {task.dueAt !== undefined ? ` · ${formatDateTime(task.dueAt)}` : ''}
                  {task.note !== undefined && task.note.length > 0 ? ` · ${task.note}` : ''}
                </span>
              </div>
              <select
                className="wx-agent-select"
                value={task.status}
                disabled={busy}
                onChange={(event) => setBoardStatus(task.id, event.target.value as TaskStatus)}
              >
                {TASK_STATUSES.map((status) => (
                  <option key={status} value={status}>{taskStatusLabel(t, status)}</option>
                ))}
              </select>
              <StatusChip label={taskStatusLabel(t, task.status)} color={taskStatusColor(task.status)} />
              <IconButton label={t('taskDelete')} disabled={busy} onClick={() => removeBoardTask(task.id)} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
