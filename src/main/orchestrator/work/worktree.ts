import { messageOf } from '../../../shared/errors'
import type { Task } from '../../../shared/types'
import { t } from '../../../renderer/src/strings/t'
import type { TaskLock } from '../../agents/session-manager'
import { removeWorktree, removeWorktreeAndBranch } from '../local-merge'

export class WorktreeKept extends Error {}

export async function removeUnchangedWorktree(
  lock: Pick<TaskLock, 'stopAdapters'>,
  o: { repoPath: string; molyTask: Task; env: NodeJS.ProcessEnv; title: string }
): Promise<void> {
  try {
    await lock.stopAdapters()
    await removeWorktree(o.repoPath, o.molyTask.worktreePath, o.env)
  } catch (error) {
    throw new WorktreeKept(
      t('orchestrator.noChangeNotRemoved', { title: o.title, reason: messageOf(error) }),
      { cause: error }
    )
  }
}

export async function removeTask(
  lock: Pick<TaskLock, 'stopAdapters' | 'forget'>,
  o: { repoPath: string; molyTask: Task; tip: string; env: NodeJS.ProcessEnv },
  failed: (message: string) => string
): Promise<void> {
  try {
    await lock.stopAdapters()
    await removeWorktreeAndBranch(o.repoPath, o.molyTask, o.tip, o.env)
    await lock.forget()
  } catch (error) {
    throw new Error(failed(messageOf(error)), { cause: error })
  }
}
