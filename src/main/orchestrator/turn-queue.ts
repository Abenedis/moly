import { KeyedQueue } from '../keyed-queue'

const LONG_TURN_MINUTES = 2

// The only names a job may be logged under, so no title, path or prompt reaches the log.
export type TurnJob =
  | 'accept'
  | 'accept-or-wait'
  | 'assign-pull-fix'
  | 'brief-builder'
  | 'cancel-goal'
  | 'change-plan'
  | 'close-unchanged'
  | 'connection-back'
  | 'delete-aside-tasks'
  | 'delete-goal'
  | 'delete-task'
  | 'finish-setup'
  | 'follow-pulls'
  | 'hand-over-session'
  | 'hand-over-task'
  | 'hold-goals'
  | 'hold-plan'
  | 'merge-pull'
  | 'move-goal'
  | 'open-chat'
  | 'plan-again'
  | 'plan-goals'
  | 'planner-ended'
  | 'pull-fix-ended'
  | 'put-aside'
  | 'reconcile-tasks'
  | 'record-full-run'
  | 'resolve-stop'
  | 'resume-goals'
  | 'resume-task'
  | 'retry-stuck'
  | 'retry-task'
  | 'run-all-tests'
  | 'send-back-unchanged'
  | 'send-pulls'
  | 'settle-merge-batch'
  | 'settle-plan-checks'
  | 'stall-watch'
  | 'start-plan-check'
  | 'start-queued'
  | 'submit-plan'
  | 'undo-merge'

export type InTurn = <T>(job: TurnJob, projectId: string, work: () => Promise<T>) => Promise<T>

interface Sending {
  pending: number
  checks: Map<string, () => void>
}

// A send keeps its repository's turn but takes no task slot on the machine.
export class TurnQueue {
  private readonly machine = new KeyedQueue()
  private readonly byRepository = new KeyedQueue()
  private readonly sending = new Map<string, Sending>()
  private readonly repositories = new Map<string, string>()

  constructor(
    private readonly log: (line: string) => void,
    private readonly readRepository: (projectId: string) => Promise<string>
  ) {}

  async run<T>(job: TurnJob, projectId: string, work: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> => this.runJob(job, projectId, work)
    const turn = await this.machine.run('turn', async () => {
      if (job !== 'send-pulls' && !this.sending.size) return { result: await run() }

      const repo = await this.repository(projectId)
      if (job !== 'send-pulls' && !this.sending.has(repo)) return { result: await run() }

      // Release the machine now. Only the caller waits for the repository's result.
      this.repositories.set(projectId, repo)
      return { result: this.inRepository(repo, job, run) }
    })
    return turn.result
  }

  // Later jobs keep their order even if the send ends during another project's turn.
  private inRepository<T>(repo: string, job: TurnJob, run: () => Promise<T>): Promise<T> {
    const sending = this.sending.get(repo) ?? { pending: 0, checks: new Map<string, () => void>() }
    sending.pending++
    this.sending.set(repo, sending)
    return this.byRepository.run(repo, async () => {
      try {
        if (job === 'send-pulls') return await run()
        return await this.machine.run('turn', run)
      } finally {
        sending.pending--
        if (sending.pending === 0) {
          this.sending.delete(repo)
          if (!this.sending.size) this.repositories.clear()
          for (const check of sending.checks.values()) check()
        }
      }
    })
  }

  // Resolve linked worktrees once while sends overlap. A later send may find a different checkout.
  private async repository(projectId: string): Promise<string> {
    const known = this.repositories.get(projectId)
    if (known) return known
    const repo = await this.readRepository(projectId)
    if (this.sending.size) this.repositories.set(projectId, repo)
    return repo
  }

  async deferUntilSent(projectId: string, check: () => void): Promise<boolean> {
    if (!this.sending.size) return false
    const sending = this.sending.get(await this.repository(projectId))
    if (!sending) return false
    sending.checks.set(projectId, check)
    return true
  }

  private async runJob<T>(job: TurnJob, projectId: string, work: () => Promise<T>): Promise<T> {
    const longTurnTimer = setTimeout(
      () =>
        this.log(
          `Orchestrator job ${job} of project ${projectId} has held the turn for ${LONG_TURN_MINUTES} minutes`
        ),
      LONG_TURN_MINUTES * 60_000
    )
    try {
      return await work()
    } finally {
      clearTimeout(longTurnTimer)
    }
  }

  // Resolves once the jobs asked for so far have ended.
  async settled(): Promise<void> {
    await this.machine.drain()
    await this.byRepository.drain()
  }
}
