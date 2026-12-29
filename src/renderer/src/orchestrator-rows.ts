import {
  type GoalPlan,
  type OrchestratorGoal,
  type OrchestratorState,
  type OrchestratorTask
} from '../../shared/orchestrator/state'
import { goalName } from '../../shared/orchestrator/goal-identity'
import type { Session, SessionWork, Task } from '../../shared/types'
import { waitsForAccept } from '../../shared/orchestrator/merging'
import { byGoal } from '../../shared/orchestrator/queue'
import { isOnHold, onHoldGoalIds } from '../../shared/orchestrator/hold'
import type { GlyphState } from './glyphs'
import { REACHED_CHECKING, taskRounds } from './orchestrator-checks'
import type { en } from './strings/en'

export type StepWord = keyof typeof en.orchestrator.word

export interface TaskRow {
  id: string
  orchestratorProjectId: string
  molyTaskId: string | null
  title: string
  word: StepWord
  glyph: GlyphState
  // Finished checks over all checks; null before the task reaches checking.
  checks: { done: number; total: number } | null
}

// Tasks that only wait for their turn: the queue in start order, then the tasks put aside, then
// those of held goals. A held task of a resumed goal waits in the queue for a slot.
export interface FoldedTasks {
  queued: number
  putAside: number
  onHold: number
  tasks: TaskRow[]
}

export interface LedRows {
  // Being built or checked, waiting for the author, or otherwise not just waiting for their turn.
  tasks: TaskRow[]
  folded: FoldedTasks
}

// The skill-flow work of each Moly task's builder session, by Moly task id.
export type BuilderWorks = ReadonlyMap<string, SessionWork>

export interface OrchestratorRows extends LedRows {
  // What needs the author, otherwise how many tasks are at work.
  badge: { kind: 'needs-you' | 'working'; count: number } | null
  // Tasks finished today.
  finished: number
}

// A task held with its goal is on hold while the goal is; once the goal is resumed it waits for a
// slot like a queued one, and once the goal is dropped it stays put aside.
function heldWord(task: OrchestratorTask, state: OrchestratorState): [StepWord, GlyphState] {
  const goal = state.goals.find(({ id }) => id === task.goalId)
  if (goal && isOnHold(goal)) return ['onHold', 'paused']
  return goal?.heldAt === undefined ? ['queued', 'queued'] : ['putAside', 'idle']
}

export function taskWord(task: OrchestratorTask, state: OrchestratorState): [StepWord, GlyphState] {
  switch (task.status) {
    case 'stuck':
      return ['stuck', 'error']
    case 'needs-you':
      return ['needsYou', 'waiting']
    case 'waits-until':
    case 'waits-connection':
      return ['waits', 'paused']
    case 'put-aside':
      return task.putAside === 'held' ? heldWord(task, state) : ['putAside', 'idle']
    case 'idle':
      if (task.step === 'ready' || task.step === 'merged') return [task.step, 'done']
      return ['idle', 'idle']
    // Planned and waiting for a slot or the tasks before it; Planning is a goal's planner at work.
    case 'queued':
      return ['queued', 'queued']
    case 'running':
      return [task.step, 'running']
  }
}

// A goal still on its way to tasks; once planned it shows through its tasks.
export const PLAN_WORDS: Record<
  Exclude<GoalPlan['state'], 'planned'>,
  readonly [StepWord, GlyphState]
> = {
  planning: ['planning', 'running'],
  checking: ['checking', 'running'],
  proposed: ['needsYou', 'waiting'],
  failed: ['stuck', 'error']
}

// The planner's plain sentence; a goal planned before it was asked for keeps its ticket title.
export function goalHeadline(goal: OrchestratorGoal): { key: string | null; headline: string } {
  const { key, title } = goalName(goal)
  return { key, headline: goal.plainSummary?.line ?? title }
}

export function builderWorks(tasks: Task[], sessions: ReadonlyMap<string, Session>): BuilderWorks {
  const works = new Map<string, SessionWork>()
  for (const task of tasks) {
    const work = task.builderSessionId && sessions.get(task.builderSessionId)?.work
    if (work) works.set(task.id, work)
  }
  return works
}

function checksOf(task: OrchestratorTask, works: BuilderWorks): TaskRow['checks'] {
  if (!REACHED_CHECKING.includes(task.step)) return null
  const work = task.molyTaskId === null ? undefined : works.get(task.molyTaskId)
  // The latest round only: earlier rounds are finished and would grow the count with every round.
  // Only done lines count, and a step is done whatever its evidence, so none is needed.
  const lines = taskRounds(task, work, null).at(-1)?.lines ?? []
  return { done: lines.filter(({ glyph }) => glyph === 'done').length, total: lines.length }
}

function rowOf(state: OrchestratorState, task: OrchestratorTask, works: BuilderWorks): TaskRow {
  const [word, glyph] = taskWord(task, state)
  return {
    id: task.id,
    orchestratorProjectId: state.projectId,
    molyTaskId: task.molyTaskId,
    title: task.title,
    word,
    glyph,
    checks: checksOf(task, works)
  }
}

// Tasks of one orchestrator to sort into rows.
interface LedTasks {
  state: OrchestratorState
  tasks: OrchestratorTask[]
}

function ledRows(groups: LedTasks[], works: BuilderWorks): LedRows {
  const shown: TaskRow[] = []
  const queued: TaskRow[] = []
  const putAside: TaskRow[] = []
  const onHold: TaskRow[] = []
  for (const { state, tasks } of groups) {
    const held = onHoldGoalIds(state)
    for (const task of tasks.toSorted(byGoal(state))) {
      const row = rowOf(state, task, works)
      if (held.has(task.goalId)) onHold.push({ ...row, word: 'onHold', glyph: 'paused' })
      else if (row.word === 'queued') queued.push(row)
      else if (row.word === 'putAside') putAside.push(row)
      else shown.push(row)
    }
  }
  return {
    tasks: shown,
    folded: {
      queued: queued.length,
      putAside: putAside.length,
      onHold: onHold.length,
      tasks: [...queued, ...putAside, ...onHold]
    }
  }
}

// A waiting task whose worktree the author is in leaves the fold, so its sessions stay in sight.
export function keepInView<Rows extends LedRows>(rows: Rows, molyTaskId: string | null): Rows {
  const held = rows.folded.tasks.find(
    (row) => row.molyTaskId !== null && row.molyTaskId === molyTaskId
  )
  if (!held) return rows
  const { queued, putAside, onHold, tasks } = rows.folded
  return {
    ...rows,
    tasks: [...rows.tasks, held],
    folded: {
      queued: held.word === 'queued' ? queued - 1 : queued,
      putAside: held.word === 'putAside' ? putAside - 1 : putAside,
      onHold: held.word === 'onHold' ? onHold - 1 : onHold,
      tasks: tasks.filter((row) => row !== held)
    }
  }
}

function sameDay(a: Date, b: Date): boolean {
  return a.toDateString() === b.toDateString()
}

function mergedToday(state: OrchestratorState, now: Date): number {
  const ids = new Set<string>()
  for (const event of state.log) {
    const merged =
      event.type === 'task-found-merged' ||
      (event.type === 'task-step-reached' && event.step === 'merged')
    if (merged && sameDay(new Date(event.at), now)) ids.add(event.taskId)
  }
  return state.tasks.filter((task) => task.step === 'merged' && ids.has(task.id)).length
}

export function orchestratorWorking(state: OrchestratorState | undefined): boolean {
  return (state?.tasks ?? []).some(
    (task) => task.status === 'running' && (task.step === 'building' || task.step === 'checking')
  )
}

export function orchestratorRows(
  state: OrchestratorState | undefined,
  works: BuilderWorks,
  now: Date
): OrchestratorRows {
  const tasks = (state?.tasks ?? []).filter((task) => task.step !== 'merged')
  const held = state ? onHoldGoalIds(state) : new Set<string>()
  const plans = (state?.goals ?? []).flatMap(({ id, plan }) =>
    plan.state === 'planned' || held.has(id) ? [] : [PLAN_WORDS[plan.state]]
  )
  const needsYou =
    tasks.filter(
      (task) =>
        !held.has(task.goalId) &&
        (task.status === 'needs-you' ||
          task.status === 'stuck' ||
          (task.status === 'put-aside' && typeof task.putAside === 'object') ||
          (task.status !== 'put-aside' &&
            task.step === 'ready' &&
            (!state || waitsForAccept(state, task))))
    ).length + plans.filter(([word]) => word === 'needsYou').length
  const working =
    tasks.filter((task) => task.status === 'running').length +
    plans.filter(([, glyph]) => glyph === 'running').length
  const badge =
    needsYou > 0
      ? ({ kind: 'needs-you', count: needsYou } as const)
      : working > 0
        ? ({ kind: 'working', count: working } as const)
        : null
  const finished = state ? mergedToday(state, now) : 0
  return { badge, ...ledRows(state ? [{ state, tasks }] : [], works), finished }
}

// Tasks led by another project's orchestrator whose worktree lives in this project.
export function foreignRows(
  orchestrators: readonly OrchestratorState[],
  molyTasks: readonly Task[],
  works: BuilderWorks,
  projectId: string
): LedRows {
  const here = new Set(molyTasks.filter((task) => task.projectId === projectId).map(({ id }) => id))
  return ledRows(
    orchestrators
      .filter((state) => state.projectId !== projectId)
      .map((state) => ({
        state,
        tasks: state.tasks.filter(
          (task) => task.step !== 'merged' && task.molyTaskId !== null && here.has(task.molyTaskId)
        )
      })),
    works
  )
}

// Worktrees an orchestrator task still works in: the sidebar shows them under the task, not apart.
export function claimedTaskIds(orchestrators: readonly OrchestratorState[]): Set<string> {
  return new Set(
    orchestrators.flatMap((state) =>
      state.tasks.flatMap(({ molyTaskId, step }) =>
        molyTaskId === null || step === 'merged' ? [] : [molyTaskId]
      )
    )
  )
}
