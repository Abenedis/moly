const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'] as const
const LOCAL_HOSTS: readonly string[] = [...LOOPBACK_HOSTS, '0.0.0.0']

export interface DevServerAddress {
  host: (typeof LOOPBACK_HOSTS)[number]
  port: number
}

export function findDevServerUrl(text: string): string | null {
  const candidates =
    text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+[^\s<>"'`]*/gi) ?? []
  for (const candidate of candidates) {
    // Agents wrap links in markdown. A final _ is part of a path, except straight after the port.
    const value = candidate.replace(/(?:[.,;:!?)}\]*~|]|(?<=\/\/[^/]+:\d+\/?)_+)+$/, '')
    try {
      const url = new URL(value)
      if (!LOCAL_HOSTS.includes(url.hostname)) continue
      return value.replace('://0.0.0.0:', '://localhost:')
    } catch {
      continue
    }
  }
  return null
}

// A page on 0.0.0.0 is reached through loopback, so it reads as localhost.
export function devServerAddress(url: string): DevServerAddress | null {
  const parsed = URL.parse(url)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.port === '') return null
  const hostname = parsed.hostname === '0.0.0.0' ? 'localhost' : parsed.hostname
  const host = LOOPBACK_HOSTS.find((loopback) => loopback === hostname)
  return host ? { host, port: Number(parsed.port) } : null
}
