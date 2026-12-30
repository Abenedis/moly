import type { ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk'
import type { TaskUsage } from '../../shared/types'
import { isRecord } from '../../shared/record'

export type AirUpdate =
  | {
      sessionUpdate: 'subagent_spawned'
      subagentSessionId: string
      name?: string
      task?: string
      capabilities?: Record<string, unknown>
    }
  | {
      sessionUpdate: 'subagent_state_update'
      subagentSessionId: string
      state?: string
    }
  | {
      sessionUpdate: 'async_task_spawned'
      toolCallId?: string
      asyncTaskId: string
      name?: string
      taskType?: string
      description?: string
      showInTranscript?: boolean
      canStop?: boolean
      outputFilePath?: string
    }
  | {
      sessionUpdate: 'async_task_progress'
      asyncTaskId: string
      description?: string
      summary?: string
      lastToolName?: string
      usage?: TaskUsage
      outputFilePath?: string
    }
  | {
      sessionUpdate: 'async_task_state_update'
      asyncTaskId: string
      state: string
      summary?: string
    }

export type UpdateEnvelope = { sessionId: string; update: SessionUpdate | AirUpdate }
export type AirEnvelope = { sessionId: string; update: AirUpdate }

export interface AirMethods {
  '_session/goal': { sessionId: string; action: 'clear' | 'pause' | 'resume' }
  '_session/steering': {
    sessionId: string
    prompt: ContentBlock[]
    _meta: { steering: { idleBehavior: 'promptRequired' } }
  }
  '_session/async_task/stop': { sessionId: string; asyncTaskId: string }
}

const AIR_KINDS = {
  subagent_spawned: ['subagentSessionId'],
  subagent_state_update: ['subagentSessionId'],
  async_task_spawned: ['asyncTaskId'],
  async_task_progress: ['asyncTaskId'],
  async_task_state_update: ['asyncTaskId', 'state']
} satisfies Record<AirUpdate['sessionUpdate'], string[]>

export function isAirKind(kind: unknown): kind is AirUpdate['sessionUpdate'] {
  return typeof kind === 'string' && Object.hasOwn(AIR_KINDS, kind)
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

export function airMeta(meta: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(asRecord(meta)?.jetbrains)?.air)
}

// Both adapters report a context compaction as a tool call carrying this key.
export function isContextCompaction(meta: unknown): boolean {
  return isRecord(airMeta(meta)?.contextCompaction)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function parseAirEnvelope(value: unknown): AirEnvelope {
  const envelope = asRecord(value)
  const update = asRecord(envelope?.update)
  const kind = update?.sessionUpdate
  if (
    !isNonEmptyString(envelope?.sessionId) ||
    !isAirKind(kind) ||
    !AIR_KINDS[kind].every((field) => isNonEmptyString(update?.[field]))
  ) {
    // The SDK logs parser failures and drops the notification, as for invalid standard updates.
    throw new Error(`Malformed AIR update: ${String(kind)}`)
  }
  return value as AirEnvelope
}

export function isAirUpdate(update: SessionUpdate | AirUpdate): update is AirUpdate {
  return isAirKind(update.sessionUpdate)
}
