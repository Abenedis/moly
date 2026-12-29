import { DROPPED_SETTINGS_KEYS } from '../own-set'
import { isRecord } from '../../../shared/record'
import { isSecretName } from './secret-name'
import { CONTINUATION, requote, splitShellWords, type ShellWord } from './shell-words'

export const MASK = '***'

// A quoted script such as `sh -c '…'` is masked as a command of its own, at most this many levels deep;
// a deeper one is hidden whole.
const NESTED_DEPTH = 3

const FLAG = /^--?[\w-]+$/
const SCRIPT_FLAG = /^-\w*c$/
const BEARER_WORD = /^bearer$/i
// A lowercase `bearer` followed by a short plain lowercase word is prose, not an auth scheme and its token.
const PROSE_WORD = /^[a-z]{1,11}$/
const NPM_AUTH = String.raw`:_(?:auth(?:token)?|password)`
const NPM_AUTH_KEY = new RegExp(`${NPM_AUTH}$`, 'i')
const NPM_AUTH_VALUE = new RegExp(String.raw`(${NPM_AUTH}=)[^\s"'\\]*`, 'gi')
// `-u` alone or closing a group of short flags, as in `curl -sSu user:password`.
const USER_FLAG = /^(?:-[A-Za-z]*u|--user)$/
const ATTACHED_USER = /^(?:-u|--user=)[^:]*:/
const ASSIGNMENT = /^([\w.:/-]+)=/
const HEADER_START = String.raw`^(?:[\w.-]+=)?([\w-]+):`
const HEADER = new RegExp(String.raw`${HEADER_START}[ \t]*(?=\S)`)
const BARE_HEADER = new RegExp(`${HEADER_START}$`)
// A quoted key, or a bare one after `{` or `,` for a body whose quotes the shell has removed.
const JSON_KEY =
  /(?:(\\?)"((?:[^"\\\s]|\\+u[0-9a-fA-F]{4}){1,128})\1"|([{,]\s*)([^\s"'\\:,{}[\]]{1,128}))\s*:\s*/g
const JSON_UNICODE_ESCAPE = /\\+u([0-9a-fA-F]{4})/g
const PERCENT_ESCAPE = /%([0-9a-fA-F]{2})/g
const NAME_SEGMENT = /[./:]/
const CONTINUATIONS = new RegExp(CONTINUATION, 'g')
const JSON_STRING = /"(?:\\[\s\S]|[^"\\])*"/y
const ESCAPED_JSON_STRING = /\\"(?:\\\\(?:\\\\|\\"|[^"\\])|[^"\\])*\\"/y
const JSON_BRACKET = /[{[]/
const NEXT_BARE_KEY = /,\s*[^\s"'\\:,{}[\]]{1,128}\s*:/y
const JSON_SCALAR = new RegExp(
  `${ESCAPED_JSON_STRING.source}|${JSON_STRING.source}|[^"\\\\{}[\\],\\s]+`,
  'y'
)
// The password of `user:password@`, or the whole userinfo when it has no colon (`https://token@host`).
const URL_USERINFO = /\b([a-z][\w+.-]{0,31}:\/\/)([^/?#@:\s"'<>]*:)?[^/?#\s"'<>]*@/gi
const QUERY_OR_FRAGMENT = /[?#][^?#\s"'<>]*/g
const BEARER = /\b(bearer)([ \t]+)([^\s"';&|]+)/gi
const TOKEN_SHAPE =
  /\b(?:(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-|lin_(?:api|oauth)_|xai-)[\w-]{6,}|npm_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}\b)/g
const DOTTED_RUN = /[\w-]+(?:\.[\w-]+)*/g
const JWT_START = /\beyJ/

// `fold` joins a word into the `***` shown for the word before it.
type WordMask = { kind: 'keep' | 'hide' | 'fold' } | { kind: 'text'; text: string }

// What the previous word says about this one: it is a secret, a secret unless it is prose (after a
// lowercase `bearer`), a `user:password` pair, a script, or the rest of the command is a header value.
type Expected = 'secret' | 'bearer' | 'user' | 'script' | 'rest' | null

const KEEP: WordMask = { kind: 'keep' }
const HIDE: WordMask = { kind: 'hide' }
const FOLD: WordMask = { kind: 'fold' }

export function maskCommand(command: string): string {
  return maskScript(command, 0)
}

export function maskCommandLine(words: string[]): string {
  let open: JsonScan | null = null
  return maskWords(
    words.map((text) => ({ text })),
    0
  )
    .flatMap(({ word, mask }) => {
      const hidden = open !== null
      open = open ? scanJson(word.text, open) : openJson(word.text)
      return shown(hidden ? HIDE : mask, word.text, (text) => text) ?? []
    })
    .join(' ')
}

export function maskUrl(url: string): string {
  return maskQueries(
    url.replace(URL_USERINFO, (_, scheme: string, user = '') => `${scheme}${user}${MASK}@`)
  )
}

function maskScript(command: string, depth: number): string {
  let output = ''
  let gap = ''
  let segment: { text: string; gap: string; shell: ShellWord }[] = []
  const flush = (): void => {
    for (const { word, mask } of maskWords(segment, depth)) {
      const raw = word.shell.raw
      const kept = mask.kind === 'keep' && hidesWhenSplit(raw, depth) ? HIDE : mask
      const text = shown(kept, raw, (masked) => requote(masked, word.shell.quote))
      if (text !== null) output += word.gap + text
    }
    segment = []
  }
  for (const token of splitShellWords(command)) {
    if (token.kind === 'space') gap += token.raw
    else if (token.kind === 'word') {
      segment.push({ text: token.text, gap, shell: token })
      gap = ''
    } else {
      flush()
      output += gap + token.raw
      gap = ''
    }
  }
  flush()
  return output + gap
}

// The shell joins a word across backslash-newline while the preview shows its halves on separate lines,
// so a word that hides something read either way is hidden.
function hidesWhenSplit(raw: string, depth: number): boolean {
  const split = raw.replace(CONTINUATIONS, ' ')
  return split !== raw && maskScript(split, depth) !== split
}

/** The text shown for a masked word, or null when it folds into the `***` before it. */
function shown(mask: WordMask, kept: string, write: (masked: string) => string): string | null {
  if (mask.kind === 'fold') return null
  if (mask.kind === 'hide') return MASK
  return mask.kind === 'text' ? write(mask.text) : kept
}

function maskWords<Word extends { text: string }>(
  words: readonly Word[],
  depth: number
): { word: Word; mask: WordMask }[] {
  let expected: Expected = null
  let previous: WordMask = KEEP
  return words.map((word) => {
    const mask = nextMask(word.text, expected, previous, depth)
    previous = mask
    if (expected !== 'rest') expected = expectedAfter(word.text)
    return { word, mask }
  })
}

type JsonScan = { nesting: number; inString: boolean }

// What is still open after `text`, or null once the value is closed. A shell word is complete as parsed;
// a body split across argv entries hides every entry up to the one that closes it, or to the end of the argv.
function scanJson(text: string, from: JsonScan = { nesting: 0, inString: false }): JsonScan | null {
  let { nesting, inString } = from
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (char === '\\') index++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{' || char === '[') nesting++
    else if ((char === '}' || char === ']') && nesting > 0) nesting--
  }
  return nesting > 0 || inString ? { nesting, inString } : null
}

function openJson(text: string): JsonScan | null {
  const start = text.search(JSON_BRACKET)
  return start === -1 ? null : scanJson(text.slice(start))
}

function nextMask(text: string, expected: Expected, previous: WordMask, depth: number): WordMask {
  if (expected === 'rest') return previous === HIDE || previous === FOLD ? FOLD : HIDE
  if (expected === 'secret' || (expected === 'bearer' && !PROSE_WORD.test(text))) return HIDE
  if (expected === 'user') return changed(text, maskUser(text))
  return maskWord(text, depth, expected === 'script')
}

function expectedAfter(text: string): Expected {
  if (BEARER_WORD.test(text)) return PROSE_WORD.test(text) ? 'bearer' : 'secret'
  if (FLAG.test(text) && isSecretName(text)) return 'secret'
  if (NPM_AUTH_KEY.test(text)) return 'secret'
  if (USER_FLAG.test(text)) return 'user'
  if (SCRIPT_FLAG.test(text)) return 'script'
  const header = BARE_HEADER.exec(text)
  return header?.[1] && isSecretName(header[1]) ? 'rest' : null
}

// A word with spaces after `-c` is a script. Anywhere else a secret assignment or header at its start
// owns the whole word, spaces included; otherwise the spaces read as a nested command (`ssh host '…'`).
function maskWord(text: string, depth: number, afterScriptFlag: boolean): WordMask {
  const spaced = /\s/.test(text) && !/^\s*[[{]/.test(text)
  if (spaced && depth >= NESTED_DEPTH) return HIDE
  if (spaced && afterScriptFlag) return changed(text, maskScript(text, depth + 1))
  const whole = maskWhole(text)
  if (whole !== null) return changed(text, whole)
  return changed(text, spaced ? maskScript(text, depth + 1) : maskText(text))
}

function maskWhole(text: string): string | null {
  const assignment = ASSIGNMENT.exec(text)
  if (assignment?.[1] && isSecretKey(assignment[1])) return `${assignment[0]}${MASK}`
  const header = HEADER.exec(text)
  if (header?.[1] && isSecretName(header[1])) return `${header[0]}${MASK}`
  const user = ATTACHED_USER.exec(text)
  return user ? `${user[0]}${MASK}` : null
}

// Only the last segment of a dotted or path-like assignment or query key says what it holds:
// `//host/:_auth` does, `credential.helper` does not.
function isSecretKey(name: string): boolean {
  return isSecretName(name.split(NAME_SEGMENT).at(-1) ?? name)
}

function changed(text: string, masked: string): WordMask {
  return masked === text ? KEEP : { kind: 'text', text: masked }
}

function maskUser(text: string): string {
  const colon = text.indexOf(':')
  return colon === -1 ? text : `${text.slice(0, colon + 1)}${MASK}`
}

function maskText(text: string): string {
  return maskJwts(
    maskUrl(maskJson(text))
      .replace(BEARER, maskBearer)
      .replace(NPM_AUTH_VALUE, `$1${MASK}`)
      .replace(TOKEN_SHAPE, MASK)
  )
}

function maskBearer(match: string, scheme: string, gap: string, value: string): string {
  return PROSE_WORD.test(scheme) && PROSE_WORD.test(value) ? match : `${scheme}${gap}${MASK}`
}

// A JWT is a part starting `eyJ` and the two dot-separated parts after it. Each dotted run is split once,
// which keeps the scan linear where one regex would rescan the run from every `eyJ`.
function maskJwts(text: string): string {
  return text.replace(DOTTED_RUN, (run) => {
    const parts = run.split('.')
    const kept: string[] = []
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index] ?? ''
      const start = index + 2 < parts.length ? part.search(JWT_START) : -1
      kept.push(start === -1 ? part : `${part.slice(0, start)}${MASK}`)
      if (start !== -1) index += 2
    }
    return kept.join('.')
  })
}

function maskJson(text: string): string {
  const bracketed = JSON_BRACKET.test(text)
  let output = ''
  let last = 0
  for (const match of text.matchAll(JSON_KEY)) {
    const bare = match[4]
    const name = bare ?? decodeHex(match[2] ?? '', JSON_UNICODE_ESCAPE)
    if (match.index < last || (bare !== undefined && !bracketed) || !isSecretName(name)) continue
    const escape = match[1] ?? ''
    const start = match.index + match[0].length
    const end =
      bare === undefined ? jsonValueEnd(text, start, escape !== '') : bareValueEnd(text, start)
    if (end === start) continue
    output += `${text.slice(last, start)}${bare === undefined ? `${escape}"${MASK}${escape}"` : MASK}`
    last = end
  }
  return output + text.slice(last)
}

// With the quotes gone a value can hold commas, so it runs to the next `,key:` or the bracket closing
// the body, and to the end of the text when neither comes.
function bareValueEnd(text: string, start: number): number {
  let depth = 0
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      if (depth-- === 0) return index
    } else if (char === ',' && depth === 0 && stickyEnd(NEXT_BARE_KEY, text, index) !== null)
      return index
  }
  return text.length
}

// An unterminated string runs to the end of the text, so the value stays hidden.
function jsonValueEnd(text: string, start: number, escaped: boolean): number {
  const first = text[start]
  if (first === '{' || first === '[') return containerEnd(text, start, escaped)
  const end = stickyEnd(JSON_SCALAR, text, start)
  if (end !== null) return end
  return /^\\?"/.test(text.slice(start, start + 2)) ? text.length : start
}

// Strings are skipped whole so a bracket inside one does not close the container; an unterminated
// string or container runs to the end of the text, so the value stays hidden.
function containerEnd(text: string, start: number, escaped: boolean): number {
  const string = escaped ? ESCAPED_JSON_STRING : JSON_STRING
  const quote = escaped ? '\\"' : '"'
  let depth = 0
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (text.startsWith(quote, index)) {
      const end = stickyEnd(string, text, index)
      if (end === null) return text.length
      index = end - 1
    } else if (char === '{' || char === '[') depth++
    else if ((char === '}' || char === ']') && --depth === 0) return index + 1
  }
  return text.length
}

function stickyEnd(pattern: RegExp, text: string, index: number): number | null {
  pattern.lastIndex = index
  return pattern.test(text) ? pattern.lastIndex : null
}

// Query strings and fragments are masked wherever they appear, with or without `scheme://`; a form body
// of `&`-joined pairs with neither is masked the same way.
function maskQueries(text: string): string {
  if (!/[?#]/.test(text)) return maskPairs(text)
  return text.replace(QUERY_OR_FRAGMENT, (part) => `${part.slice(0, 1)}${maskPairs(part.slice(1))}`)
}

function maskPairs(pairs: string): string {
  return pairs
    .split('&')
    .map((pair) => {
      const equals = pair.indexOf('=')
      const key = pair.slice(0, equals)
      return equals > 0 && isSecretKey(decodeHex(key, PERCENT_ESCAPE)) ? `${key}=${MASK}` : pair
    })
    .join('&')
}

function decodeHex(text: string, escape: RegExp): string {
  return text.replace(escape, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
}

export function maskRecord(obj: Record<string, unknown>): Record<string, typeof MASK> {
  return Object.fromEntries(Object.keys(obj).map((key) => [key, MASK]))
}

export function maskSettingsValue(key: string, value: unknown): unknown {
  if (key === 'env' && isRecord(value)) return maskRecord(value)
  if ((DROPPED_SETTINGS_KEYS as readonly string[]).includes(key) || isSecretName(key)) {
    return MASK
  }
  if (typeof value === 'string') return maskCommand(value)
  if (Array.isArray(value)) return value.map((entry) => maskSettingsValue('', entry))
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSettingsValue(k, v)]))
  }
  return value
}
