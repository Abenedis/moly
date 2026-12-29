import type { ToolCallContent } from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'
import { toolResult } from '../../src/renderer/src/tool-result'

const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }

const text = (value: string): ToolCallContent => ({
  type: 'content',
  content: { type: 'text', text: value }
})

it('parses JSON with leading whitespace and extracts its image', () => {
  const output = `\n  ${JSON.stringify({
    content: [{ type: 'text', text: 'caption' }, image]
  })}`
  const result = toolResult([], output, undefined)
  expect(result.images).toEqual([`data:${image.mimeType};base64,${image.data}`])
  expect(result.text).toBe('caption')
})

it('keeps plain text unchanged', () => {
  expect(toolResult([text('plain text')], undefined, undefined)).toEqual({
    text: 'plain text',
    images: []
  })
  expect(toolResult([], '  plain text\n', undefined)).toEqual({
    text: '  plain text\n',
    images: []
  })
})

it('does not crash on invalid JSON', () => {
  for (const output of ['{not json', '[broken', '  { "content": [ }']) {
    expect(() => toolResult([], output, undefined)).not.toThrow()
    expect(toolResult([], output, undefined)).toEqual({ text: output, images: [] })
  }
})
