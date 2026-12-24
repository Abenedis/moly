import { describe, expect, it } from 'vitest'
import { tIn } from '../../src/renderer/src/strings/t'

const LANGS = ['en', 'uk', 'ru', 'fr', 'es'] as const

const KEYS = [
  'board.firstRunWizard.agents.title',
  'board.firstRunWizard.account.title',
  'board.firstRunWizard.project.title',
  'board.firstRunWizard.next',
  'board.firstRunWizard.back',
  'board.firstRunWizard.account.skip',
  'board.firstRunWizard.step.agents',
  'board.firstRunWizard.step.account',
  'board.firstRunWizard.step.project'
] as const

const MUST_DIFFER_FROM_EN = [
  'board.firstRunWizard.agents.title',
  'board.firstRunWizard.account.title',
  'board.firstRunWizard.project.title',
  'board.firstRunWizard.agents.lead',
  'board.firstRunWizard.account.lead'
] as const

describe('first-run wizard copy', () => {
  for (const lang of LANGS) {
    it(`is translated for ${lang}`, () => {
      for (const key of KEYS) {
        expect(tIn(lang, key).length).toBeGreaterThan(0)
      }
      if (lang === 'en') return
      for (const key of MUST_DIFFER_FROM_EN) {
        expect(tIn(lang, key)).not.toBe(tIn('en', key))
      }
    })
  }
})
