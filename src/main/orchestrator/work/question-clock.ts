import { messageOf } from '../../../shared/errors'
import { fastModeEnd } from '../../../shared/orchestrator/fast-mode'
import { dueQuestions, nextDeadline, timeoutEvent } from '../../../shared/orchestrator/questions'
import type { OrchestratorQuestion } from '../../../shared/orchestrator/state'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { MAX_TIMER_MS } from '../../deadline'
import { findTask } from '../views'
import type { WorkDeps } from './deps'
import { builderBinding } from './builder-lookup'
import { stamp } from './time'

export interface QuestionClockHost {
  isDisposed(): boolean
  endFastMode(projectId: string): void
  notice(sessionId: string, text: string): void
}

export class QuestionClock {
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly deps: WorkDeps,
    private readonly host: QuestionClockHost
  ) {}

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  authorAnswered(projectId: string, questionId: string, answer: string): void {
    this.deps.orchestrators.dispatch(projectId, {
      type: 'question-answered',
      questionId,
      answer,
      by: 'author',
      at: stamp()
    })
    this.arm()
  }

  arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.host.isDisposed()) return
    const states = this.deps.orchestrators.all()
    const fastEnds = states.flatMap((state) => {
      const end = fastModeEnd(state.settings.fastMode)
      return end === null || !this.deps.orchestrators.canAct(state.projectId)
        ? []
        : [{ projectId: state.projectId, end }]
    })
    const deadlines = [nextDeadline(states)?.getTime(), ...fastEnds.map(({ end }) => end)]
    const soonest = Math.min(...deadlines.filter((one) => one !== undefined))
    if (soonest === Infinity) return
    const wait = Math.min(Math.max(0, soonest - Date.now()), MAX_TIMER_MS)
    this.timer = setTimeout(() => {
      this.timer = null
      for (const { projectId } of fastEnds) this.host.endFastMode(projectId)
      void this.decideDue()
    }, wait)
  }

  async decideDue(): Promise<void> {
    for (;;) {
      const now = new Date()
      const due = this.deps.orchestrators
        .all()
        .flatMap((state) => dueQuestions(state, now).map((question) => ({ state, question })))[0]
      if (!due) break
      const { state, question } = due
      const event = timeoutEvent(
        question,
        tEnglish('orchestrator.question.ownChoice'),
        now.toISOString()
      )
      this.deps.orchestrators.dispatch(state.projectId, event)
      const told =
        question.suggested === null
          ? tEnglish('orchestrator.agent.question.ownChoice', { question: question.text })
          : tEnglish('orchestrator.agent.question.decided', {
              question: question.text,
              answer: question.suggested
            })
      const builder = await this.deliver(
        state.projectId,
        question,
        question.suggested ?? told,
        told
      )
      if (builder)
        this.host.notice(
          builder.sessionId,
          t('orchestrator.question.decidedNotice', {
            agent: builder.name,
            answer: question.suggested ?? t('orchestrator.question.ownChoice')
          })
        )
    }
    this.arm()
  }

  async deliver(
    projectId: string,
    question: OrchestratorQuestion,
    answer: string,
    otherwise: string
  ): Promise<{ sessionId: string; name: string } | null> {
    const task = findTask(this.deps.orchestrators.get(projectId), question.taskId)
    if (task.status === 'put-aside') return null
    const builder = builderBinding(this.deps, task)
    const session = this.deps.state().sessions.find(({ id }) => id === builder?.sessionId)
    if (!builder || !session) {
      this.deps.report(
        t('orchestrator.continueFailed', {
          title: task.title,
          message: t('orchestrator.builderGone')
        })
      )
      return null
    }
    try {
      await this.deps.sessions.answerQuestion(builder.sessionId, question.id, answer, otherwise)
    } catch (error) {
      this.deps.report(
        t('orchestrator.continueFailed', { title: task.title, message: messageOf(error) })
      )
    }
    return { sessionId: session.id, name: session.name }
  }
}
