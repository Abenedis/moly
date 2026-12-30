// A scripted ACP agent speaking raw newline-delimited JSON-RPC over stdio.
// The first word of a prompt picks the script; anything else is echoed back. A prompt with a goal
// or changes between tags is planned instead, and one that leads with a ticket to read is taken as
// the ticket's title.
// While the file named by FAKE_AGENT_HOLD_INIT exists, initialize is not answered; while the file
// named by FAKE_AGENT_HOLD_LOAD exists, session/load neither replays history nor answers.
import WebSocket from 'ws'
import { exec, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { parse as parseToml } from 'smol-toml'

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

// A valid PNG whose base64 is far over the tool output limit, so a screenshot cannot travel as text.
function largePng() {
  const png = Buffer.from(PNG_1X1, 'base64')
  const body = Buffer.concat([Buffer.from('tEXt'), Buffer.from(`k\0${'x'.repeat(100_000)}`)])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length - 4)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  const ihdrEnd = 33
  return Buffer.concat([
    png.subarray(0, ihdrEnd),
    length,
    body,
    crc,
    png.subarray(ihdrEnd)
  ]).toString('base64')
}
const MODES = {
  availableModes: [
    { id: 'bypassPermissions', name: 'Bypass permissions' },
    { id: 'default', name: 'Default' }
  ],
  currentModeId: 'default'
}
const GROK = Boolean(process.env.GROK_HOME)
// Fast mode is Claude's; a Codex session started without an account's home passes for Claude here.
const CLAUDE = !GROK && !process.env.CODEX_HOME
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || process.env.CODEX_HOME || process.env.GROK_HOME
const DEFAULT_OPTIONS = GROK
  ? { model: 'big', reasoning_effort: 'low' }
  : { model: 'big', effort: 'low', mode: 'auto', ...(CLAUDE ? { fast: 'off' } : {}) }
const HOLD_INIT = process.env.FAKE_AGENT_HOLD_INIT
const HOLD_LOAD = process.env.FAKE_AGENT_HOLD_LOAD
// Stays in the agent's group; its two children leave it.
const HELPER_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helper-server.mjs')

const sessions = new Map()
const pendingRequests = new Map()
let nextRequestId = 0
let lastMeta = null
let lastMcpServers = []
let lastSystemPrompt = null
let clientCapabilities = null

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function requestClient(method, params) {
  const id = `agent-${nextRequestId++}`
  send({ id, method, params })
  return new Promise((resolve) => pendingRequests.set(id, { sessionId: params.sessionId, resolve }))
}

function configOptions(values) {
  const effortId = GROK ? 'reasoning_effort' : 'effort'
  return [
    ...(GROK
      ? []
      : [
          {
            type: 'select',
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            currentValue: values.mode,
            options: [
              'default',
              'acceptEdits',
              'auto',
              'bypassPermissions',
              'plan',
              'read-only',
              'workspace-write',
              'agent',
              'agent-full-access',
              'permission-profile:moly-full-access'
            ].map((value) => ({ value, name: value }))
          }
        ]),
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: values.model,
      options: [
        { value: 'big', name: 'Big' },
        { value: 'small', name: 'Small' }
      ]
    },
    {
      type: 'select',
      id: effortId,
      name: 'Effort',
      category: 'thought_level',
      currentValue: values[effortId],
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Xhigh' },
        { value: 'max', name: 'Max' },
        { value: 'ultra', name: 'Ultra' }
      ]
    },
    ...(CLAUDE
      ? [
          {
            type: 'select',
            id: 'fast',
            name: 'Fast mode',
            currentValue: values.fast,
            options: [
              { value: 'off', name: 'Off' },
              { value: 'on', name: 'On' }
            ]
          }
        ]
      : [])
  ]
}

function logFile(sessionId) {
  return CONFIG_DIR
    ? join(CONFIG_DIR, 'projects', 'fake', `${sessionId}.json`)
    : join(tmpdir(), 'moly-fake-agent', `${sessionId}.json`)
}

function readLog(sessionId) {
  const file = logFile(sessionId)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
}

function record(sessionId, update) {
  const file = logFile(sessionId)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify([...readLog(sessionId), update]))
}

function update(sessionId, sessionUpdate) {
  record(sessionId, sessionUpdate)
  send({ method: 'session/update', params: { sessionId, update: sessionUpdate } })
}

// A reply's chunks share one message id, as the adapters send them, so a fork can name it.
function say(sessionId, text) {
  update(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    messageId: sessions.get(sessionId)?.replyId,
    content: { type: 'text', text }
  })
}

function openSession(sessionId, params) {
  lastMeta = params._meta ?? null
  lastMcpServers = params.mcpServers ?? []
  lastSystemPrompt = params.systemPrompt ?? null
  sessions.set(sessionId, {
    mcpServers: params.mcpServers ?? [],
    cwd: params.cwd,
    rawLimitEvents: Boolean(params._meta?.claudeCode?.emitRawSDKMessages?.length),
    prompts: 0,
    options: { ...DEFAULT_OPTIONS }
  })
}

// Calls a molylab tool the way an agent's MCP client would, over the session's HTTP server entry.
async function molylabTool(session, name, args) {
  const server = session.mcpServers.find((entry) => entry.name === 'molylab')
  if (!server?.url) return 'no molylab server'
  const headers = Object.fromEntries(
    server.headers.map(({ name: header, value }) => {
      const placeholder = value.match(/^\$\{(\w+)\}$/)
      return [header, placeholder ? process.env[placeholder[1]] : value]
    })
  )
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  })
  const body = await response.json()
  return body.error ? `error: ${body.error.message}` : body.result.content[0].text
}

// The title of the ticket a goal leads with: its key, its title, then its link on the next line.
const ticketTitle = (text) => text.match(/^\S+: (.+)\nhttps?:\/\//)?.[1]

// submit_plan refuses a longer title.
const MAX_TITLE_CHARS = 120

// One task per line, each after the one before unless the line starts with "& ", titled by the line
// cut to the longest title; a line with [N] has complexity N, and what follows [N] is its approach.
// A ticket to read is one task titled by the ticket.
function fakePlan(goal) {
  const tasks = (ticketTitle(goal) ?? goal)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((written, index) => {
      const parallel = written.startsWith('& ')
      const line = parallel ? written.slice(2) : written
      const sized = line.match(/^(.*?)\s*\[(\d+)\](?:\s+(.+))?$/)
      const title = (sized ? sized[1] : line).slice(0, MAX_TITLE_CHARS)
      return {
        id: `t${index + 1}`,
        title,
        outcome: `You see ${title}`,
        approach: sized?.[3] ?? 'Plainly',
        risks: [],
        complexity: sized ? Number(sized[2]) : 3,
        after: index === 0 || parallel ? [] : [`t${index}`]
      }
    })
  return {
    tasks,
    summary: { line: goal.split('\n')[0], details: 'Complete the planned tasks in order.' }
  }
}

// fake-replies.json in the working folder: [{ when, text }]. The first prompt containing when is
// answered as if it were text; each reply is used once.
function scriptedReply(session, text) {
  const file = join(session.cwd, 'fake-replies.json')
  if (!existsSync(file)) return null
  const replies = JSON.parse(readFileSync(file, 'utf8'))
  const index = replies.findIndex(({ when }) => text.includes(when))
  if (index === -1) return null
  const [reply] = replies.splice(index, 1)
  writeFileSync(file, JSON.stringify(replies))
  return reply.text
}

function previewEnv(session) {
  const entry = session.mcpServers.find(({ name }) => name === 'preview')
  if (!entry || !('env' in entry)) throw new Error('Preview MCP missing')
  return Object.fromEntries(
    entry.env.map(({ name, value }) => {
      const placeholder = value.match(/^\$\{(\w+)\}$/)
      return [name, placeholder ? process.env[placeholder[1]] : value]
    })
  )
}

async function previewSocket(session) {
  if (session.cdp?.socket.readyState === WebSocket.OPEN) return session.cdp
  const env = previewEnv(session)
  const socket = new WebSocket(env.MOLY_PREVIEW_WS, {
    headers: { Authorization: `Bearer ${env.MOLY_PREVIEW_TOKEN}` }
  })
  const cdp = { socket, pending: new Map(), nextId: 0, page: null }
  session.cdp = cdp
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'page')
      cdp.page = message.params.sessionId
    const pending = cdp.pending.get(message.id)
    if (!pending) return
    cdp.pending.delete(message.id)
    if (message.error) pending.reject(new Error(message.error.message))
    else pending.resolve(message.result)
  })
  socket.on('close', (code, reason) => {
    session.cdpClosed = `${code} ${reason}`
    for (const pending of cdp.pending.values()) pending.reject(new Error('Preview socket closed'))
    cdp.pending.clear()
  })
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', () => reject(new Error('Preview connection failed')))
  })
  return cdp
}

function cdpCommand(cdp, method, params, sessionId) {
  const id = ++cdp.nextId
  return new Promise((resolve, reject) => {
    cdp.pending.set(id, { resolve, reject })
    cdp.socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }))
  })
}

async function previewPrompt(session, word, args) {
  if (word === 'CDP_ROUTE') {
    const env = previewEnv(session)
    const endpoint = new URL(env.MOLY_PREVIEW_WS)
    endpoint.pathname = `/previews/${encodeURIComponent(args[0])}/cdp`
    return new Promise((resolve) => {
      const socket = new WebSocket(endpoint, {
        headers: { Authorization: `Bearer ${env.MOLY_PREVIEW_TOKEN}` }
      })
      socket.once('unexpected-response', (_req, response) => {
        response.resume()
        socket.terminate()
        resolve(`cdp-upgrade: ${response.statusCode}`)
      })
      socket.once('open', () => {
        socket.close()
        resolve('cdp-upgrade: 101')
      })
      socket.on('error', () => resolve('cdp-error: Preview connection failed'))
    })
  }
  const cdp = await previewSocket(session)
  // CDP_HOLD keeps the turn running on an open preview socket until the turn is released or the gateway closes it.
  if (word === 'CDP_HOLD') {
    await cdpCommand(cdp, 'Target.getTargets', {})
    await new Promise((resolve) => {
      session.turn.release = resolve
      cdp.socket.once('close', resolve)
    })
    return 'cdp-held'
  }
  if (word === 'CDP_PAGE' && !cdp.page) {
    await cdpCommand(cdp, 'Target.setAutoAttach', { autoAttach: true, flatten: true })
    if (!cdp.page) throw new Error('Preview page session missing')
  }
  const [method, ...params] = args
  const result = await cdpCommand(
    cdp,
    method,
    JSON.parse(params.join(' ') || '{}'),
    word === 'CDP_PAGE' ? cdp.page : undefined
  )
  return `cdp: ${JSON.stringify(result)}`
}

// A HOLD, a batch's too, also ends when the file fake-release appears in the working folder, so
// its turn ends as a finished one rather than a cancelled one. The file is polled: a folder watch
// can start after the file was written and then never fires.
function releasableHold(session, turn) {
  const release = join(session.cwd, 'fake-release')
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (existsSync(release)) turn.release()
    }, 20)
    turn.release = () => {
      clearInterval(poll)
      resolve()
    }
  })
}

async function prompt({ sessionId, prompt: blocks }) {
  const session = sessions.get(sessionId)
  let text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  const messageId = randomUUID()
  session.replyId = randomUUID()
  for (const block of blocks)
    record(sessionId, {
      sessionUpdate: 'user_message_chunk',
      messageId,
      content:
        block.type === 'image' && process.env.CODEX_HOME
          ? { type: 'text', text: `[@image](data:${block.mimeType};base64,${block.data})` }
          : block
    })
  const rules = text.match(/^<moly-task-rules>[\s\S]*?<\/moly-task-rules>(\n\n)?/)
  if (rules) {
    session.rules = rules[0].trimEnd()
    text = text.slice(rules[0].length)
  }
  // Notices the app puts ahead of a frontend batch, such as a revert, come back in its reply.
  const batchStart = text.indexOf('\n\n<frontend-batch>')
  const notices = batchStart === -1 ? '' : text.slice(0, batchStart).replaceAll('\n\n', ' ')
  if (batchStart !== -1) text = text.slice(batchStart + 2)
  const turn = { cancelled: false, release: () => {} }
  session.turn = turn
  session.prompts += 1
  if (GROK)
    send({
      method: '_x.ai/session_notification',
      params: { sessionId, pending_interaction: false }
    })
  const usage = CONFIG_DIR && join(CONFIG_DIR, 'fake-usage')
  if (usage && existsSync(usage)) {
    const [utilization, resetsAt] = readFileSync(usage, 'utf8').trim().split(/\s+/).map(Number)
    update(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1,
      size: 100,
      _meta: {
        '_claude/rateLimit': {
          status: 'allowed_warning',
          rateLimitType: 'five_hour',
          resetsAt,
          unifiedWindows: { five_hour: { utilization, resetsAt, status: 'allowed_warning' } }
        }
      }
    })
  }
  const limit = CONFIG_DIR && join(CONFIG_DIR, 'fake-limit')
  if (limit && existsSync(limit)) {
    if (GROK) {
      session.turn = null
      throw Object.assign(new Error('Rate limit exceeded'), { code: -32603 })
    }
    const resetsAt = Number(readFileSync(limit, 'utf8'))
    say(sessionId, 'working…')
    update(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1,
      size: 100,
      _meta: {
        '_claude/rateLimit': {
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt,
          unifiedWindows: {
            five_hour: { utilization: 1, resetsAt, status: 'rejected' },
            seven_day: { utilization: 0.63, resetsAt: resetsAt + 604800, status: 'allowed' }
          }
        }
      }
    })
    session.turn = null
    throw Object.assign(new Error('rate limited'), {
      data: process.env.CODEX_HOME
        ? { codexErrorInfo: 'usageLimitExceeded' }
        : { errorKind: 'rate_limit' }
    })
  }
  const scripted = scriptedReply(session, text)
  if (scripted !== null) {
    say(sessionId, `scripted reply to: ${text}\n`)
    text = scripted
  }
  if (text.trim() === 'stop the full run') text = 'MOLY_TOOL stop_full_run {}'
  if (text.trim() === 'run all tests again') text = 'MOLY_TOOL run_full_run {}'
  if (text.trim() === 'try the stuck task again') {
    const reply = await molylabTool(session, 'orchestrator_status', {})
    const task = (() => {
      try {
        return JSON.parse(reply).goals[0].tasks[0].id
      } catch {
        return undefined
      }
    })()
    if (task === undefined) {
      say(sessionId, `tool:orchestrator_status:${reply}\n`)
      session.turn = null
      return { stopReason: 'end_turn' }
    }
    text = `MOLY_TOOL retry_task ${JSON.stringify({ task })}`
  }
  text = ticketTitle(text) ?? text
  const [word, ...args] = text.trim().split(/\s+/)

  if (existsSync(join(session.cwd, 'fake-short-reply'))) {
    say(sessionId, 'ok')
    session.turn = null
    return { stopReason: 'end_turn' }
  }

  if (session.cdpClosed !== undefined) {
    say(sessionId, `cdp-closed: ${session.cdpClosed}`)
    delete session.cdpClosed
  }

  const asked = text.match(/<(goal|changes)>\n([\s\S]*?)\n<\/\1>/)
  if (asked) {
    say(
      sessionId,
      `tool:submit_plan:${await molylabTool(session, 'submit_plan', fakePlan(asked[2]))}\n`
    )
    session.turn = null
    return { stopReason: 'end_turn' }
  }

  switch (word) {
    case 'SDK_LIMIT_EVENT':
      if (session.rawLimitEvents)
        send({
          method: '_claude/sdkMessage',
          params: {
            sessionId,
            message: {
              type: 'rate_limit_event',
              rate_limit_info: {
                status: 'allowed',
                rateLimitType: 'five_hour',
                resetsAt: 1800000000
              }
            }
          }
        })
      break
    case 'CDP':
    case 'CDP_PAGE':
    case 'CDP_HOLD':
    case 'CDP_ROUTE':
      try {
        say(sessionId, await previewPrompt(session, word, args))
      } catch (error) {
        say(sessionId, `cdp-error: ${error.message}`)
      }
      break
    case 'IMAGES':
      say(
        sessionId,
        'images:' +
          blocks
            .filter((b) => b.type === 'image')
            .map((b) => {
              if (b.mimeType !== 'image/png') return b.mimeType
              const bytes = Buffer.from(b.data, 'base64')
              return `${b.mimeType} ${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`
            })
            .join(',')
      )
      break
    case 'ORDER':
      say(
        sessionId,
        'order:' +
          blocks
            .map((b) =>
              b.type === 'image'
                ? '<image>'
                : `"${b.text.replace(/^<moly-task-rules>[\s\S]*?<\/moly-task-rules>\n\n/, '')}"`
            )
            .filter((part) => part !== '""')
            .join('|')
      )
      break
    case 'CRASH':
      process.stderr.write('crash detail\n', () => process.exit(3))
      break
    case 'PERMISSION':
    case 'ALWAYS': {
      const { outcome } = await requestClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: randomUUID(),
          title: args.join(' ') || 'Run a command',
          kind: 'execute'
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          ...(word === 'ALWAYS'
            ? [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }]
            : []),
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
        ]
      })
      if (turn.cancelled) return { stopReason: 'cancelled' }
      say(sessionId, outcome.outcome === 'selected' ? outcome.optionId : 'cancelled')
      break
    }
    case 'CLAUDE_WAIT': {
      const toolCallId = randomUUID()
      const title = 'mcp__molylab__wait_for_session'
      const rawInput = { id: args[0], timeoutSec: Number(args[1]) }
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind: 'other',
        status: 'in_progress',
        rawInput,
        _meta: { claudeCode: { toolName: title } }
      })
      const failed = rawInput.timeoutSec * 1000 > Number(process.env.MCP_TOOL_TIMEOUT ?? 60_000)
      const result = failed
        ? '```\nThe operation timed out.\n```'
        : await molylabTool(session, 'wait_for_session', rawInput)
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: failed ? 'failed' : 'completed',
        rawOutput: result,
        content: [{ type: 'content', content: { type: 'text', text: result } }]
      })
      say(sessionId, result)
      break
    }
    case 'IMAGE': {
      const toolCallId = randomUUID()
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: PNG_1X1 }
      })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Read file',
        kind: 'read',
        status: 'pending'
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'tool output' } }]
      })
      break
    }
    case 'HIGGSFIELD_RESULTS': {
      const { finished, refusal } = JSON.parse(process.env.FAKE_AGENT_HIGGSFIELD_RESULTS)
      for (const [title, result] of [
        ['jobs_wait', finished],
        ['generate_image', refusal]
      ]) {
        const toolCallId = randomUUID()
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title,
          kind: 'other',
          status: 'pending'
        })
        update(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: result.isError ? 'failed' : 'completed',
          rawOutput: { result, error: null }
        })
      }
      break
    }
    case 'TOOL_IMAGE_ACP':
    case 'TOOL_IMAGE_MCP': {
      const toolCallId = randomUUID()
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'take_screenshot',
        kind: 'other',
        status: 'pending'
      })
      const image = { type: 'image', mimeType: 'image/png', data: largePng() }
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        ...(word === 'TOOL_IMAGE_ACP'
          ? { content: [{ type: 'content', content: image }] }
          : {
              rawOutput: {
                result: { content: [{ type: 'text', text: 'Took a screenshot' }, image] },
                error: null
              }
            })
      })
      break
    }
    case 'QUESTION':
    case 'QUESTION_COMMIT': {
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'question-tool',
        title: 'AskUserQuestion',
        kind: 'other',
        status: 'in_progress',
        _meta: { claudeCode: { toolName: 'AskUserQuestion' } }
      })
      const answer = await requestClient('elicitation/create', {
        mode: 'form',
        sessionId,
        toolCallId: 'question-tool',
        message: 'File the issue?',
        requestedSchema: {
          type: 'object',
          properties: {
            question_0: {
              type: 'string',
              oneOf: [
                { const: 'No', title: 'No' },
                { const: 'Yes, file it (Recommended)', title: 'Yes, file it (Recommended)' }
              ]
            },
            question_0_custom: { type: 'string' }
          }
        }
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'question-tool',
        status: 'completed'
      })
      say(sessionId, JSON.stringify(answer))
      if (word === 'QUESTION_COMMIT' && !turn.cancelled) {
        writeFileSync(join(session.cwd, 'answer.json'), JSON.stringify(answer))
        execFileSync('git', ['add', 'answer.json'], { cwd: session.cwd })
        execFileSync('git', ['commit', '-qm', 'Save answer'], { cwd: session.cwd })
      }
      break
    }
    case 'CAPABILITIES':
      say(sessionId, JSON.stringify(clientCapabilities))
      break
    case 'AIR': {
      const child = randomUUID()
      update(sessionId, {
        sessionUpdate: 'subagent_spawned',
        subagentSessionId: child,
        name: 'Helper',
        task: 'Check',
        capabilities: {}
      })
      say(child, 'child output')
      update(sessionId, { sessionUpdate: 'future_kind' })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'air-tool',
        title: 'Bash',
        rawInput: { command: 'echo ok' },
        _meta: {
          claudeCode: { toolName: 'Bash' },
          jetbrains: { air: { commandTitle: 'Check output' } }
        }
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'air-tool',
        status: 'completed',
        rawOutput: 'ok'
      })
      update(sessionId, {
        sessionUpdate: 'async_task_spawned',
        asyncTaskId: 'task',
        name: 'Monitor',
        taskType: 'shell',
        toolCallId: 'air-tool',
        showInTranscript: false,
        canStop: true
      })
      update(sessionId, {
        sessionUpdate: 'async_task_progress',
        asyncTaskId: 'task',
        summary: 'Working',
        usage: { totalTokens: 1200, toolUses: 3, durationMs: 4000 }
      })
      update(sessionId, {
        sessionUpdate: 'async_task_state_update',
        asyncTaskId: 'task',
        state: 'completed'
      })
      update(sessionId, {
        sessionUpdate: 'subagent_state_update',
        subagentSessionId: child,
        state: 'completed'
      })
      say(sessionId, 'root output')
      break
    }
    case 'SH': {
      // No time limit: on a loaded machine a limit ends a slow command as if it had failed. A
      // command that waits for input reads end of file instead.
      const result = await new Promise((resolve) => {
        exec(
          text.trim().split('\n', 1)[0].slice(3),
          { cwd: session.cwd },
          (error, stdout, stderr) => {
            resolve({ code: error?.code ?? 0, stdout, stderr })
          }
        ).stdin?.end()
      })
      say(sessionId, `exit: ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
      break
    }
    case 'META':
      say(sessionId, JSON.stringify(lastMeta))
      break
    case 'SYSTEM':
      say(sessionId, JSON.stringify(lastSystemPrompt))
      break
    case 'PID':
      say(sessionId, `pid:${process.pid}`)
      break
    case 'HELPERS': {
      // With a name, starts that stdio MCP server with only its configured env.
      const server = args[0] && session.mcpServers.find(({ name }) => name === args[0])
      if (args[0] && !server?.command) throw new Error(`no stdio MCP server ${args[0]}`)
      const stdio = ['ignore', 'pipe', 'ignore']
      const helper = server
        ? spawn(server.command, server.args, {
            env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
            stdio
          })
        : spawn(process.execPath, [HELPER_SERVER], { stdio })
      const lines = createInterface({ input: helper.stdout })
      const [outside] = await Promise.race([
        once(lines, 'line'),
        once(helper, 'exit').then(([code]) => {
          throw new Error(`helper exited with ${code} before it started its children`)
        })
      ]).finally(() => lines.close())
      say(sessionId, `helpers:${helper.pid},${outside}`)
      break
    }
    case 'IGNORE_CANCEL':
      // Keeps the turn running through a cancel, as a command that survives one does.
      say(sessionId, 'ignoring cancel')
      await new Promise(() => {})
      break
    case 'ENV':
      say(sessionId, `env:${args[0]}=${process.env[args[0]] ?? 'unset'}`)
      break
    case 'ENVSET':
      say(sessionId, `envset:${args[0]}=${process.env[args[0]] ? 'set' : 'unset'}`)
      break
    case 'RULES':
      say(sessionId, `rules:${session.rules ?? 'none'}`)
      break
    case 'MCP':
      say(sessionId, `mcp:${lastMcpServers.map(({ name }) => name).join(',')}`)
      break
    case 'MCPENV':
      say(
        sessionId,
        `mcpenv:${lastMcpServers
          .map(
            ({ name, env }) =>
              `${name}=${env?.find((entry) => entry.name === args[0])?.value ?? 'unset'}`
          )
          .join(',')}`
      )
      break
    case 'MOLY_TOOL':
      for (const line of text.split('\n')) {
        const call = line.match(/^MOLY_TOOL (\w+) (.*)$/)
        if (call)
          say(
            sessionId,
            `tool:${call[1]}:${await molylabTool(session, call[1], JSON.parse(call[2]))}\n`
          )
      }
      break
    case '<frontend-batch>': {
      const lines = text.split('\n')
      for (const line of lines) {
        const path = line.match(/^note: WRITE (\S+)$/)?.[1]
        if (path) writeFileSync(join(session.cwd, path), `${path}\n`)
        const removed = line.match(/^note: RM (\S+)$/)?.[1]
        if (removed) rmSync(join(session.cwd, removed))
      }
      if (lines.includes('note: HOLD')) await releasableHold(session, turn)
      if (turn.cancelled) return { stopReason: 'cancelled' }
      const pins = lines.filter((line) => /^\[\d+\] /.test(line)).length
      const images = blocks.filter((block) => block.type === 'image').length
      const after = notices && ` after: ${notices}`
      say(sessionId, `frontend-batch: pins=${pins} images=${images}${after}`)
      break
    }
    case 'SESSION_FAILURE': {
      // A failure ends the turn in _meta; a session-scoped one arrives as its own update.
      const { scope, ...failure } = JSON.parse(args.join(' '))
      const _meta = { jetbrains: { air: { version: 1, sessionFailure: failure } } }
      if (scope !== 'session') return { stopReason: 'end_turn', _meta }
      update(sessionId, { sessionUpdate: 'session_info_update', _meta })
      break
    }
    case 'RETRY':
      update(sessionId, {
        sessionUpdate: 'session_info_update',
        _meta: {
          codex: {
            error: {
              message: `Reconnecting... ${args[0] ?? '2/5'}`,
              codexErrorInfo: 'serverOverloaded',
              willRetry: true
            }
          }
        }
      })
      await releasableHold(session, turn)
      if (turn.cancelled) return { stopReason: 'cancelled' }
      say(sessionId, 'retried')
      break
    case 'MESSAGE':
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: randomUUID(),
        content: { type: 'text', text: args.join(' ') }
      })
      break
    case 'PIECES': {
      const piece = (text) =>
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: randomUUID(),
          content: { type: 'text', text }
        })
      const toolCallId = randomUUID()
      piece(`First piece. ${'It runs on to the right edge. '.repeat(8)}`)
      piece('Second piece.')
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Read file',
        kind: 'read',
        status: 'pending'
      })
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
      piece('Last piece.')
      break
    }
    case 'OPERATOR_WAIT':
      for (let iteration = 1; iteration <= 4; iteration++) {
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: `wait-${iteration}`,
          content: { type: 'text', text: 'Waiting for your colour choice.' }
        })
      }
      await new Promise((resolve) => {
        turn.release = resolve
      })
      if (turn.cancelled) return { stopReason: 'cancelled' }
      break
    case 'RM':
      rmSync(join(session.cwd, args[0]))
      say(sessionId, `removed: ${args[0]}`)
      break
    case 'COMMIT':
      writeFileSync(join(session.cwd, args[0]), `${args[0]}\n`)
      execFileSync('git', ['add', args[0]], { cwd: session.cwd })
      execFileSync('git', ['commit', '-qm', `Add ${args[0]}`], { cwd: session.cwd })
      say(sessionId, `committed: ${args[0]}`)
      break
    case 'WRITE':
      if (GROK) {
        const { outcome } = await requestClient('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId: randomUUID(),
            title: 'Edit file',
            kind: 'edit',
            locations: [{ path: args[0] }]
          },
          options: [
            { optionId: 'allow-edits-session', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
          ]
        })
        if (turn.cancelled) return { stopReason: 'cancelled' }
        if (outcome.outcome === 'selected' && outcome.optionId !== 'reject-once')
          writeFileSync(args[0], `${args[0]}\n`)
        say(sessionId, outcome.outcome === 'selected' ? outcome.optionId : 'cancelled')
        break
      }
    // falls through
    default:
      if (word === 'WRITE') writeFileSync(join(session.cwd, args[0]), `${args[0]}\n`)
      say(sessionId, 'echo: ')
      if (word === 'HOLD') await releasableHold(session, turn)
      if (turn.cancelled) return { stopReason: 'cancelled' }
      say(sessionId, text)
  }

  session.turn = null
  update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * session.prompts, size: 200000 })
  if (word === 'TOKENS')
    return { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 5 } }
  return { stopReason: 'end_turn' }
}

function replayEnd(sessionId) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { jetbrains: { air: { loadReplayEnd: true } } }
      }
    }
  })
}

function replayGate(sessionId) {
  return requestClient('session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'replay-gate', title: 'Replay gate' },
    options: []
  })
}

async function untilGone(file) {
  while (file && existsSync(file)) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const handlers = {
  initialize: async (params) => {
    clientCapabilities = params.clientCapabilities
    await untilGone(HOLD_INIT)
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: !process.env.FAKE_AGENT_NO_IMAGE },
        sessionCapabilities: {
          ...(process.env.FAKE_AGENT_NO_SYSTEM_PROMPT ? {} : { systemPrompt: {} }),
          ...(process.env.FAKE_AGENT_NO_FORK ? {} : { fork: {} })
        }
      },
      authMethods: [],
      _meta: { steering: { supported: true }, jetbrains: { air: { goal: { version: 1 } } } }
    }
  },
  'session/new': (params) => {
    if (GROK && existsSync(join(process.env.GROK_HOME, 'fake-signed-out')))
      throw Object.assign(new Error('Authentication required'), { code: -32000 })
    const sessionId = randomUUID()
    openSession(sessionId, params)
    mkdirSync(dirname(logFile(sessionId)), { recursive: true })
    writeFileSync(logFile(sessionId), '[]')
    return { sessionId, modes: MODES, configOptions: configOptions(DEFAULT_OPTIONS) }
  },
  'session/load': async (params) => {
    if (GROK && existsSync(join(process.env.GROK_HOME, 'fake-signed-out')))
      throw Object.assign(new Error('Authentication required'), { code: -32000 })
    if (!existsSync(logFile(params.sessionId))) throw new Error('Session not found')
    await untilGone(HOLD_LOAD)
    openSession(params.sessionId, params)
    for (const sessionUpdate of readLog(params.sessionId)) {
      send({
        method: 'session/update',
        params: { sessionId: params.sessionId, update: sessionUpdate }
      })
    }
    const order = process.env.FAKE_AGENT_REPLAY_ORDER
    if (order !== 'response-first' && order !== 'no-marker') replayEnd(params.sessionId)
    if (order === 'marker-first') await replayGate(params.sessionId)
    return { modes: MODES, configOptions: configOptions(DEFAULT_OPTIONS) }
  },
  // Copies the source's history up to the end of the message the fork names, as both adapters do.
  'session/fork': (params) => {
    const messageId = params._meta?.jetbrains?.air?.fork?.messageId
    const history = readLog(params.sessionId)
    const at = history.findLastIndex((entry) => entry.messageId === messageId)
    if (at < 0)
      throw Object.assign(new Error(`Fork point message ${messageId} was not found`), {
        code: -32602
      })
    const sessionId = randomUUID()
    openSession(sessionId, params)
    mkdirSync(dirname(logFile(sessionId)), { recursive: true })
    writeFileSync(logFile(sessionId), JSON.stringify(history.slice(0, at + 1)))
    return { sessionId, modes: MODES, configOptions: configOptions(DEFAULT_OPTIONS) }
  },
  'session/set_mode': ({ sessionId, modeId }) => {
    sessions.get(sessionId).modeId = modeId
    return {}
  },
  'session/set_config_option': ({ sessionId, configId, value }) => {
    const { options } = sessions.get(sessionId)
    options[configId] = value
    return { configOptions: configOptions(options) }
  },
  'session/cancel': ({ sessionId }) => {
    const turn = sessions.get(sessionId)?.turn
    if (turn) {
      turn.cancelled = true
      turn.release()
    }
    for (const [id, pending] of pendingRequests) {
      if (pending.sessionId === sessionId) {
        pending.resolve({ outcome: { outcome: 'cancelled' } })
        pendingRequests.delete(id)
      }
    }
  },
  '_session/goal': () => ({}),
  '_session/steering': async ({ sessionId }) => {
    // Lines read together run in one loop; input before the steer must end the turn first.
    await new Promise(setImmediate)
    return sessions.get(sessionId)?.turn
      ? { outcome: 'injected' }
      : { outcome: 'promptRequired', reason: 'noRunningTurn' }
  },
  '_session/async_task/stop': () => ({ stopped: true }),
  'session/prompt': prompt
}

async function handle(message) {
  const handler = handlers[message.method]
  if (!handler) {
    if (message.id !== undefined)
      send({ id: message.id, error: { code: -32601, message: `Unknown method ${message.method}` } })
    return
  }
  try {
    const result = await handler(message.params)
    if (message.id !== undefined) send({ id: message.id, result })
    if (
      message.method === 'session/load' &&
      process.env.FAKE_AGENT_REPLAY_ORDER === 'response-first'
    ) {
      await replayGate(message.params.sessionId)
      replayEnd(message.params.sessionId)
    }
  } catch (error) {
    if (message.id !== undefined)
      send({
        id: message.id,
        error: {
          code: typeof error?.code === 'number' ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
          ...(error?.data ? { data: error.data } : {})
        }
      })
  }
}

// Like Grok, refuses to start when GROK_SANDBOX names a profile its GROK_HOME does not define.
const sandbox = process.env.GROK_SANDBOX
if (GROK && sandbox) {
  const file = join(process.env.GROK_HOME, 'sandbox.toml')
  const profiles = existsSync(file) ? (parseToml(readFileSync(file, 'utf8')).profiles ?? {}) : {}
  if (!profiles[sandbox]) {
    await new Promise((resolve) =>
      process.stderr.write(
        `warning: sandbox could not be applied: Custom sandbox profile '${sandbox}' not found.\n` +
          `error: could not apply the '${sandbox}' sandbox profile. Refusing to start.\n`,
        resolve
      )
    )
    process.exit(1)
  }
}

const input = createInterface({ input: process.stdin })
input.on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.method === undefined) {
    pendingRequests.get(message.id)?.resolve(message.result)
    pendingRequests.delete(message.id)
  } else {
    void handle(message)
  }
})
input.on('close', () => process.exit(0))
