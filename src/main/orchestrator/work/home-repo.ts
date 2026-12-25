import { existsSync } from 'node:fs'
import { byId } from '../../../shared/by-id'
import type { AgentKind, AppState, CreateSessionOptions, Task } from '../../../shared/types'
import { defaultBranchOf } from '../../finish/merge-policy'
import { branchTip, createProjectRepo, findRepoRoot, git, gitFailureReason } from '../../git'
import { readBranchWork } from '../local-merge'
import { nothingToMerge } from '../flow'
import { READY_BRANCH } from '../../../shared/orchestrator/landing'
import { t } from '../../../renderer/src/strings/t'
import { stamp } from './time'
import type { WorkDeps } from './deps'

export class HomeRepo {
  constructor(
    private readonly d: WorkDeps,
    private readonly readyTip: (
      projectId: string,
      cwd: string,
      env: NodeJS.ProcessEnv
    ) => Promise<string>
  ) {}

  async homeSession(
    projectId: string,
    agent: AgentKind,
    options: CreateSessionOptions
  ): Promise<string> {
    const home = this.homeTask(projectId)
    if (home) return (await this.d.sessions.createSession(home.id, agent, options)).session.id
    await this.ensureRepo(projectId)
    const { name } = byId(this.d.state().projects, projectId, 'project')
    const created = await this.d.sessions.createTask(
      { projectId, title: name, agent, orchestratorHome: true },
      options
    )
    return created.session.id
  }

  homeTask(projectId: string): AppState['tasks'][number] | undefined {
    return this.d
      .state()
      .tasks.find((task) => task.projectId === projectId && task.orchestratorHome)
  }

  async catchUpHome(projectId: string): Promise<void> {
    const home = this.homeTask(projectId)
    if (!home) return
    let target = defaultBranchOf(home.baseRef)
    try {
      const env = await this.d.gitEnv(projectId)
      if (await this.readyTip(projectId, home.worktreePath, env)) target = READY_BRANCH
      await git(home.worktreePath, ['merge', '--ff-only', `refs/heads/${target}`], env)
    } catch (error) {
      this.d.report(t('orchestrator.homeBehind', { target, reason: gitFailureReason(error) }))
    }
  }

  async ensureRepo(projectId: string): Promise<void> {
    const project = byId(this.d.state().projects, projectId, 'project')
    const env = await this.d.gitEnv(projectId)
    if ((await findRepoRoot(project.repoPath, env)) !== null) return
    await createProjectRepo(project.repoPath, env)
    this.d.orchestrators.dispatch(projectId, { type: 'repo-initialized', at: stamp() })
  }

  async isEmptyLeftover(projectId: string, molyTask: Task, removing: boolean): Promise<boolean> {
    const { repoPath } = byId(this.d.state().projects, projectId, 'project')
    const env = await this.d.gitEnv(projectId)
    if (!existsSync(molyTask.worktreePath))
      return removing && (await branchTip(repoPath, molyTask.branch, env)) === ''
    const target = [`refs/heads/${defaultBranchOf(molyTask.baseRef)}`]
    const own = await readBranchWork(repoPath, molyTask, target, env)
    const head = (await git(molyTask.worktreePath, ['rev-parse', 'HEAD'], env)).trim()
    return nothingToMerge(own) && head === own.tip
  }
}
