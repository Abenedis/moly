import type { ContentBlock, ContentChunk, SessionUpdate } from '@agentclientprotocol/sdk'
import { createHash, randomUUID } from 'node:crypto'
import { molyScriptTool, scriptDescription } from '../../shared/moly-scripts'
import { outputTail } from '../../shared/tool-output'
import type {
  ChatItem,
  ChatEvent,
  PromptOrigin,
  TurnOrigin,
  CompactProcess,
  CompactOutcome,
  ContinueReason
} from '../../shared/types'
import { lastReplyText, replyTexts, textOf } from '../../shared/content'
import { higgsfieldToolMedia, type HiggsfieldMedia } from '../../shared/higgsfield'
import { plural, tEnglish, t } from '../../renderer/src/strings/t'
import { imageItem, mcpItems, textItem } from '../../shared/mcp-content'
import { withoutTaskRules } from '../finish/merge-policy'
import { redactSecrets, REDACTED } from '../diagnostics/redact'
import {
  folderNoticeIn,
  noticeAfterRefusal,
  noticeAskedAgain,
  type FolderNotice,
  type FolderRefusal
} from '../folder-access/refusal-notice'
import { airMeta, asRecord } from './air'
import { mergeReplay } from './replay-tail'

export function promptHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function contextItem(turnId: string, context: string[]): ChatItem | undefined {
  const texts = context.filter((text) => text.trim() !== '')
  return texts.length > 0
    ? {
        kind: 'user',
        id: `${turnId}:context`,
        turnId,
        context: true,
        content: texts.map((text) => ({ type: 'text', text }))
      }
    : undefined
}

// Exact title the agent adapter sends for a stopped background task; rewording it there disables merging.
const TASK_STOPPED_TITLE = 'Task stopped by user'

const TASKS_STOPPED = {
  operator: 'chat.tasksStopped',
  restart: 'chat.tasksStoppedByRestart',
  'account-switch': 'chat.tasksStoppedByAccountSwitch',
  update: 'chat.tasksStoppedByUpdate'
} as const
type TaskStopCause = keyof typeof TASKS_STOPPED

type MessageKind = 'user' | 'agent' | 'thought'
type ToolItem = Extract<ChatItem, { kind: 'tool' }>
type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
type ToolContent = NonNullable<ToolUpdate['content']>

export const TOOL_INPUT_STRING_LIMIT = 16_000

function toolInput(value: unknown, key = ''): unknown {
  if (/(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|authorization|cookie)/i.test(key))
    return REDACTED
  if (typeof value === 'string') {
    const text = redactSecrets(value).replace(
      /-----BEGIN ((?:[A-Z]+ )?PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
      REDACTED
    )
    return text.length > TOOL_INPUT_STRING_LIMIT
      ? `${text.slice(0, TOOL_INPUT_STRING_LIMIT - 1)}…`
      : text
  }
  if (Array.isArray(value)) return value.map((entry) => toolInput(entry))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, toolInput(entry, key)])
    )
  return value
}

export class Transcript {
  private items: ChatItem[] = []
  private tools = new Map<string, ToolItem>()
  private turnId: string | null = null
  private turnStartedAt: number | null = null
  private replaying = false
  private quietTaskStops = 0
  private replayMessageIds = new Map<string, string>()
  private userMessageId: string | null = null
  private beforeReplay: {
    items: ChatItem[]
    turnId: string | null
    userMessageId: string | null
    turnStartedAt: number | null
    tools: Map<string, ToolItem>
  } | null = null

  constructor(
    private readonly onChange: (event: ChatEvent) => void,
    private readonly promptOrigins: () => PromptOrigin[] = () => []
  ) {}

  get isReplaying(): boolean {
    return this.replaying
  }

  view(): readonly ChatItem[] {
    return this.beforeReplay?.items ?? this.items
  }

  snapshot(): ChatItem[] {
    return structuredClone([...this.view()])
  }

  finalMessage(): string {
    return this.turnId ? lastReplyText(this.items, this.turnId) : ''
  }

  turnText(): string {
    if (!this.turnId) return ''
    return replyTexts(this.items, this.turnId)
      .filter((text) => text !== '')
      .join('\n\n')
  }

  startReplay(): void {
    this.replayMessageIds.clear()
    this.beforeReplay = {
      items: this.items,
      turnId: this.turnId,
      tools: this.tools,
      turnStartedAt: this.turnStartedAt,
      userMessageId: this.userMessageId
    }
    this.replaying = true
    this.items = []
    this.tools = new Map()
    this.turnId = null
    this.userMessageId = null
  }

  endReplay(slashImages: ReadonlyMap<string, ContentBlock[]> = new Map()): void {
    this.closeTurn('replayed')
    this.items = withoutInterruptionMarkers(this.items)
    const origins = this.promptOrigins().slice()
    const expanded: ChatItem[] = []
    for (const item of this.items) {
      expanded.push(item)
      if (item.kind !== 'user') continue
      const messageId = this.replayMessageIds.get(item.id)
      const images = messageId ? slashImages.get(messageId) : undefined
      if (images && !item.content.some((block) => block.type === 'image'))
        item.content.push(...images)
      const hash = promptHash(textOf(item.content))
      const index = origins.findIndex((entry) => entry.hash === hash)
      if (index >= 0) {
        const [entry] = origins.splice(index, 1)
        if (entry.display) {
          const text = textOf(item.content)
          item.content = [
            ...item.content.filter((block) => block.type !== 'text'),
            ...entry.display.texts.map(([start, end]): ContentBlock => ({
              type: 'text',
              text: text.slice(start, end)
            }))
          ]
          const context = contextItem(
            item.turnId,
            entry.display.context.map(([start, end]) => text.slice(start, end))
          )
          if (context) expanded.splice(expanded.length - 1, 0, context)
        }
        item.origin = entry.origin
        item.process = entry.process
        if (entry.reason) item.reason = entry.reason
        const outcome = entry.compactOutcome
        item.compactOutcome =
          outcome?.status === 'writing' || outcome?.status === 'fallback'
            ? { ...outcome, status: 'stopped' }
            : outcome
      }
      item.content = visiblePrompt(item.content)
    }
    this.replayMessageIds.clear()
    this.items = withoutUnansweredContinues(expanded)
    const previous = this.beforeReplay?.items ?? []
    const notices = this.items.filter((item) => item.kind === 'notice')
    const items = previous.some((item) => item.kind !== 'notice')
      ? [...mergeReplay(previous, this.items), ...notices]
      : [...previous, ...this.items]
    this.restore(items)
    this.onChange({ type: 'chat-replace', items: this.snapshot() })
  }

  abortReplay(): void {
    this.replayMessageIds.clear()
    if (!this.beforeReplay) return
    this.replaying = false
    this.items = this.beforeReplay.items
    this.tools = this.beforeReplay.tools
    this.turnId = this.beforeReplay.turnId
    this.turnStartedAt = this.beforeReplay.turnStartedAt
    this.userMessageId = this.beforeReplay.userMessageId
    this.beforeReplay = null
  }

  openTurn(
    turnId: string,
    content: ContentBlock[],
    origin?: TurnOrigin,
    process?: CompactProcess,
    context: string[] = [],
    reason?: ContinueReason
  ): void {
    if (origin === 'continue') {
      const index = this.items.findLastIndex((item) => item.kind !== 'turn-end')
      const last = this.items[index]
      if (last?.kind === 'user' && last.origin === 'continue') {
        this.items.splice(index)
        this.onChange({ type: 'chat-replace', items: this.snapshot() })
      }
    }
    this.turnId = turnId
    this.turnStartedAt = Date.now()
    const item: Extract<ChatItem, { kind: 'user' }> = {
      kind: 'user',
      id: randomUUID(),
      turnId: this.turnId,
      content: visiblePrompt(content),
      process,
      ...(origin ? { origin } : {}),
      ...(reason ? { reason } : {}),
      createdAt: new Date().toISOString()
    }
    const added = contextItem(this.turnId, context)
    if (added) this.add(added)
    this.add(item)
  }

  injectUser(content: ContentBlock[]): string {
    const id = randomUUID()
    this.add({
      kind: 'user',
      id,
      turnId: this.currentTurn(),
      content,
      createdAt: new Date().toISOString()
    })
    return id
  }

  noteAnswerImages(answerId: string, count: number, queuedEntryId: string): void {
    const item = this.items.find(({ id }) => id === answerId)
    if (item?.kind !== 'user') return
    item.answerImages = { count, queuedEntryId }
    this.changed(item)
  }

  answerImagesSent(entryId: string): void {
    for (const item of this.items) {
      if (item.kind !== 'user' || item.answerImages?.queuedEntryId !== entryId) continue
      item.answerImages = { count: item.answerImages.count }
      this.changed(item)
    }
  }

  // An entry that left the queue unsent takes its waiting note with it.
  dropWaitingAnswerImages(queued: ReadonlySet<string>): void {
    for (const item of this.items) {
      const entryId = item.kind === 'user' ? item.answerImages?.queuedEntryId : undefined
      if (item.kind !== 'user' || entryId === undefined || queued.has(entryId)) continue
      delete item.answerImages
      this.changed(item)
    }
  }

  beginAutonomousTurn(): void {
    this.turnStartedAt ??= Date.now()
  }

  closeTurn(stopReason: string): void {
    if (!this.turnId) {
      this.turnStartedAt = null
      return
    }
    if (!this.replaying && this.turnStartedAt !== null) {
      const durationMs = Math.max(0, Date.now() - this.turnStartedAt)
      for (const item of this.items) {
        if (item.kind !== 'agent' || item.turnId !== this.turnId) continue
        item.durationMs = durationMs
        this.changed(item)
      }
    }
    this.turnStartedAt = null
    this.add({ kind: 'turn-end', id: randomUUID(), turnId: this.turnId, stopReason })
    this.turnId = null
  }

  restore(saved: readonly ChatItem[]): void {
    this.clear()
    this.items = structuredClone([...saved])
    for (const item of this.items) if (item.kind === 'tool') this.tools.set(item.id, item)
  }

  clear(): void {
    this.items = []
    this.tools.clear()
    this.turnStartedAt = null
    this.turnId = null
    this.userMessageId = null
    this.beforeReplay = null
    this.replaying = false
    this.replayMessageIds.clear()
  }

  // Results Moly read from a call it forwarded, which an agent may not report back in full. The
  // agent reports a call before running it, so its item is already here.
  attachMedia(toolCallId: string, media: HiggsfieldMedia[]): void {
    const tool = this.tools.get(toolCallId)
    if (!tool || tool.status === 'failed' || media.length === 0) return
    tool.media = media
    this.changed(tool)
  }

  setCompactOutcome(outcome: CompactOutcome): void {
    const item = this.items.findLast((item) => item.kind === 'user' && item.process === 'handover')
    if (item?.kind !== 'user') return
    item.compactOutcome = outcome
    this.changed(item)
  }

  notice(text: string, signInAccountId?: string): string {
    const id = randomUUID()
    this.add({ kind: 'notice', id, turnId: null, text, signInAccountId })
    return id
  }

  // view(), so during a replay the notices shown before it still count.
  folderAccessRefused(refusal: FolderRefusal): void {
    const notice = noticeAfterRefusal(this.view(), refusal, randomUUID())
    if (notice) this.putFolderNotice(notice)
  }

  folderNotice(id: string): FolderNotice {
    const notice = folderNoticeIn(this.view(), id)
    if (!notice) throw new Error(t('folderAccess.noticeGone'))
    return notice
  }

  folderAccessAskedAgain(id: string, askedAt: number): void {
    this.putFolderNotice(noticeAskedAgain(this.folderNotice(id), askedAt))
  }

  private putFolderNotice(notice: FolderNotice): void {
    const items = this.beforeReplay?.items ?? this.items
    const at = items.findIndex(({ id }) => id === notice.id)
    if (at < 0) {
      this.add(notice)
      return
    }
    items[at] = notice
    this.changed(notice)
  }

  removeNotice(id: string): void {
    this.removeNotices((notice) => notice.id === id)
  }

  removeNotices(matches: (notice: Extract<ChatItem, { kind: 'notice' }>) => boolean): void {
    const items = this.items.filter((item) => item.kind !== 'notice' || !matches(item))
    if (items.length === this.items.length) return
    this.items = items
    this.onChange({ type: 'chat-replace', items: this.snapshot() })
  }

  // The caller names what it stopped itself, so the agent's own "stopped by user" line is dropped meanwhile.
  async withoutTaskStopNotices<T>(work: () => Promise<T>): Promise<T> {
    this.quietTaskStops++
    try {
      return await work()
    } finally {
      this.quietTaskStops--
    }
  }

  // A compaction the agent starts on its own, between Moly's turns: its item is a turn of its own,
  // closed at once, so a prompt sent meanwhile opens a separate turn.
  addAgentCompaction(update: ToolUpdate): void {
    const isNew = !this.tools.has(update.toolCallId)
    const turnId = randomUUID()
    this.upsertTool(update, turnId)
    if (isNew) this.add({ kind: 'turn-end', id: randomUUID(), turnId, stopReason: 'end_turn' })
  }

  apply(
    update: SessionUpdate,
    { stopCause = 'operator' }: { stopCause?: TaskStopCause } = {}
  ): void {
    switch (update.sessionUpdate) {
      case 'notice':
        this.addNotice(update, stopCause)
        return
      // A live turn's user item comes from the prompt itself; only replay rebuilds it from chunks.
      case 'user_message_chunk':
        if (this.replaying) this.replayUserChunk(update)
        return
      case 'agent_message_chunk':
        this.chunk('agent', update.content, update.messageId)
        return
      case 'agent_thought_chunk':
        this.chunk('thought', update.content, update.messageId)
        return
      case 'tool_call':
      case 'tool_call_update':
        this.upsertTool(update)
        return
    }
  }

  // Each prompt is its own user message, so a new messageId also opens a turn: a prompt that got
  // no reply (a crash, an early cancel) must not merge into the next one.
  private replayUserChunk({ content, messageId = null }: ContentChunk): void {
    if (this.items.at(-1)?.kind !== 'user' || messageId !== this.userMessageId) {
      this.closeTurn('replayed')
      this.turnId = randomUUID()
    }
    this.userMessageId = messageId
    this.chunk('user', content)
    const item = this.items.at(-1)
    if (item?.kind === 'user' && messageId) this.replayMessageIds.set(item.id, messageId)
  }

  // The agent's id for a message splits items: a chunk naming another message starts a new item,
  // one without an id continues the open item.
  private chunk(kind: MessageKind, block: ContentBlock, messageId?: string | null): void {
    const turnId = this.currentTurn()
    const last = this.items.at(-1)
    const id = messageId || undefined
    const open =
      last?.kind === kind &&
      last.turnId === turnId &&
      (!id || (last.kind !== 'user' && last.messageId === id))
        ? last
        : undefined
    if (!open) {
      this.add({
        kind,
        id: randomUUID(),
        turnId,
        content: [block],
        ...(id ? { messageId: id } : {}),
        ...(this.replaying ? {} : { createdAt: new Date().toISOString() })
      })
      return
    }
    const tail = open.content.at(-1)
    if (tail?.type === 'text' && block.type === 'text') {
      open.content[open.content.length - 1] = { ...tail, text: tail.text + block.text }
      if (!this.replaying) this.onChange({ type: 'chat-append', itemId: open.id, text: block.text })
      return
    }
    open.content.push(block)
    this.changed(open)
  }

  private upsertTool(update: ToolUpdate, turnId?: string): void {
    const script = molyScriptTool(update)
    const toolName = toolNameOf(update._meta) ?? (script ? (update.title ?? script) : null)
    const existing = this.tools.get(update.toolCallId)
    if (!existing) {
      const tool: ToolItem = {
        kind: 'tool',
        id: update.toolCallId,
        turnId: turnId ?? this.currentTurn(),
        title:
          (script ? scriptDescription(update.rawInput) : null) ??
          commandTitle(update._meta) ??
          update.title ??
          '',
        toolName,
        status: update.status ?? 'pending',
        startedAt: new Date().toISOString(),
        content: toolContent(update, []),
        input: toolInput(update.rawInput),
        output: nextOutput(update),
        meta: toolMeta(update._meta)
      }
      withMedia(tool, update.rawOutput)
      this.stampCompletion(tool)
      this.add(tool)
      return
    }
    const delta = deltaOnly(update)
    if (delta !== undefined) {
      existing.output = nextOutput(update, existing.output)
      if (!this.replaying) {
        this.onChange({ type: 'chat-tool-output', itemId: existing.id, text: delta })
      }
      return
    }
    if (update._meta) existing.meta = mergeMeta(existing.meta ?? {}, toolMeta(update._meta) ?? {})
    const scriptName = molyScriptTool({
      title: toolName ?? existing.toolName,
      _meta: existing.meta
    })
    existing.title =
      (scriptName ? scriptDescription(update.rawInput ?? existing.input) : null) ??
      commandTitle(existing.meta) ??
      update.title ??
      existing.title
    existing.status = update.status ?? existing.status
    this.stampCompletion(existing)
    existing.content = toolContent(update, existing.content)
    existing.output = nextOutput(update, existing.output)
    existing.toolName = toolName ?? existing.toolName
    if (update.rawInput !== undefined) existing.input = toolInput(update.rawInput)
    withMedia(existing, update.rawOutput)
    this.changed(existing)
  }

  private stampCompletion(tool: ToolItem): void {
    if (!this.replaying && (tool.status === 'completed' || tool.status === 'failed'))
      tool.completedAt ??= new Date().toISOString()
  }

  private currentTurn(): string {
    this.turnId ??= randomUUID()
    return this.turnId
  }

  private addNotice(
    { title, description }: Extract<SessionUpdate, { sessionUpdate: 'notice' }>,
    stopCause: TaskStopCause
  ): void {
    if (title !== TASK_STOPPED_TITLE) {
      this.notice(description ? t('chat.adapterNotice', { title, description }) : title)
      return
    }
    if (stopCause === 'operator' && this.quietTaskStops > 0) return
    const task = (description ?? '').replace(/\.$/, '')
    const last = this.items.at(-1)
    const merging = last?.kind === 'notice' && last.tasks ? last : undefined
    const tasks = [...(merging?.tasks ?? []), task]
    const text = plural(TASKS_STOPPED[stopCause], tasks.length)
    if (merging) {
      merging.tasks = tasks
      merging.text = text
      this.changed(merging)
    } else this.add({ kind: 'notice', id: randomUUID(), turnId: null, text, tasks })
  }

  private add(item: ChatItem): void {
    if (item.kind === 'tool') this.tools.set(item.id, item)
    this.items.push(item)
    this.changed(item)
  }

  private changed(item: ChatItem): void {
    if (!this.replaying) this.onChange({ type: 'chat', item: structuredClone(item) })
  }
}

function commandTitle(meta: unknown): string | undefined {
  const title = airMeta(meta)?.commandTitle
  return typeof title === 'string' ? title : undefined
}

function mergeMeta(
  previous: Record<string, unknown>,
  update: Record<string, unknown>
): Record<string, unknown> {
  const merged = { ...previous, ...update }
  for (const [key, value] of Object.entries(update)) {
    const old = asRecord(previous[key])
    const next = asRecord(value)
    if (old && next) merged[key] = mergeMeta(old, next)
  }
  return merged
}

function toolMeta(meta: ToolUpdate['_meta']): Record<string, unknown> | undefined {
  if (!meta) return undefined
  return Object.fromEntries(
    Object.entries(meta).filter(
      ([key]) => key !== 'terminal_output' && key !== 'terminal_output_delta'
    )
  )
}

// A streaming command's output travels as its delta alone; an update that changes anything else
// on the item sends the whole item.
function deltaOnly({
  status,
  title,
  content,
  rawInput,
  rawOutput,
  _meta
}: ToolUpdate): string | undefined {
  if (rawInput !== undefined) return undefined
  if (status != null || title != null || content != null || rawOutput != null) return undefined
  if (Object.keys(_meta ?? {}).some((key) => key !== 'terminal_output_delta')) return undefined
  const delta = asRecord(_meta?.terminal_output_delta)?.data
  return typeof delta === 'string' ? delta : undefined
}

function nextOutput(update: ToolUpdate, previous?: string): string | undefined {
  const output = asRecord(update._meta?.terminal_output)?.data
  if (typeof output === 'string') return outputTail(output)
  const delta = asRecord(update._meta?.terminal_output_delta)?.data
  if (typeof delta === 'string') return outputTail((previous ?? '') + delta)
  const text = outputText(update.rawOutput)
  return text === undefined ? previous : outputTail(text)
}

// An image in an MCP result moves out of the output text, which is cut to a tail, into content.
function resultImages(rawOutput: unknown): ToolContent {
  return (mcpItems(rawOutput) ?? []).flatMap((item) => {
    const image = imageItem(item)
    return image
      ? [{ type: 'content' as const, content: { type: 'image' as const, ...image } }]
      : []
  })
}

function toolContent(update: ToolUpdate, previous: ToolContent): ToolContent {
  const images = resultImages(update.rawOutput)
  return images.length > 0
    ? [...(update.content ?? previous), ...images]
    : (update.content ?? previous)
}

// Read from the whole result: the output text is cut to a tail and leaves structuredContent out.
function withMedia(tool: ToolItem, rawOutput: unknown): void {
  if (tool.status === 'failed') delete tool.media
  else if (rawOutput !== undefined && rawOutput !== null) {
    const media = higgsfieldToolMedia(tool.toolName ?? tool.title, rawOutput)
    if (media.length > 0) tool.media = media
  }
}

function outputText(rawOutput: unknown): string | undefined {
  if (rawOutput === undefined || rawOutput === null) return undefined
  if (typeof rawOutput === 'string') return rawOutput
  const items = mcpItems(rawOutput)
  if (items?.some((item) => imageItem(item) || textItem(item)))
    return items.map(textItem).filter(Boolean).join('\n')
  if (Array.isArray(rawOutput)) {
    return rawOutput
      .flatMap((block: unknown) => {
        const value = asRecord(block)
        return value?.type === 'text' && typeof value.text === 'string' ? [value.text] : []
      })
      .join('\n')
  }
  return JSON.stringify(rawOutput)
}

// claude-agent-acp names the underlying tool (e.g. "Agent" for a subagent) only in _meta.
function toolNameOf(meta: { [key: string]: unknown } | null | undefined): string | null {
  const name = asRecord(meta?.claudeCode)?.toolName
  return typeof name === 'string' ? name : null
}

// A continue the agent recorded but never answered is a retry's trace; the chat shows the one the
// live path keeps, not each recorded attempt.
function withoutUnansweredContinues(items: ChatItem[]): ChatItem[] {
  const answered = new Set(
    items.flatMap((item) =>
      item.kind !== 'user' && item.kind !== 'turn-end' && item.turnId ? [item.turnId] : []
    )
  )
  const continuePrompt = tEnglish('prompts.continue')
  return items.filter(
    (item) =>
      !(
        item.kind === 'user' &&
        textOf(item.content) === continuePrompt &&
        !answered.has(item.turnId)
      )
  )
}

// Claude Code records this line in its history when a turn is cut short; it is not something the operator wrote.
const INTERRUPTION_MARKER = /^\[Request interrupted by user[^\]]*\]$/

function withoutInterruptionMarkers(items: ChatItem[]): ChatItem[] {
  const kept = items.filter(
    (item) => !(item.kind === 'user' && INTERRUPTION_MARKER.test(textOf(item.content).trim()))
  )
  const turns = new Set(kept.flatMap((item) => (item.kind === 'turn-end' ? [] : [item.turnId])))
  return kept.filter((item) => item.kind !== 'turn-end' || turns.has(item.turnId))
}

function visiblePrompt(content: ContentBlock[]): ContentBlock[] {
  return content.map((block) =>
    block.type === 'text' ? { ...block, text: withoutTaskRules(block.text) } : block
  )
}
