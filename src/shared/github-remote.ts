const SCP_LIKE = /^(?:[^@/:]+@)?github\.com:([^\s]+)$/i

function githubPath(remote: string): string | null {
  const scp = SCP_LIKE.exec(remote)
  if (scp) return scp[1] ?? null
  const url = URL.parse(remote)
  if (url === null) return null
  const host = url.hostname.toLowerCase()
  if (host === 'github.com' && ['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) {
    return url.pathname
  }
  if (host === 'ssh.github.com' && url.protocol === 'ssh:') {
    return url.pathname
  }
  return null
}

export function githubRepo(remote: string): string | null {
  const [owner, repo, ...extra] = (githubPath(remote) ?? '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .split('/')
  return owner && repo && extra.length === 0 ? `${owner}/${repo}` : null
}

// A remote must identify one repository, not a path inside it.
export function isGithubRemote(remote: string): boolean {
  return githubRepo(remote) !== null
}
