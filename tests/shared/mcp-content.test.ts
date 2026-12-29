import { expect, it } from 'vitest'
import { imageItem, mcpItems, textItem } from '../../src/shared/mcp-content'

it('mcpItems reads a plain array', () => {
  const items = [{ type: 'text', text: 'hello' }]
  expect(mcpItems(items)).toEqual(items)
})

it('mcpItems reads content from an object', () => {
  const items = [{ type: 'text', text: 'hello' }]
  expect(mcpItems({ content: items })).toEqual(items)
})

it('mcpItems reads content nested under result', () => {
  const items = [{ type: 'image', data: 'abc', mimeType: 'image/png' }]
  expect(mcpItems({ result: { content: items } })).toEqual(items)
})

it('mcpItems returns null for invalid and empty values', () => {
  expect(mcpItems(null)).toBeNull()
  expect(mcpItems(undefined)).toBeNull()
  expect(mcpItems('text')).toBeNull()
  expect(mcpItems(42)).toBeNull()
  expect(mcpItems({})).toBeNull()
  expect(mcpItems({ content: 'not an array' })).toBeNull()
  expect(mcpItems({ result: {} })).toBeNull()
  expect(mcpItems({ result: { content: null } })).toBeNull()
  expect(mcpItems([])).toEqual([])
})

it('imageItem returns the data and mime type of an image', () => {
  expect(imageItem({ type: 'image', data: 'abc', mimeType: 'image/png' })).toEqual({
    data: 'abc',
    mimeType: 'image/png'
  })
})

it('imageItem returns null when image fields are missing or of the wrong kind', () => {
  expect(imageItem(null)).toBeNull()
  expect(imageItem({ type: 'text', text: 'hello' })).toBeNull()
  expect(imageItem({ type: 'image', mimeType: 'image/png' })).toBeNull()
  expect(imageItem({ type: 'image', data: 'abc' })).toBeNull()
  expect(imageItem({ type: 'image', data: 1, mimeType: 'image/png' })).toBeNull()
  expect(imageItem({ type: 'image', data: 'abc', mimeType: 1 })).toBeNull()
})

it('textItem returns the text of a text item', () => {
  expect(textItem({ type: 'text', text: 'hello' })).toBe('hello')
})

it('textItem returns an empty string for non-text items', () => {
  expect(textItem(null)).toBe('')
  expect(textItem({ type: 'image', data: 'abc', mimeType: 'image/png' })).toBe('')
  expect(textItem({ type: 'text', text: 1 })).toBe('')
  expect(textItem({ type: 'text' })).toBe('')
})
