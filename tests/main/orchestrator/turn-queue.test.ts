import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TurnQueue } from '../../../src/main/orchestrator/turn-queue'

const MINUTE_MS = 60_000

function held(): { work: () => Promise<void>; finish: () => void } {
  let finish = (): void => {}
  const ended = new Promise<void>((resolve) => (finish = resolve))
  return { work: () => ended, finish }
}

describe('the orchestrator turn queue', () => {
  let lines: string[]
  let turns: TurnQueue

  beforeEach(() => {
    vi.useFakeTimers()
    lines = []
    turns = new TurnQueue(
      (line) => lines.push(line),
      async (id) => (id === 'shared' ? 'project-1' : id)
    )
  })

  afterEach(() => vi.useRealTimers())

  it("keeps work on the sending repository in order without taking another project's turn", async () => {
    const github = held()
    const undo = vi.fn(async () => {})
    const move = vi.fn(async () => {})
    const drained = vi.fn()
    const sending = turns.run('send-pulls', 'project-1', github.work)
    const waiting = turns.run('undo-merge', 'shared', undo)
    const moving = turns.run('move-goal', 'project-2', move)
    const settled = turns.settled().then(drained)
    await vi.advanceTimersByTimeAsync(0)
    expect(move).toHaveBeenCalledOnce()
    expect(undo).not.toHaveBeenCalled()
    expect(drained).not.toHaveBeenCalled()
    github.finish()
    await Promise.all([sending, waiting, moving, settled])
    expect(undo).toHaveBeenCalledOnce()
    expect(drained).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the order of starts across projects', async () => {
    const order: string[] = []
    const ids = ['one', 'one', 'two']
    await Promise.all(ids.map((id) => turns.run('start-queued', id, async () => order.push(id))))
    expect(order).toEqual(ids)
  })

  it('keeps the order of jobs waiting on a send that ends during another turn', async () => {
    const github = held()
    const other = held()
    const order: string[] = []
    const jobs = [
      turns.run('send-pulls', 'project-1', github.work),
      turns.run('move-goal', 'project-1', async () => order.push('move')),
      turns.run('start-queued', 'project-2', other.work),
      turns.run('hold-goals', 'project-1', async () => order.push('hold'))
    ]
    await vi.advanceTimersByTimeAsync(0)
    github.finish()
    await vi.advanceTimersByTimeAsync(0)
    other.finish()
    await Promise.all(jobs)
    expect(order).toEqual(['move', 'hold'])
  })

  it('admits only one start at a time across projects during a send', async () => {
    const github = held()
    const first = held()
    const start = vi.fn(async () => {})
    const sending = turns.run('send-pulls', 'project-3', github.work)
    const running = turns.run('start-queued', 'project-1', first.work)
    const waiting = turns.run('start-queued', 'project-2', start)
    await vi.advanceTimersByTimeAsync(0)
    expect(start).not.toHaveBeenCalled()
    first.finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(start).toHaveBeenCalledOnce()
    github.finish()
    await Promise.all([running, waiting, sending])
  })

  it('logs a job that holds the turn for 2 minutes, once', async () => {
    const job = held()
    const done = turns.run('start-queued', 'project-1', job.work)
    await vi.advanceTimersByTimeAsync(2 * MINUTE_MS - 1)
    expect(lines).toEqual([])
    await vi.advanceTimersByTimeAsync(20 * MINUTE_MS)
    expect(lines).toEqual([
      'Orchestrator job start-queued of project project-1 has held the turn for 2 minutes'
    ])
    job.finish()
    await done
  })

  it('counts only the time a job holds the turn, not its wait for it', async () => {
    const first = held()
    const second = held()
    const done = [
      turns.run('accept', 'project-1', first.work),
      turns.run('start-queued', 'project-2', second.work)
    ]
    await vi.advanceTimersByTimeAsync(1.5 * MINUTE_MS)
    first.finish()
    await vi.advanceTimersByTimeAsync(1.5 * MINUTE_MS)
    second.finish()
    await Promise.all(done)
    expect(lines).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('goes on after a job fails, and leaves no timer behind', async () => {
    const failed = turns.run('accept', 'project-1', () => Promise.reject(new Error('refused')))
    const next = turns.run('accept', 'project-1', () => Promise.resolve('accepted'))
    await expect(failed).rejects.toThrow('refused')
    await expect(next).resolves.toBe('accepted')
    expect(vi.getTimerCount()).toBe(0)
  })
})
