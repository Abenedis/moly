import type { Session, SessionSkillFlow, SessionWork, WorkItem } from '../../shared/types'
import { t, tEnglish } from '../../renderer/src/strings/t'

export function describeFlowChange(before: string[], after: string[]): string {
  const added = after.flatMap((skill, index) =>
    before.includes(skill)
      ? []
      : [
          index === 0
            ? tEnglish('work.flow.addedFirst', { skill })
            : tEnglish('work.flow.added', { skill, after: after[index - 1] })
        ]
  )
  const removed = before.filter((skill) => !after.includes(skill))
  const kept = (skills: string[], other: string[]): string =>
    skills.filter((skill) => other.includes(skill)).join('\n')
  return [
    ...added,
    ...(removed.length
      ? [tEnglish('work.flow.removed', { skills: new Intl.ListFormat('en').format(removed) })]
      : []),
    ...(kept(before, after) === kept(after, before) ? [] : [tEnglish('work.flow.reordered')])
  ].join('; ')
}

// A re-check keeps its single step even before its checks start.
export function withBuildingSteps(
  work: SessionWork | undefined,
  skills: string[]
): SessionWork | undefined {
  return (
    work && {
      ...work,
      items: work.items.map((item) =>
        item.state === 'building' && !item.recheck
          ? { ...item, steps: skills.map((skill) => ({ skill, status: 'waiting', findings: 0 })) }
          : item
      )
    }
  )
}

// The session opens no new items; those not done yet keep the flow they run under.
export function turnFlowOff(session: Pick<Session, 'skillFlow' | 'work'>): void {
  if (session.skillFlow && session.work) session.work.flow = session.skillFlow
  delete session.skillFlow
}

export function editFlow(
  flow: SessionSkillFlow,
  work: SessionWork | undefined,
  skills: string[]
): { flow: SessionSkillFlow; work: SessionWork | undefined; line: string | null } {
  if (skills.length === 0 || new Set(skills).size !== skills.length)
    throw new Error(t('work.flow.invalid'))
  const change = describeFlowChange(flow.skills, skills)
  return {
    flow: { ...flow, skills },
    work: withBuildingSteps(work, skills),
    line: change
      ? tEnglish('work.flow.changed', {
          change,
          steps: [...skills, tEnglish('skillFlows.fixesStep')].join(', ')
        })
      : null
  }
}

// A flow for open items that lost theirs, from their own steps. Never fresh: whether the lost flow ran
// its checks apart is unknown, so the builder runs and reports the steps left.
export function restoredFlow(items: WorkItem[]): SessionSkillFlow {
  return {
    name: tEnglish('work.restoredFlow'),
    skills: [...new Set(items.flatMap(({ steps }) => steps.map(({ skill }) => skill)))]
  }
}
