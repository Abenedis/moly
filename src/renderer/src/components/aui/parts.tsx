import { Disclosure } from '../Disclosure'
import { useAui, useAuiState } from '@assistant-ui/react'
import type {
  FileMessagePartProps,
  ImageMessagePartProps,
  ReasoningMessagePartProps,
  TextMessagePartProps,
  ToolCallMessagePartProps
} from '@assistant-ui/react'
import { Check, FileText } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useMoly } from '../../store'
import { toolTitle } from '../../tool-title'
import { currentLanguage } from '../../strings/t'
import { durationLabel } from '../../format'
import { STEPS_TOOL_NAME, type StepsArgs, type ToolArgs } from '../../chat-thread'
import { toolGlyph } from '../../glyphs'
import { ZoomableImage } from './ZoomableImage'
import { ImageChip } from './ImageChip'
import { placingChips } from '../../../../shared/image-chips'
import { t } from '../../strings/t'
import { StatusGlyph } from '../StatusGlyph'
import { LinkedText } from '../TaskLinks'
import { ToolSteps } from './ToolSteps'
import { ToolDetail } from './ToolDetail'
import { MarkdownTextPart } from './markdown'
import { CopyPiece } from './CopyPiece'

export function AssistantTextPart({ text }: TextMessagePartProps): React.JSX.Element {
  const { query } = useAui().part
  if (query?.type !== 'index') throw new Error('Assistant text part requires an index query')
  const index = query.index
  const hasLaterText = useAuiState(
    (state) =>
      state.message.content.findLastIndex((part) => part.type === 'text' && part.text !== '') >
      index
  )
  if (!hasLaterText) return <MarkdownTextPart />
  return (
    <div className="group/piece relative">
      <MarkdownTextPart />
      <CopyPiece text={text} />
    </div>
  )
}

export function TextPart({ text }: TextMessagePartProps): React.JSX.Element {
  return <p className="leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
}

// The operator's text: each chip in it opens the image it names.
export function UserTextPart({ text }: TextMessagePartProps): React.JSX.Element {
  const content = useAuiState((state) => state.message.content)
  const images = content.flatMap((part) => (part.type === 'image' ? [part.image] : []))
  const nodes: React.ReactNode[] = []
  let at = 0
  for (const { start, end, number } of placingChips(text, images.length)) {
    nodes.push(
      <LinkedText key={`text-${at}`} text={text.slice(at, start)} />,
      <ImageChip key={start} number={number} src={images[number - 1]} />
    )
    at = end
  }
  nodes.push(<LinkedText key={`text-${at}`} text={text.slice(at)} />)
  return <p className="leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{nodes}</p>
}

export function ReasoningPart({
  text
}: Pick<ReasoningMessagePartProps, 'text'>): React.JSX.Element {
  return (
    <Disclosure label={t('chat.thinking')}>
      <p className="mt-1.5 border-l border-line-strong pl-2.5 text-xs whitespace-pre-wrap text-muted">
        {text}
      </p>
    </Disclosure>
  )
}

export function ImagePart({ image }: ImageMessagePartProps): React.JSX.Element {
  return <ZoomableImage src={image} className="max-h-80 max-w-full rounded-md border border-line" />
}

export function ThumbnailPart({ image }: Pick<ImageMessagePartProps, 'image'>): React.JSX.Element {
  return (
    <ZoomableImage
      src={image}
      className="max-h-[150px] max-w-[248px] rounded-md border border-line"
    />
  )
}

export function FilePart({ filename, mimeType }: FileMessagePartProps): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted">
      <FileText className="lucide size-3.5" />
      <span className="num">{filename ?? mimeType}</span>
    </span>
  )
}

function isToolArgs(value: unknown): value is ToolArgs {
  return typeof value === 'object' && value !== null && 'title' in value && 'status' in value
}

export function ToolPart({
  toolName,
  args,
  result
}: ToolCallMessagePartProps): React.JSX.Element | null {
  const details: unknown = args
  if (toolName === STEPS_TOOL_NAME) return <ToolSteps {...(details as StepsArgs)} />
  if (!isToolArgs(details)) return null
  return <ToolRow details={details} result={result} />
}

export function ToolRow({
  details,
  result
}: {
  details: ToolArgs
  result?: unknown
}): React.JSX.Element {
  const names = useMoly(
    useShallow((store) =>
      Object.fromEntries(
        (store.state?.sessions ?? []).map((session) => [
          session.id,
          [session.name, store.state?.tasks.find((task) => task.id === session.taskId)?.title]
            .filter(Boolean)
            .join(' · ')
        ])
      )
    )
  )
  const title = toolTitle(
    { ...details, status: details.status === 'interrupted' ? 'completed' : details.status, result },
    {
      sessions: Object.entries(names).map(([id, name]) => ({ id, name, taskId: '' })),
      tasks: [],
      language: currentLanguage()
    }
  )
  const seconds =
    (details.durationMs ??
      Date.parse(details.completedAt ?? '') - Date.parse(details.startedAt ?? '')) / 1000
  const duration = Number.isFinite(seconds) ? durationLabel(Math.max(0, seconds)) : ''
  const mcp = /^(?:mcp__|mcp\.)/.test(title.rawName)
  return (
    <Disclosure
      buttonClassName="flex min-w-0 w-full items-center gap-2 text-left"
      label={
        <span title={title.rawName} className="flex min-w-0 flex-1 items-center gap-2">
          {details.status === 'completed' ? (
            <Check className="lucide size-3.5 shrink-0" />
          ) : (
            <StatusGlyph state={toolGlyph(details.status)} />
          )}
          <span className="min-w-0 truncate">
            <b className="font-medium text-fg-2">{title.lead}</b>
            {title.detail && (
              <span>
                {title.separator}
                {title.detail}
              </span>
            )}
            {title.commands && (
              <span className="block truncate text-muted">
                {t('chat.toolCommands', { commands: title.commands })}
              </span>
            )}
            {(title.failureReason || details.status === 'interrupted') && (
              <span> · {title.failureReason ?? t('chat.toolInterrupted')}</span>
            )}
            {!mcp &&
              details.status !== 'interrupted' &&
              !title.failureReason &&
              typeof result === 'string' && <span className="ml-2">{result.split('\n')[0]}</span>}
          </span>
          <span className="num ml-auto shrink-0">
            {[details.count ? `×${details.count}` : '', duration].filter(Boolean).join(' · ')}
          </span>
        </span>
      }
    >
      <ToolDetail details={details} rawName={title.rawName} result={result} names={names} />
    </Disclosure>
  )
}
