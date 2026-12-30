import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { messageOf } from '../../shared/errors'
import { hasFrontendWork } from '../../shared/frontend-mode'
import {
  MAX_RECORDS_PER_SESSION,
  MAX_TURN_FILES,
  type AgentTurn,
  type FileChange,
  type RestorePoint,
  type RestorePreview
} from '../../shared/checkpoint'
import type { AppState, Session, Task, TurnEnd, WriteOverlap } from '../../shared/types'
import { t, tEnglish } from '../../renderer/src/strings/t'
import { KeyedQueue } from '../keyed-queue'
import type { SessionManager } from '../agents/session-manager'
import { byId } from '../../shared/by-id'
import type { StateStore } from '../store'
import {
  changesBetween,
  currentStates,
  applySteps,
  planRevert,
  pruneCheckpoints,
  readManifest,
  restore,
  saveManifest,
  snapshot,
  type CheckpointStore,
  type Manifest
} from './checkpoint'
import { CaptureBudget } from './capture-budget'
import { splitLines } from '../../shared/lines'
import { recordsTurns } from '../../shared/sessions'

const MAX_REPLY_CHARS = 300

const isOpen = (turn: AgentTurn): boolean => turn.endedAt === null

type Ending = Pick<TurnEnd, 'stopReason' | 'error' | 'finalMessage'>

// The newest restore point of a task's records: a record saves its before when it opens, its after
// when it ends and its revertedTo when it is undone.
function latestPoint(turns: AgentTurn[]): string | null {
  let latest: { at: string; id: string } | null = null
  for (const turn of turns)
    for (const [at, id] of [
      [turn.startedAt, turn.before],
      [turn.endedAt, turn.after],
      [turn.revertedAt, turn.revertedTo]
    ] as const)
      if (at !== null && id !== null && (latest === null || at >= latest.at)) latest = { at, id }
  return latest?.id ?? null
}

// Records whose revertedAt a restore set that has not been undone.
function restoredRecords(turns: AgentTurn[]): Set<string> {
  return new Set(
    turns.flatMap((turn) => (turn.revertedAt === null ? (turn.restore?.covered ?? []) : []))
  )
}

function newRecord(
  fields: Pick<AgentTurn, 'id' | 'taskId' | 'sessionId' | 'frontend' | 'startedAt'> &
    Partial<AgentTurn>
): AgentTurn {
  return {
    endedAt: null,
    before: null,
    after: null,
    files: [],
    tooMany: null,
    notCovered: [],
    overlap: [],
    alongside: [],
    reply: '',
    stopReason: null,
    error: null,
    revertedAt: null,
    revertedTo: null,
    restore: null,
    ...fields
  }
}

interface RestoreTarget {
  task: Task
  latest: Manifest
  // What changed from the point to the latest one.
  files: FileChange[]
  // Records whose changes the restore undoes, and the labels of the other chats that made them.
  covered: string[]
  chats: string[]
  sessionId: string
}

// Closes an ordinary record where frontend work takes over, so the batch gets a record of its own.
const HANDED_TO_FRONTEND: Ending = { stopReason: null, error: null, finalMessage: '' }

// Saves a restore point before and after each reply of every chat in a task's worktree, except the
// orchestrator's home task and planner chats.
export class AgentTurns {
  private readonly deps: {
    store: StateStore
    sessions: Pick<
      SessionManager,
      | 'beforeDispatch'
      | 'beforeTurn'
      | 'onTurnEnd'
      | 'onOverlap'
      | 'onRemoved'
      | 'isWorking'
      | 'withTaskWrite'
    >
    checkpointsDir: string
    gitEnv: (projectId: string) => Promise<NodeJS.ProcessEnv>
  }

  private readonly unsubscribe: (() => void)[]
  // Sessions whose before-snapshot is running, mapped to whether their turn ended meanwhile.
  private readonly opening = new Map<string, boolean>()
  private readonly announcedReverts = new Map<string, Set<string>>()
  // Per task: snapshots with the records that reference them, restores and pruning run one at a time.
  private readonly checkpointWork = new KeyedQueue()
  private readonly captures = new CaptureBudget()

  constructor(deps: AgentTurns['deps']) {
    this.deps = deps
    this.unsubscribe = [
      deps.sessions.beforeDispatch((sessionId, _pendingIds, turnId) =>
        this.open(sessionId, turnId)
      ),
      deps.sessions.beforeTurn((sessionId) => this.revertContext(sessionId)),
      deps.sessions.onTurnEnd((event) => this.close(event)),
      deps.sessions.onOverlap((overlap) => this.addOverlap(overlap)),
      deps.sessions.onRemoved((ids) => this.forgetSessions(ids))
    ]
  }

  reconcile(sessionIds: ReadonlySet<string>): void {
    for (const id of this.announcedReverts.keys())
      if (!sessionIds.has(id)) this.announcedReverts.delete(id)
  }

  dispose(): void {
    for (const stop of this.unsubscribe.splice(0)) stop()
  }

  // Records a quit left open can never get an after-snapshot.
  closeInterrupted(): void {
    const endedAt = new Date().toISOString()
    this.deps.store.update((draft) => {
      for (const turn of draft.agentTurns.filter(isOpen)) {
        turn.endedAt = endedAt
        turn.error = t('frontend.interrupted')
      }
    })
  }

  revert(taskId: string, turnId: string): Promise<void> {
    return this.undo(taskId, turnId, 'reply')
  }

  undoRestore(taskId: string, restoreId: string): Promise<void> {
    return this.undo(taskId, restoreId, 'restore')
  }

  // Saves the files after the undo as the task's newest point. Undoing a restore hands its covered
  // records their changes back, and tells the chats that heard of the restore.
  private async undo(taskId: string, turnId: string, kind: 'reply' | 'restore'): Promise<void> {
    await this.deps.sessions.withTaskWrite(taskId, async () => {
      const state = this.deps.store.get()
      const turn = state.agentTurns.find(({ id }) => id === turnId)
      if (turn?.taskId !== taskId) throw new Error(t('frontend.turnGone'))
      if (kind === 'restore' && !turn.restore) throw new Error(t('frontend.notARestore'))
      if (!turn.after || turn.tooMany !== null || turn.error !== null || turn.revertedAt)
        throw new Error(t('frontend.turnNotRevertable'))
      const task = byId(state.tasks, taskId, 'task')
      const plan = planRevert(turn.files, await currentStates(task.worktreePath, turn.files))
      if ('conflicts' in plan) {
        const files = plan.conflicts.join(', ')
        throw new Error(
          kind === 'reply'
            ? t('frontend.revertConflict', { files })
            : t('frontend.undoRestoreConflict', { files })
        )
      }
      const env = await this.deps.gitEnv(task.projectId)
      await this.checkpointWork.run(taskId, async () => {
        const checkpoints = this.checkpoints(taskId)
        const latest = await this.latestManifest(taskId)
        try {
          const point = await saveManifest(checkpoints, {
            ...latest,
            entries: applySteps(latest.entries, plan.steps)
          })
          await restore(task.worktreePath, checkpoints, plan.steps, env)
          const covered = new Set(turn.restore?.covered)
          this.deps.store.update((draft) => {
            for (const record of draft.agentTurns) {
              if (covered.has(record.id)) record.revertedAt = null
              if (record.id !== turnId) continue
              record.revertedAt = new Date().toISOString()
              record.revertedTo = point.id
              if (record.restore)
                record.restore.untold = record.restore.chats.filter(
                  (id) => !record.restore?.untold.includes(id)
                )
            }
          })
        } catch (error) {
          this.pruneInBackground(taskId)
          throw error
        }
      })
    })
  }

  async previewRestore(
    taskId: string,
    turnId: string,
    point: RestorePoint
  ): Promise<RestorePreview> {
    return this.checkpointWork.run(taskId, async () => {
      const { task, files, chats } = await this.resolveRestore(taskId, turnId, point)
      const plan = planRevert(files, await currentStates(task.worktreePath, files))
      return { files, conflicts: 'conflicts' in plan ? plan.conflicts : [], chats }
    })
  }

  // Puts every file back to how it was at the point and saves the restore as a record of its own, whose
  // before is a snapshot taken just now, so the restore can be undone like a reply. The snapshot has no
  // time limit: the person asked for the restore and waits for it.
  async restoreFiles(taskId: string, turnId: string, point: RestorePoint): Promise<void> {
    await this.deps.sessions.withTaskWrite(taskId, () =>
      this.checkpointWork.run(taskId, async () => {
        const { task, latest, files, covered, sessionId } = await this.resolveRestore(
          taskId,
          turnId,
          point
        )
        const checkpoints = this.checkpoints(taskId)
        const env = await this.deps.gitEnv(task.projectId)
        try {
          const safety = await snapshot(task.worktreePath, checkpoints, latest, env)
          const plan = planRevert(files, new Map(Object.entries(safety.entries)))
          if ('conflicts' in plan)
            throw new Error(t('frontend.restoreConflict', { files: plan.conflicts.join(', ') }))
          if (plan.steps.length === 0) throw new Error(t('frontend.nothingToRestore'))
          const after = await saveManifest(checkpoints, {
            ...safety,
            entries: applySteps(safety.entries, plan.steps)
          })
          await restore(task.worktreePath, checkpoints, plan.steps, env)
          const now = new Date().toISOString()
          this.deps.store.update((draft) => {
            for (const record of draft.agentTurns)
              if (covered.includes(record.id)) record.revertedAt = now
            const chats = draft.sessions
              .filter((chat) => chat.taskId === taskId)
              .map(({ id }) => id)
            draft.agentTurns.push(
              newRecord({
                id: randomUUID(),
                taskId,
                sessionId,
                frontend: false,
                startedAt: now,
                endedAt: now,
                before: safety.id,
                after: after.id,
                files: plan.steps.map(({ path, before, after }) => ({
                  path,
                  before: after,
                  after: before
                })),
                notCovered: safety.notCovered,
                restore: { covered, chats, untold: chats }
              })
            )
          })
        } catch (error) {
          this.pruneInBackground(taskId)
          throw error
        }
      })
    )
  }

  private async latestManifest(taskId: string): Promise<Manifest> {
    const id = latestPoint(
      this.deps.store.get().agentTurns.filter((turn) => turn.taskId === taskId)
    )
    const latest = id === null ? null : await readManifest(this.checkpoints(taskId), id)
    if (!latest) throw new Error(t('checkpoint.missing'))
    return latest
  }

  // Everything after the point is undone: the point's own record when restoring to before it, and every
  // record that ended after the point, including one that started earlier and ran past it. Records
  // already undone have no changes left to undo.
  private async resolveRestore(
    taskId: string,
    turnId: string,
    point: RestorePoint
  ): Promise<RestoreTarget> {
    const state = this.deps.store.get()
    const task = byId(state.tasks, taskId, 'task')
    const turns = state.agentTurns.filter((turn) => turn.taskId === taskId)
    const turn = turns.find(({ id }) => id === turnId)
    if (!turn) throw new Error(t('frontend.turnGone'))
    const targetId = turn[point]
    const target = targetId === null ? null : await readManifest(this.checkpoints(taskId), targetId)
    if (!target) throw new Error(t('checkpoint.missing'))
    const latest = await this.latestManifest(taskId)
    const at = point === 'before' ? turn.startedAt : turn.endedAt
    const span = turns.filter(
      (record) =>
        record.revertedAt === null &&
        (record === turn
          ? point === 'before'
          : record.endedAt === null || at === null || record.endedAt > at)
    )
    const nameOf = (sessionId: string): string | undefined =>
      state.sessions.find(({ id }) => id === sessionId)?.name
    const own = nameOf(turn.sessionId)
    const chats = new Set(span.flatMap((record) => [nameOf(record.sessionId), ...record.overlap]))
    return {
      task,
      latest,
      files: await changesBetween(task.worktreePath, target, latest),
      covered: span.map(({ id }) => id),
      chats: [...chats].filter((name): name is string => name !== undefined && name !== own),
      sessionId: turn.sessionId
    }
  }

  async forget(taskId: string): Promise<void> {
    this.deps.store.update((draft) => {
      draft.agentTurns = draft.agentTurns.filter((turn) => turn.taskId !== taskId)
    })
    await this.checkpointWork.run(taskId, () =>
      rm(this.checkpoints(taskId).dir, { recursive: true, force: true })
    )
  }

  private forgetSessions(ids: ReadonlySet<string>): void {
    const tasks = new Set(
      this.deps.store
        .get()
        .agentTurns.filter((turn) => ids.has(turn.sessionId))
        .map((turn) => turn.taskId)
    )
    if (tasks.size === 0) return
    this.deps.store.update((draft) => {
      draft.agentTurns = draft.agentTurns.filter((turn) => !ids.has(turn.sessionId))
    })
    for (const taskId of tasks) this.pruneInBackground(taskId)
  }

  // Runs once the dropped records are in the file, so a crash cannot leave a record without its data.
  private async prune(taskId: string): Promise<void> {
    await this.checkpointWork.run(taskId, async () => {
      await this.deps.store.flush()
      const keep = new Set(
        this.deps.store
          .get()
          .agentTurns.filter((turn) => turn.taskId === taskId)
          .flatMap(({ before, after, revertedTo }) =>
            [before, after, revertedTo].filter((id) => id !== null)
          )
      )
      await pruneCheckpoints(this.checkpoints(taskId), keep)
    })
  }

  private checkpoints(taskId: string): CheckpointStore {
    return { dir: join(this.deps.checkpointsDir, taskId) }
  }

  // A chat hears of its own reverted records; a record a restore covered is told through the restore.
  // Restores and their undo are told once to the chats the task had when the restore ran, and the
  // record keeps who is still to hear, so a restart does not tell them again.
  private revertContext(sessionId: string): string[] {
    const state = this.deps.store.get()
    if (!state.sessions.some(({ id }) => id === sessionId)) return []
    const restored = restoredRecords(state.agentTurns)
    const told: string[] = []
    const notices: string[] = []
    for (const turn of state.agentTurns) {
      const files = turn.files.map(({ path }) => path).join(', ')
      if (turn.restore?.untold.includes(sessionId)) {
        told.push(turn.id)
        notices.push(
          turn.revertedAt !== null && !restored.has(turn.id)
            ? tEnglish('prompts.restoreUndone', { files })
            : tEnglish('prompts.filesRestored', { files })
        )
      } else if (
        !turn.restore &&
        turn.sessionId === sessionId &&
        turn.revertedAt !== null &&
        !restored.has(turn.id) &&
        !this.announcedReverts.get(sessionId)?.has(turn.id)
      ) {
        const announced = this.announcedReverts.get(sessionId) ?? new Set<string>()
        announced.add(turn.id)
        this.announcedReverts.set(sessionId, announced)
        notices.push(tEnglish('prompts.frontendReverted', { files }))
      }
    }
    if (told.length)
      this.deps.store.update((draft) => {
        for (const turn of draft.agentTurns)
          if (turn.restore && told.includes(turn.id))
            turn.restore.untold = turn.restore.untold.filter((id) => id !== sessionId)
      })
    return notices
  }

  private patch(turnId: string, change: (turn: AgentTurn) => void): void {
    this.deps.store.update((draft) => {
      const turn = draft.agentTurns.find(({ id }) => id === turnId)
      if (turn) change(turn)
    })
  }

  private async open(sessionId: string, turnId: string): Promise<void> {
    const state = this.deps.store.get()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const task = state.tasks.find(({ id }) => id === session?.taskId)
    if (!session || !task || !recordsTurns(task, session)) return
    const frontend = hasFrontendWork(state, sessionId)
    // Prompts sent during the autonomous tail join the open record: one record spans the session's
    // work until it settles.
    const joined = state.agentTurns.find((turn) => turn.sessionId === sessionId && isOpen(turn))
    if (joined && (joined.frontend || !frontend)) return
    this.opening.set(sessionId, false)
    const orphaned = await this.checkpointWork.run(task.id, async () => {
      if (joined) await this.seal(task, joined, HANDED_TO_FRONTEND)
      return this.record(task, session, turnId, frontend)
    })
    if (orphaned) this.pruneInBackground(task.id)
  }

  private pruneInBackground(taskId: string): void {
    this.prune(taskId).catch((error: unknown) => {
      console.error("Pruning a task's checkpoints failed", error)
    })
  }

  // The git environment and the manifest to build on count toward the budget; a late return from either
  // ends the capture at snapshot's first git call.
  private capture(task: Task, previous: () => Promise<Manifest | null>): Promise<Manifest> {
    return this.captures.run(task.worktreePath, async (signal) =>
      snapshot(
        task.worktreePath,
        this.checkpoints(task.id),
        await previous(),
        await this.deps.gitEnv(task.projectId),
        signal
      )
    )
  }

  // Saves the before-snapshot and its record, which carries the reason when the snapshot failed or ran
  // out of time: the prompt goes ahead either way. Resolves to whether data may have lost its record: a
  // stopped capture's objects, the cancelled prompt's snapshot or the records dropped past the cap.
  private async record(
    task: Task,
    session: Session,
    turnId: string,
    frontend: boolean
  ): Promise<boolean> {
    const sessionId = session.id
    const checkpoints = this.checkpoints(task.id)
    let before: string | null = null
    let failure: string | null = null
    let cancelled: boolean
    try {
      const last = this.deps.store.get().agentTurns.findLast((turn) => turn.taskId === task.id)
      const base = last?.after ?? last?.before ?? null
      before = (
        await this.capture(task, async () => (base ? readManifest(checkpoints, base) : null))
      ).id
    } catch (error) {
      failure = t('frontend.checkpointFailed', { message: messageOf(error) })
    } finally {
      cancelled = this.opening.get(sessionId) === true
      this.opening.delete(sessionId)
    }
    if (cancelled) return true
    let dropped = false
    this.deps.store.update((draft) => {
      const others = this.workingAlongside(draft, session)
      for (const turn of draft.agentTurns)
        if (
          isOpen(turn) &&
          others.some(({ id }) => id === turn.sessionId) &&
          !turn.alongside.includes(session.name)
        )
          turn.alongside.push(session.name)
      draft.agentTurns.push(
        newRecord({
          id: turnId,
          taskId: task.id,
          sessionId,
          frontend,
          startedAt: new Date().toISOString(),
          before,
          alongside: others.map(({ name }) => name),
          error: failure
        })
      )
      // Each kind is capped on its own, so ordinary replies never push frontend rows out of Replies.
      const own = draft.agentTurns.filter(
        (turn) => turn.sessionId === sessionId && turn.frontend === frontend
      )
      const old = new Set(own.slice(0, Math.max(0, own.length - MAX_RECORDS_PER_SESSION)))
      draft.agentTurns = draft.agentTurns.filter((turn) => !old.has(turn))
      dropped = old.size > 0
    })
    return dropped || failure !== null
  }

  private async close(event: TurnEnd): Promise<void> {
    if (this.deps.sessions.isWorking(event.sessionId)) return
    const state = this.deps.store.get()
    const turn = state.agentTurns.find(
      (candidate) => candidate.sessionId === event.sessionId && isOpen(candidate)
    )
    const task = state.tasks.find(({ id }) => id === turn?.taskId)
    if (!turn || !task) {
      if (this.opening.has(event.sessionId)) this.opening.set(event.sessionId, true)
      return
    }
    await this.checkpointWork.run(task.id, () => this.seal(task, turn, event))
  }

  // Both a turn end and frontend work taking over can queue a seal of the same record; only the first
  // one that runs closes it.
  private async seal(task: Task, queued: AgentTurn, ending: Ending): Promise<void> {
    const turn = this.deps.store.get().agentTurns.find(({ id }) => id === queued.id)
    if (!turn || !isOpen(turn)) return
    const checkpoints = this.checkpoints(task.id)
    const endingError = ending.error ? messageOf(ending.error) : null
    let closed: Pick<AgentTurn, 'after' | 'files' | 'tooMany' | 'notCovered' | 'error'>
    try {
      if (turn.before === null) throw new Error(turn.error ?? t('checkpoint.missing'))
      const before = await readManifest(checkpoints, turn.before)
      if (!before) throw new Error(t('checkpoint.missing'))
      const after = await this.capture(task, async () => before)
      const files = await changesBetween(task.worktreePath, before, after)
      const tooMany = files.length > MAX_TURN_FILES
      closed = {
        after: after.id,
        files: tooMany ? [] : files,
        tooMany: tooMany ? files.length : null,
        notCovered: after.notCovered,
        error: endingError
      }
    } catch (error) {
      closed = {
        after: null,
        files: [],
        tooMany: null,
        notCovered: [],
        error: turn.error ?? endingError ?? messageOf(error)
      }
      if (turn.before !== null) this.pruneInBackground(task.id)
    }
    this.patch(turn.id, (draft) => {
      Object.assign(draft, closed, {
        endedAt: new Date().toISOString(),
        stopReason: ending.stopReason,
        reply: splitLines(ending.finalMessage.trim())[0].slice(0, MAX_REPLY_CHARS)
      })
    })
  }

  private workingAlongside(state: AppState, session: Session): Session[] {
    return state.sessions.filter(
      (other) =>
        other.taskId === session.taskId &&
        other.id !== session.id &&
        this.deps.sessions.isWorking(other.id)
    )
  }

  private addOverlap({ holderId, sessionId }: WriteOverlap): void {
    const state = this.deps.store.get()
    const turn = state.agentTurns.find(
      (candidate) => candidate.sessionId === holderId && isOpen(candidate)
    )
    const other = state.sessions.find(({ id }) => id === sessionId)
    if (!turn || !other || turn.overlap.includes(other.name)) return
    this.patch(turn.id, (draft) => {
      draft.overlap.push(other.name)
    })
  }
}
