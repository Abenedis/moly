import { tEnglish } from '../../renderer/src/strings/english'
import type { Platform } from '../../shared/platform'
import { folderMatches } from './folder-rules'
import { envValue, inSession, type GuardEnv, type Refusal } from './guard-env'

export interface GhCall {
  command: string
  subcommand: string
  requestPath: string
  showToken: boolean
  graphqlQueries: string[]
  opaqueBody: boolean
}

const LONG_VALUE_FLAGS = new Set([
  '--repo',
  '--hostname',
  '--method',
  '--field',
  '--raw-field',
  '--header',
  '--input',
  '--jq',
  '--template',
  '--cache',
  '--preview'
])

const SHORT_VALUE_FLAGS = new Set(['R', 'X', 'F', 'f', 'H', 'q', 't', 'p'])

const STORED_LOGIN_COMMANDS = new Set([
  'token',
  'switch',
  'login',
  'logout',
  'refresh',
  'setup-git'
])

function recordField(call: GhCall, field: string, typed: boolean): void {
  const eq = field.indexOf('=')
  if (eq === -1) return
  const key = field.slice(0, eq)
  const value = field.slice(eq + 1)
  if (key !== 'query') return
  if (typed && value.startsWith('@')) call.opaqueBody = true
  else call.graphqlQueries.push(value)
}

function stripLeadingEquals(value: string): string {
  return value.startsWith('=') ? value.slice(1) : value
}

// "Not set yet" is the empty string, so an empty argument leaves the slot open for the next one.
export function parseGh(args: readonly string[]): GhCall {
  const call: GhCall = {
    command: '',
    subcommand: '',
    requestPath: '',
    showToken: false,
    graphqlQueries: [],
    opaqueBody: false
  }
  let skip = false
  let pendingField: 'raw' | 'typed' | null = null
  let positional = false
  for (const arg of args) {
    // Seen before the skipping below, which reads -t as --template's value flag.
    if (arg === '-t' || arg === '--show-token' || arg.startsWith('--show-token='))
      call.showToken = true
    if (pendingField) {
      recordField(call, arg, pendingField === 'typed')
      pendingField = null
      continue
    }
    if (skip) {
      skip = false
      continue
    }
    if (!positional) {
      if (arg === '--') {
        positional = true
        continue
      }
      if (arg === '--input') {
        call.opaqueBody = true
        skip = true
        continue
      }
      if (arg.startsWith('--input=')) {
        call.opaqueBody = true
        continue
      }
      if (arg === '--raw-field') {
        pendingField = 'raw'
        continue
      }
      if (arg.startsWith('--raw-field=')) {
        recordField(call, arg.slice('--raw-field='.length), false)
        continue
      }
      if (arg === '--field') {
        pendingField = 'typed'
        continue
      }
      if (arg.startsWith('--field=')) {
        recordField(call, arg.slice('--field='.length), true)
        continue
      }
      if (LONG_VALUE_FLAGS.has(arg)) {
        skip = true
        continue
      }
      if (arg.startsWith('--')) continue
      if (arg.startsWith('-') && arg.length > 1) {
        for (let i = 1; i < arg.length; i++) {
          const flag = arg[i]
          if (!SHORT_VALUE_FLAGS.has(flag)) continue
          const rest = arg.slice(i + 1)
          if (flag === 'f' || flag === 'F') {
            const typed = flag === 'F'
            if (rest.length > 0) recordField(call, stripLeadingEquals(rest), typed)
            else pendingField = typed ? 'typed' : 'raw'
          } else if (rest.length === 0) {
            skip = true
          }
          break
        }
        continue
      }
    }
    if (call.command === '') call.command = arg
    else if ((call.command === 'pr' || call.command === 'auth') && call.subcommand === '')
      call.subcommand = arg
    else if (call.command === 'api' && call.requestPath === '') call.requestPath = arg
  }
  return call
}

// Spans path segments: repos/o/r/pulls/1/x/merge is a merge too.
const PULL_MERGE = /\/pulls\/[0-9].*\/merge$/s
const GRAPHQL_PULL_MERGE = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/
const GRAPHQL_BRANCH_MERGE = /\bmergeBranch\b/

// An encoded ? or # is part of the path, so only the raw ones end it.
function normalizeApiPath(raw: string): string {
  let path = raw.replace(/[?#].*$/s, '')
  for (let i = 0; i < 3; i++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      break
    }
    if (decoded === path) break
    path = decoded
  }
  return path.replace(/\/+/g, '/').replace(/\/+$/, '').toLowerCase()
}

function isGraphqlPath(path: string): boolean {
  return path === 'graphql' || path.endsWith('/graphql')
}

export function ghRefusal(call: GhCall, env: GuardEnv, platform: Platform): Refusal | null {
  const refused: Refusal = { code: 1, message: tEnglish('isolation.refused') }
  const session = inSession(env)
  if (session) {
    if (envValue(env, 'GH_TOKEN') === '') return refused
    if (!folderMatches('GH_CONFIG_DIR', env, platform)) return refused
    if (call.command === 'auth') {
      if (STORED_LOGIN_COMMANDS.has(call.subcommand)) return refused
      if (call.subcommand === 'status' && call.showToken) return refused
    }
  }
  const policy = envValue(env, 'MOLY_MERGE_POLICY') || 'pr'
  if (
    (policy === 'manual' || policy === 'pr') &&
    call.command === 'pr' &&
    call.subcommand === 'merge'
  )
    return { code: 1, message: tEnglish('mergeGuards.prMerge', { policy }) }
  if (call.command === 'api' && policy !== 'direct') {
    const path = normalizeApiPath(call.requestPath)
    const queries = isGraphqlPath(path) ? call.graphqlQueries : []
    const apiMerge: Refusal = { code: 1, message: tEnglish('mergeGuards.apiMerge', { policy }) }
    if (path.endsWith('/merges') || queries.some((query) => GRAPHQL_BRANCH_MERGE.test(query)))
      return apiMerge
    if (policy !== 'pr-auto') {
      if (PULL_MERGE.test(path) || queries.some((query) => GRAPHQL_PULL_MERGE.test(query)))
        return apiMerge
      if (isGraphqlPath(path) && call.opaqueBody)
        return { code: 1, message: tEnglish('mergeGuards.unseenQuery', { policy }) }
    }
  }
  return null
}
