import { expect, it } from 'vitest'
import { githubRepo, isGithubRemote } from '../../src/shared/github-remote'

it.each([
  'https://github.com/owner/repo',
  'https://github.com/owner/repo.git/',
  'https://GitHub.com/owner/repo.git',
  'http://github.com/owner/repo.git',
  'git://github.com/owner/repo.git',
  'ssh://git@github.com/owner/repo.git',
  'ssh://git@ssh.github.com:443/owner/repo.git',
  'ssh://git@ssh.github.com/owner/repo.git',
  'ssh://git@SSH.GITHUB.COM:443/owner/repo',
  'git@github.com:owner/repo.git',
  'github.com:owner/repo'
])('recognizes a repository remote: %s', (remote) => {
  expect(githubRepo(remote)).toBe('owner/repo')
  expect(isGithubRemote(remote)).toBe(true)
})

it.each([
  'https://github.com/owner',
  'https://github.com/owner/.git',
  'https://github.com/owner//repo',
  'https://github.com/owner/repo/issues',
  'https://github.com/owner/repo/tree/main',
  'https://github.com/owner/repo.git/info/refs',
  'https://github.com/owner/repo//extra',
  'ssh://git@github.com/owner/repo/extra',
  'ssh://git@ssh.github.com:443/owner/repo/extra',
  'https://ssh.github.com/owner/repo.git',
  'http://ssh.github.com/owner/repo.git',
  'git://ssh.github.com/owner/repo.git',
  'git@github.com:owner/repo/extra',
  'https://github.com.evil.test/owner/repo',
  'git@gitlab.com:owner/repo.git'
])('rejects a remote that does not identify a GitHub repository: %s', (remote) => {
  expect(githubRepo(remote)).toBeNull()
  expect(isGithubRemote(remote)).toBe(false)
})
