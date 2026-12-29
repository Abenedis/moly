import type { ToolCallContent } from '@agentclientprotocol/sdk'
import type { HiggsfieldMedia } from '../../shared/higgsfield'
import { imageItem, mcpItems, textItem } from '../../shared/mcp-content'
import {
  MAX_IMAGE_BYTES,
  base64Bytes,
  messageImagesFit,
  toDataUrl
} from '../../shared/prompt-images'
import { PROMPT_IMAGE_TYPES, type PromptImage } from '../../shared/types'
import { plural, t } from './strings/t'

interface ToolResult {
  text: string
  images: string[]
}

type FoundImage = NonNullable<ReturnType<typeof imageItem>>

// A tool that returns its MCP result as text.
function jsonItems(text: string): unknown[] | null {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const items = mcpItems(parsed)
  return items?.some(imageItem) ? items : null
}

function showable(image: FoundImage): image is PromptImage {
  return (
    PROMPT_IMAGE_TYPES.some((type) => type === image.mimeType) &&
    base64Bytes(image.data) <= MAX_IMAGE_BYTES
  )
}

export function toolResult(
  content: ToolCallContent[],
  output: string | undefined,
  media: HiggsfieldMedia[] | undefined
): ToolResult {
  const texts: string[] = []
  const found: FoundImage[] = []
  const take = (text: string): void => {
    const items = jsonItems(text)
    if (!items) {
      texts.push(text)
      return
    }
    for (const item of items) {
      const image = imageItem(item)
      if (image) found.push(image)
      else texts.push(textItem(item))
    }
  }
  for (const entry of content) {
    if (entry.type === 'content') {
      const image = imageItem(entry.content)
      if (image) found.push(image)
      else take(entry.content.type === 'text' ? entry.content.text : '')
    } else if (entry.type === 'diff') {
      texts.push(entry.path)
    }
  }
  if (output) take(output)
  // A generated result shows from its own file, so the copy sent to the agent is not repeated.
  if (media?.length) return { text: texts.filter(Boolean).join('\n'), images: [] }
  const candidates = found.filter(showable)
  const shown = candidates.slice(
    0,
    messageImagesFit(candidates.map((i) => base64Bytes(i.data))).fit
  )
  const hidden = found.length - shown.length
  if (hidden > 0) texts.push(t('chat.imagesHidden', { count: hidden }))
  else if (shown.length > 0 && !texts.some(Boolean)) {
    texts.push(plural('images.count', shown.length))
  }
  return { text: texts.filter(Boolean).join('\n'), images: shown.map(toDataUrl) }
}
