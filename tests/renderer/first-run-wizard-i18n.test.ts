import { describe, expect, it } from 'vitest'
import { tIn } from '../../src/renderer/src/strings/t'

const LANGS = ['en', 'uk', 'ru', 'fr', 'es'] as const

const KEYS = [
  'board.firstRunTitle',
  'board.firstRunBody',
  'board.addProjectFolder',
  'board.firstRunWizard.stepsLabel',
  'board.firstRunWizard.step.agents',
  'board.firstRunWizard.step.account',
  'board.firstRunWizard.step.project',
  'board.firstRunWizard.back',
  'board.firstRunWizard.next',
  'board.firstRunWizard.agents.title',
  'board.firstRunWizard.agents.lead',
  'board.firstRunWizard.agents.cliNote',
  'board.firstRunWizard.agents.hintNone',
  'board.firstRunWizard.agents.hintSome',
  'board.firstRunWizard.agents.hintAll',
  'board.firstRunWizard.account.title',
  'board.firstRunWizard.account.lead',
  'board.firstRunWizard.account.skip',
  'board.firstRunWizard.account.signIn',
  'board.firstRunWizard.account.provider.claude',
  'board.firstRunWizard.account.provider.codex',
  'board.firstRunWizard.account.provider.grok',
  'board.firstRunWizard.account.status.pickProvider',
  'board.firstRunWizard.account.status.pickSignIn',
  'board.firstRunWizard.account.status.signedIn',
  'board.firstRunWizard.account.status.skipped',
  'board.firstRunWizard.project.title',
  'board.firstRunWizard.project.lead',
  'board.firstRunWizard.project.orCreate'
] as const

const MUST_DIFFER_FROM_EN = [
  'board.firstRunWizard.agents.title',
  'board.firstRunWizard.agents.lead',
  'board.firstRunWizard.account.title',
  'board.firstRunWizard.account.lead',
  'board.firstRunWizard.project.title',
  'board.firstRunWizard.project.lead',
  'board.firstRunWizard.project.orCreate',
  'board.firstRunWizard.account.status.pickProvider'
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
