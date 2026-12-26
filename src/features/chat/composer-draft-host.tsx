/**
 * Composer 草稿桥宿主（挂在 `conversation.input.right` 的隐形组件，渲染 `null`）。
 * 通过官方 `inputActions.setDraft/addImages/submit` 与 `ConversationController.createDraftImages`
 * 把外部面板（右栏浏览器批注）的内容写进真实输入状态机与草稿图片轨道。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { registerSessionDraftBridge, type SessionDraftBridge } from './composer-draft-bridge'

interface DraftHostProps {
  sessionId: string
  inputActions?: {
    setDraft: (text: string) => void
    addImages: (ids: readonly never[]) => boolean
    submit: () => void
  }
  useInput?: <T,>(selector: (state: { draft: string }) => T) => T
}

interface ConversationDraftFactory {
  createDraftImages?: (files: readonly File[]) => ReadonlyArray<{ id: unknown }>
}

function dataUrlToFile(dataUrl: string, name: string): File {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
  if (match === null) throw new Error('图片数据格式不正确（非 base64 dataURL）')
  const mime = match[1]!.trim().length > 0 ? match[1]! : 'image/png'
  const binary = atob(match[2]!)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], name, { type: mime })
}

const fallbackUseInput = <T,>(selector: (state: { draft: string }) => T): T => selector({ draft: '' })

export function ComposerDraftBridgeHost(props: DraftHostProps & { conversation: ConversationDraftFactory | undefined }): null {
  const tUi = useT(WEXORA_CHAT_NS);
  const { sessionId, inputActions, useInput, conversation } = props
  // E-11：hook 必须无条件调用（缺省 useInput 用同名 fallback hook 兜底）。
  const useDraftHook = useInput ?? fallbackUseInput
  const draftText = useDraftHook((state) => state.draft)
  const draftRef = React.useRef(draftText)
  draftRef.current = draftText

  React.useEffect(() => {
    if (inputActions === undefined) return undefined
    const bridge: SessionDraftBridge = {
      sessionId,
      fillDraft: async (text, imageDataUrls, mode) => {
        const prev = draftRef.current
        const next = prev.trim().length > 0 ? `${prev.replace(/\s+$/, '')}\n\n${text}` : text
        inputActions.setDraft(next)
        draftRef.current = next
        if (imageDataUrls.length > 0) {
          if (conversation?.createDraftImages === undefined) {
            return { ok: false, reason: tUi('draftImageServiceUnavailableText') }
          }
          const files = imageDataUrls.map((url, idx) => dataUrlToFile(url, `element-note-${Date.now()}-${idx + 1}.png`))
          const attachments = conversation.createDraftImages(files)
          const ok = inputActions.addImages(attachments.map((a) => a.id) as never)
          if (!ok) return { ok: false, reason: tUi('imageCouldNotBeAdded') }
        }
        if (mode === 'send') {
          window.setTimeout(() => {
            inputActions.submit()
          }, 80)
        }
        return { ok: true }
      },
    }
    registerSessionDraftBridge(sessionId, bridge)
    return () => registerSessionDraftBridge(sessionId, null)
  }, [sessionId, inputActions, conversation, tUi])

  return null
}

export function registerComposerDraftBridge(ctx: Context): void {
  let conversation: ConversationDraftFactory | undefined
  try {
    conversation = ctx.get('conversation') as unknown as ConversationDraftFactory | undefined
  } catch {
    conversation = undefined
  }
  ctx.slots.inject('conversation.input.right', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.right',
        id: 'wexora-composer-draft-bridge',
        order: 999,
        inject: (sessionId: string) => ({ sessionId }),
      },
      ((p: DraftHostProps) => <ComposerDraftBridgeHost {...p} conversation={conversation} />) as never,
    ),
  )
}
