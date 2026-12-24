import { describe, expect, it } from 'vitest'
import { conflictPrompt } from '../../../src/main/orchestrator/work/merge-prompt'

describe('conflictPrompt', () => {
  it('lists files and commits for the builder', () => {
    const prompt = conflictPrompt('main', {
      kind: 'conflict',
      files: ['package.json'],
      commits: ['abc1234 Fix deps']
    })
    expect(prompt).toContain('package.json')
    expect(prompt).toContain('abc1234 Fix deps')
    expect(prompt).toContain('main')
  })

  it('uses the unlisted placeholder when nothing is named', () => {
    const prompt = conflictPrompt('ready-to-send', { kind: 'conflict', files: [], commits: [] })
    expect(prompt).toContain('ready-to-send')
  })
})