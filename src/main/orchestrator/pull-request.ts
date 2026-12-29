import { z } from 'zod'
import { t } from '../../renderer/src/strings/t'
import { branchTip, git, gitFailureReason, originUrl } from '../git'
import { ghFailureLine } from '../pull-requests/parse'
import type { CliCommand } from '../agents/cli-command'
import { runGh } from '../pull-requests/reader'
import { isGithubRemote } from '../../shared/github-remote'
import { hasGhToken } from '../tickets/github'
import { splitLines } from '../../shared/lines'

// Git and gh for a task that goes into main through a pull request; reading the pull requests'
// checks and remarks is the pull request watcher's.

const stateSchema = z.object({ state: z.enum(['OPEN', 'MERGED', 'CLOSED']) })
export type PullState = z.infer<typeof stateSchema>['state']

const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      id: z.int(),
      name: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string() }).nullable(),
      output: z.object({
        title: z.string().nullable(),
        summary: z.string().nullable(),
        text: z.string().nullable()
      })
    })
  )
})

const FAILED = new Set(['failure', 'timed_out'])

// gh in the project folder, as the space's GitHub account.
export interface PullRequestGh {
  open(o: {
    branch: string
    target: string
    title: string
    body: string
  }): Promise<{ number: number; url: string }>
  // Merges only while the pull request's head is still the commit Moly pushed.
  merge(number: number, head: string): Promise<void>
  state(number: number): Promise<PullState>
  // What GitHub tells of the checks that failed on a commit: their names, output and, for GitHub
  // Actions, their logs.
  failures(head: string): Promise<string>
}

// A task goes through a pull request only where the project's origin is on GitHub and the space has
// a GitHub account for gh (and gh is installed); anywhere else Moly merges it on this Mac.
export function opensPulls(f: { origin: string | null; ghToken: boolean }): boolean {
  return f.origin !== null && isGithubRemote(f.origin) && f.ghToken
}

export async function projectGh(
  repoPath: string,
  env: NodeJS.ProcessEnv,
  findGh: () => Promise<CliCommand | null>,
  run: typeof runGh = runGh
): Promise<PullRequestGh | null> {
  if (!opensPulls({ origin: await originUrl(repoPath, env), ghToken: hasGhToken(env) })) return null
  const gh = await findGh()
  if (gh === null) return null
  const ghRun = async (args: string[]): Promise<string> => {
    try {
      return await run(gh, args, { cwd: repoPath, env })
    } catch (error) {
      throw new Error(t('orchestrator.pull.ghFailed', { reason: ghFailureLine(error) }), {
        cause: error
      })
    }
  }
  return {
    open: async ({ branch, target, title, body }) => {
      const out = await ghRun([
        'pr',
        'create',
        '--base',
        target,
        '--head',
        branch,
        '--title',
        title,
        '--body',
        body
      ])
      const url = splitLines(out.trim()).at(-1)?.trim() ?? ''
      const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1])
      if (!Number.isInteger(number) || number <= 0)
        throw new Error(t('orchestrator.pull.unreadable', { output: out.trim() }))
      return { number, url }
    },
    merge: async (number, head) => {
      await ghRun(['pr', 'merge', String(number), '--merge', '--match-head-commit', head])
    },
    state: async (number) => {
      const out = await ghRun(['pr', 'view', String(number), '--json', 'state'])
      try {
        return stateSchema.parse(JSON.parse(out)).state
      } catch {
        throw new Error(t('orchestrator.pull.unreadable', { output: out.trim() }))
      }
    },
    failures: async (head) => {
      // gh fills {owner} and {repo} in from the repository it runs in.
      const out = await ghRun([
        'api',
        `repos/{owner}/{repo}/commits/${head}/check-runs?per_page=100`
      ])
      let runs: z.infer<typeof checkRunsSchema>['check_runs']
      try {
        runs = checkRunsSchema.parse(JSON.parse(out)).check_runs
      } catch {
        throw new Error(t('orchestrator.pull.unreadable', { output: out.slice(0, 200) }))
      }
      const parts: string[] = []
      for (const run of runs.filter(({ conclusion }) => FAILED.has(conclusion ?? ''))) {
        const { title, summary, text } = run.output
        parts.push(run.name, title ?? '', summary ?? '', text ?? '')
        // A log GitHub no longer keeps only leaves less to trace the failure by; the author is
        // asked when it cannot be traced.
        if (run.app?.slug === 'github-actions')
          parts.push(
            await ghRun(['api', `repos/{owner}/{repo}/actions/jobs/${run.id}/logs`]).catch(() => '')
          )
      }
      return parts.join('\n')
    }
  }
}

// The branch's commit; refuses a branch that is gone, as git takes a push of no commit for a deletion.
export async function tipToPush(
  repoPath: string,
  branch: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const tip = await branchTip(repoPath, branch, env)
  if (!tip) throw new Error(t('cleanup.branchMissing', { branch }))
  return tip
}

// Pushes the branch's commit now and gives it back, so what GitHub checks is known.
export async function pushBranch(
  repoPath: string,
  branch: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const tip = await tipToPush(repoPath, branch, env)
  await pushCommit(repoPath, tip, branch, env)
  return tip
}

// Puts the commit on GitHub as the branch, which must not be there already on another commit.
export async function pushCommit(
  repoPath: string,
  commit: string,
  branch: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  try {
    await git(repoPath, ['push', 'origin', `${commit}:refs/heads/${branch}`], env)
  } catch (error) {
    throw new Error(
      t('orchestrator.pull.pushFailed', { branch, reason: gitFailureReason(error) }),
      {
        cause: error
      }
    )
  }
}

// Brings the project's target branch up to what GitHub merged, only ever forward, so tasks built
// on it next have it. Gives back GitHub's target as fetched, null when it could not be, and why the
// branch could not catch up, null once it did.
export async function catchUpTarget(
  repoPath: string,
  target: string,
  env: NodeJS.ProcessEnv
): Promise<{ fetched: string | null; behind: string | null }> {
  let fetched: string | null = null
  try {
    fetched = await fetchTarget(repoPath, target, env)
    const current = (await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], env)).trim()
    // A fetch into a branch that is not checked out moves it only forward.
    await git(
      repoPath,
      current === target
        ? ['merge', '--ff-only', fetched]
        : ['fetch', '.', `${fetched}:refs/heads/${target}`],
      env
    )
    return { fetched, behind: null }
  } catch (error) {
    return { fetched, behind: gitFailureReason(error) }
  }
}

// The target as GitHub has it now, which is what a pull request into it merges into.
export async function fetchTarget(
  repoPath: string,
  target: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const fetched = `refs/remotes/origin/${target}`
  await git(repoPath, ['fetch', 'origin', `+refs/heads/${target}:${fetched}`], env)
  return fetched
}
