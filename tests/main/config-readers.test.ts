import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listConfigScopes, readConfig } from '../../src/main/config/readers'
import { loadInstalledPlugins, selectActiveInstall } from '../../src/main/config/readers/plugins'
import { maskCommand, maskCommandLine } from '../../src/main/config/readers/mask'
import { shellQuote } from '../../src/main/shell-quote'
import type {
  AiAccount,
  AppState,
  ConfigItem,
  ConfigScope,
  Space,
  ConfigVendor
} from '../../src/shared/types'
import { makeClaudeBase, makeCodexBase, makePlugin } from '../fixtures/config-fixtures'
import { skillMarkdown } from '../fixtures/skills'
import { onMac } from '../fixtures/platform'
import { linkFolder } from '../fixtures/fs'

vi.mock('electron', () => ({ app: { getPath: () => '/unused' } }))

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'moly-config-readers-')))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const skill = (name: string, description: string): string =>
  skillMarkdown(name, description, `Body of ${name}\n`)

const space = (patch: Partial<Space> = {}): Space =>
  ({
    id: 's1',
    name: 'Work',
    configMode: 'shared',
    ownConfigDir: null,
    mcpServerIds: [],
    plugins: { disabled: [], enabled: [] },
    ...patch
  }) as Space

const account = (patch: Partial<AiAccount>): AiAccount => ({
  id: 'a1',
  vendor: 'claude',
  label: 'Pet',
  configDir: join(root, 'acct'),
  email: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  ...patch
})

const stateOf = (patch: Partial<AppState> = {}): AppState =>
  ({ spaces: [], projects: [], aiAccounts: [], mcpServers: [], ...patch }) as AppState

const readWith = (
  claudeBase: string,
  state: AppState,
  scope: ConfigScope,
  vendor: ConfigVendor,
  codexBase = join(root, 'codex-base')
): Promise<ConfigItem[]> => {
  vi.stubEnv('MOLY_CLAUDE_BASE', claudeBase)
  vi.stubEnv('MOLY_CODEX_BASE', codexBase)
  vi.stubEnv('MOLY_REAL_HOME', join(root, 'home'))
  return readConfig(state, scope, vendor)
}

const base: ConfigScope = { kind: 'base' }
const find = (items: ConfigItem[], kind: ConfigItem['kind'], name: string): ConfigItem => {
  const hit = items.find((item) => item.kind === kind && item.name === name)
  if (!hit) throw new Error(`no ${kind} ${name} in ${items.map((i) => `${i.kind}:${i.name}`)}`)
  return hit
}

describe('readConfig', () => {
  it('account scope lists its own instructions, skills, settings rules and hooks without secrets or writes', async () => {
    const claude = makeClaudeBase(root, { claudeMd: 'Base only' })
    const configDir = makeClaudeBase(join(root, 'account'), {
      claudeMd: '# Account rules',
      skills: { personal: skill('personal', 'Account skill') },
      settings: {
        permissions: { allow: ['Read', 'Bash(npm test)'], deny: ['Read(.env)'] },
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
        env: { PRIVATE_VALUE: 'account-secret' },
        apiKeyHelper: 'echo account-secret',
        nested: { password: 'account-secret' }
      }
    })
    const before = readdirSync(configDir, { recursive: true }).map(String).sort()
    const settingsBefore = readFileSync(join(configDir, 'settings.json'), 'utf8')
    const scope: ConfigScope = { kind: 'account', accountId: 'a1' }
    const state = stateOf({ aiAccounts: [account({ configDir })] })
    const items = await readWith(claude, state, scope, 'claude')

    expect(find(items, 'claudemd', 'CLAUDE.md').detail).toBe('# Account rules')
    expect(find(items, 'skill', 'personal').description).toBe('Account skill')
    expect(JSON.parse(find(items, 'setting', 'permissions').detail)).toEqual({
      allow: ['Read', 'Bash(npm test)'],
      deny: ['Read(.env)']
    })
    expect(find(items, 'hook', 'SessionEnd').detail).toBe('command: echo done')
    expect(find(items, 'setting', 'env').detail).toContain('PRIVATE_VALUE":"***')
    expect(find(items, 'setting', 'apiKeyHelper').detail).toBe('"***"')
    expect(find(items, 'setting', 'nested').detail).toBe('{"password":"***"}')
    expect(JSON.stringify(items)).not.toContain('account-secret')
    expect(JSON.stringify(items)).not.toContain('Base only')
    expect(items.every((item) => item.path.startsWith(configDir) && item.scope === scope)).toBe(
      true
    )
    expect(await readWith(claude, state, scope, 'codex')).toEqual([])
    expect(readFileSync(join(configDir, 'settings.json'), 'utf8')).toBe(settingsBefore)
    expect(readdirSync(configDir, { recursive: true }).map(String).sort()).toEqual(before)
  })

  it('account scope excludes linked Base folders while listing its own instructions and settings', async () => {
    const claude = makeClaudeBase(root, { skills: { shared: skill('shared', 'Base skill') } })
    makePlugin(claude, { id: 'shared@mkt', skills: { inner: skill('inner', 'Plugin skill') } })
    const configDir = join(root, 'account')
    mkdirSync(configDir)
    for (const name of ['skills', 'agents', 'commands', 'plugins']) {
      await linkFolder(join(claude, name), join(configDir, name))
    }
    writeFileSync(join(configDir, 'CLAUDE.md'), 'Account instructions')
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ model: 'account-model' }))
    const items = await readWith(
      claude,
      stateOf({ aiAccounts: [account({ configDir })] }),
      { kind: 'account', accountId: 'a1' },
      'claude'
    )

    expect(items).toHaveLength(2)
    expect(find(items, 'claudemd', 'CLAUDE.md').detail).toBe('Account instructions')
    expect(find(items, 'setting', 'model').detail).toBe('"account-model"')
    expect(items.some((item) => ['skill', 'agent', 'command', 'plugin'].includes(item.kind))).toBe(
      false
    )
  })

  it.runIf(onMac)(
    'account scope lists its own agents and nested commands without following scanned links',
    async () => {
      const claude = makeClaudeBase(root)
      const configDir = makeClaudeBase(join(root, 'account'))
      writeFileSync(join(configDir, 'agents', 'reviewer.md'), skill('reviewer', 'Reviews changes'))
      mkdirSync(join(configDir, 'agents', 'team'), { recursive: true })
      writeFileSync(join(configDir, 'agents', 'team', 'planner.md'), 'Plan changes')
      writeFileSync(
        join(configDir, 'agents', 'team', 'review.md'),
        skill('named-reviewer', 'Reviews plans')
      )
      mkdirSync(join(configDir, 'commands', 'team'), { recursive: true })
      writeFileSync(
        join(configDir, 'commands', 'team', 'check.md'),
        skillMarkdown('ignored', 'Check changes', 'Run checks')
      )
      symlinkSync(join(claude, 'agents', 'reviewer.md'), join(configDir, 'agents', 'linked.md'))
      symlinkSync('..', join(configDir, 'commands', 'loop'))
      mkdirSync(join(configDir, 'commands', 'node_modules'), { recursive: true })
      writeFileSync(join(configDir, 'commands', 'node_modules', 'hidden.md'), 'Hidden')
      const items = await readWith(
        claude,
        stateOf({ aiAccounts: [account({ configDir })] }),
        { kind: 'account', accountId: 'a1' },
        'claude'
      )

      expect(items.filter((item) => ['agent', 'command'].includes(item.kind))).toEqual([
        expect.objectContaining({
          kind: 'agent',
          name: 'reviewer',
          description: 'Reviews changes',
          detail: 'Body of reviewer\n',
          path: join(configDir, 'agents', 'reviewer.md')
        }),
        expect.objectContaining({ kind: 'agent', name: 'team:planner', detail: 'Plan changes' }),
        expect.objectContaining({
          kind: 'agent',
          name: 'named-reviewer',
          description: 'Reviews plans'
        }),
        expect.objectContaining({ kind: 'command', name: 'deploy', detail: 'work command' }),
        expect.objectContaining({
          kind: 'command',
          name: 'team:check',
          description: 'Check changes',
          detail: 'Run checks'
        })
      ])
      expect(new Set(items.map((item) => item.id)).size).toBe(items.length)
    }
  )

  it('account scope reports malformed settings while still listing its instruction file', async () => {
    const configDir = makeClaudeBase(join(root, 'account'), { claudeMd: 'Account instructions' })
    writeFileSync(join(configDir, 'settings.json'), '{"token":"account-secret"')
    const items = await readWith(
      join(root, 'base'),
      stateOf({ aiAccounts: [account({ configDir })] }),
      { kind: 'account', accountId: 'a1' },
      'claude'
    )
    expect(find(items, 'claudemd', 'CLAUDE.md').detail).toBe('Account instructions')
    expect(find(items, 'setting', 'settings.json').error).toBeDefined()
    expect(JSON.stringify(items)).not.toContain('account-secret')
  })

  it('reads skills, hooks, settings and CLAUDE.md of a Claude set', async () => {
    const claude = makeClaudeBase(root, {
      skills: { review: skill('review', 'Reviews code') },
      settings: {
        model: 'opus',
        hooks: {
          SessionEnd: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo bye' }] }]
        },
        enabledPlugins: {}
      },
      claudeMd: '# Rules\n'
    })
    const items = await readWith(claude, stateOf(), base, 'claude')

    expect(find(items, 'skill', 'review').description).toBe('Reviews code')
    expect(find(items, 'hook', 'SessionEnd').detail).toContain('echo bye')
    expect(find(items, 'setting', 'model').detail).toBe('"opus"')
    expect(items.filter((i) => i.kind === 'setting').map((i) => i.name)).toEqual(['model'])
    expect(find(items, 'claudemd', 'CLAUDE.md').detail).toContain('# Rules')
  })

  it('RF5 plugin items carry inner skills, hooks and MCP of the user-scope install', async () => {
    const claude = makeClaudeBase(root, { settings: { enabledPlugins: { 'p@mkt': true } } })
    const installPath = makePlugin(claude, {
      id: 'p@mkt',
      skills: { inner: skill('inner', 'Inner skill') },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
      mcp: { tool: { command: 'node', args: ['server.js'] } },
      otherInstalls: [
        { scope: 'project', projectPath: '/elsewhere', installPath: join(root, 'other') }
      ]
    })
    const items = await readWith(claude, stateOf(), base, 'claude')

    const plugin = find(items, 'plugin', 'p@mkt')
    expect(plugin.enabled).toBe(true)
    expect(plugin.path).toBe(installPath)
    expect(find(items, 'skill', 'inner').pluginId).toBe('p@mkt')
    expect(find(items, 'hook', 'Stop').pluginId).toBe('p@mkt')
    expect(find(items, 'mcp', 'tool').pluginId).toBe('p@mkt')
  })

  it('RF5 a plugin installed only for another project is not listed', async () => {
    const claude = makeClaudeBase(root)
    makePlugin(claude, {
      id: 'q@mkt',
      installs: [{ scope: 'project', projectPath: '/elsewhere', installPath: join(root, 'x') }]
    })
    const items = await readWith(claude, stateOf(), base, 'claude')
    expect(items.filter((i) => i.kind === 'plugin')).toEqual([])
  })

  it('RF5 the space overlay disables a plugin enabled in the set', async () => {
    const claude = makeClaudeBase(root, { settings: { enabledPlugins: { 'p@mkt': true } } })
    makePlugin(claude, { id: 'p@mkt' })
    const shared = space({ plugins: { disabled: ['p@mkt'], enabled: [] } })
    const items = await readWith(
      claude,
      stateOf({ spaces: [shared] }),
      { kind: 'space', spaceId: 's1' },
      'claude'
    )
    expect(find(items, 'plugin', 'p@mkt').enabled).toBe(false)
  })

  it('RF5 account scope reads <configDir>/.claude.json, not <home>/.claude.json', async () => {
    const claude = makeClaudeBase(root)
    mkdirSync(join(root, 'home'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.claude.json'),
      JSON.stringify({ mcpServers: { homeOnly: { command: 'home' } } })
    )
    mkdirSync(join(root, 'acct'), { recursive: true })
    writeFileSync(
      join(root, 'acct', '.claude.json'),
      JSON.stringify({ mcpServers: { acctOnly: { command: 'acct' } } })
    )
    const items = await readWith(
      claude,
      stateOf({ aiAccounts: [account({})] }),
      { kind: 'account', accountId: 'a1' },
      'claude'
    )
    expect(items.map((i) => i.name)).toEqual(['acctOnly'])
  })

  it('base scope reads the MCP servers of <home>/.claude.json', async () => {
    const claude = makeClaudeBase(root)
    mkdirSync(join(root, 'home'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.claude.json'),
      JSON.stringify({ mcpServers: { homeOnly: { command: 'home' } } })
    )
    const items = await readWith(claude, stateOf(), base, 'claude')
    expect(find(items, 'mcp', 'homeOnly').path).toBe(join(root, 'home', '.claude.json'))
  })

  it('RF1 MCP env/header values, settings env and apiKeyHelper are masked', async () => {
    const claude = makeClaudeBase(root, {
      settings: {
        env: { ANTHROPIC_AUTH_TOKEN: 'ghp_fixture' },
        apiKeyHelper: 'echo ghp_fixture',
        nested: { clientSecret: 'ghp_fixture' }
      }
    })
    mkdirSync(join(root, 'home'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.claude.json'),
      JSON.stringify({
        mcpServers: {
          gh: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'ghp_fixture' } },
          web: { type: 'http', url: 'https://x.test', headers: { Authorization: 'ghp_fixture' } }
        }
      })
    )
    const items = await readWith(claude, stateOf(), base, 'claude')

    expect(find(items, 'mcp', 'gh').detail).toContain('GITHUB_TOKEN=***')
    expect(find(items, 'mcp', 'web').detail).toContain('Authorization: ***')
    expect(find(items, 'setting', 'env').detail).toContain('ANTHROPIC_AUTH_TOKEN')
    expect(find(items, 'setting', 'apiKeyHelper').detail).toBe('"***"')
    expect(JSON.stringify(items)).not.toContain('ghp_fixture')
  })

  it('codex: skills and AGENTS.md; account config.toml MCP with http headers masked', async () => {
    const codex = makeCodexBase(root, {
      skills: { fmt: skill('fmt', 'Formats') },
      agentsMd: '# Agents\n'
    })
    mkdirSync(join(root, 'acct'), { recursive: true })
    writeFileSync(
      join(root, 'acct', 'config.toml'),
      [
        '[mcp_servers.docs]',
        'url = "https://docs.test"',
        '[mcp_servers.docs.http_headers]',
        'X-Api-Key = "ghp_fixture"',
        '[mcp_servers.local]',
        'command = "node"',
        '[mcp_servers.local.env]',
        'TOKEN = "ghp_fixture"'
      ].join('\n')
    )
    const claudeBase = join(root, 'claude-base')
    const set = await readWith(claudeBase, stateOf(), base, 'codex', codex)
    expect(find(set, 'skill', 'fmt').description).toBe('Formats')
    expect(find(set, 'agentsmd', 'AGENTS.md').detail).toContain('# Agents')

    const acct = await readWith(
      claudeBase,
      stateOf({ aiAccounts: [account({ vendor: 'codex' })] }),
      { kind: 'account', accountId: 'a1' },
      'codex',
      codex
    )
    expect(find(acct, 'mcp', 'docs').detail).toContain('X-Api-Key: ***')
    expect(find(acct, 'mcp', 'local').detail).toContain('TOKEN=***')
    expect(JSON.stringify(acct)).not.toContain('ghp_fixture')
  })

  it('an own-mode space reads its set; a shared space reads base plus the servers it switches on', async () => {
    const claude = makeClaudeBase(root, { skills: { fromBase: skill('fromBase', 'b') } })
    const ownDir = join(root, 'own')
    mkdirSync(join(ownDir, 'claude', 'skills', 'mine'), { recursive: true })
    writeFileSync(join(ownDir, 'claude', 'skills', 'mine', 'SKILL.md'), skill('mine', 'm'))
    const servers: AppState['mcpServers'] = [
      {
        id: 'm1',
        name: 'Linear',
        transport: 'http',
        url: 'https://linear.test',
        headerName: 'Authorization',
        headerSecretRef: 'molylab:s'
      }
    ]
    const own = space({ id: 'own', configMode: 'own', ownConfigDir: ownDir, mcpServerIds: ['m1'] })
    const shared = space({ id: 'sh', mcpServerIds: ['m1'] })
    const unused = space({ id: 'none' })
    const state = stateOf({ spaces: [own, shared, unused], mcpServers: servers })

    const ownItems = await readWith(claude, state, { kind: 'space', spaceId: 'own' }, 'claude')
    expect(ownItems.map((i) => i.name).sort()).toEqual(['Linear', 'mine'])

    const sharedItems = await readWith(claude, state, { kind: 'space', spaceId: 'sh' }, 'codex')
    const linear = find(sharedItems, 'mcp', 'Linear')
    expect(linear.path).toBe('molylab:mcp/m1')
    expect(linear.detail).toContain('Authorization: Stored in Keychain')
    const unusedItems = await readWith(claude, state, { kind: 'space', spaceId: 'none' }, 'codex')
    expect(unusedItems.filter(({ kind }) => kind === 'mcp')).toEqual([])

    const sharedClaude = await readWith(claude, state, { kind: 'space', spaceId: 'sh' }, 'claude')
    expect(sharedClaude.map((i) => i.name).sort()).toEqual(['Linear', 'fromBase'])
  })

  it('project scope reads repo skills, hooks, MCP and the vendor instruction file', async () => {
    const repo = join(root, 'repo')
    mkdirSync(join(repo, '.claude', 'skills', 'local'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'skills', 'local', 'SKILL.md'), skill('local', 'l'))
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'lint' }] }] } })
    )
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { pj: { command: 'x' } } }))
    writeFileSync(join(repo, 'CLAUDE.md'), '# repo\n')
    writeFileSync(join(repo, 'AGENTS.md'), '# agents\n')
    const state = stateOf({
      projects: [{ id: 'p1', repoPath: repo } as AppState['projects'][number]]
    })
    const scope: ConfigScope = { kind: 'project', projectId: 'p1' }

    const claude = await readWith(join(root, 'cb'), state, scope, 'claude')
    expect(claude.map((i) => `${i.kind}:${i.name}`).sort()).toEqual([
      'claudemd:CLAUDE.md',
      'hook:PreToolUse',
      'mcp:pj',
      'skill:local'
    ])
    const codex = await readWith(join(root, 'cb'), state, scope, 'codex')
    expect(codex.map((i) => `${i.kind}:${i.name}`)).toEqual(['agentsmd:AGENTS.md'])
  })

  it.runIf(onMac)(
    'RF2 symlink loops in skills and a plugin cache do not hang the reader',
    async () => {
      const claude = makeClaudeBase(root, { skills: { real: skill('real', 'r') } })
      symlinkSync('..', join(claude, 'skills', 'loop'))
      const installPath = makePlugin(claude, {
        id: 'p@mkt',
        skills: { inner: skill('inner', 'i') }
      })
      symlinkSync('.', join(installPath, 'self'))
      symlinkSync('..', join(installPath, 'skills', 'up'))

      const started = Date.now()
      const items = await readWith(claude, stateOf(), base, 'claude')

      expect(Date.now() - started).toBeLessThan(1000)
      const ids = items.map((i) => i.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(
        items
          .filter((i) => i.kind === 'skill')
          .map((i) => i.name)
          .sort()
      ).toEqual(['inner', 'real'])
    }
  )

  it('RF3 malformed settings.json and a 5 MiB installed_plugins.json yield error items; the skills still list', async () => {
    const claude = makeClaudeBase(root, { skills: { ok: skill('ok', 'fine') } })
    writeFileSync(join(claude, 'settings.json'), '{ "env": { "KEY": "ghp_fixture" ')
    mkdirSync(join(claude, 'plugins'), { recursive: true })
    writeFileSync(join(claude, 'plugins', 'installed_plugins.json'), 'x'.repeat(5 * 1024 * 1024))

    const items = await readWith(claude, stateOf(), base, 'claude')

    expect(find(items, 'skill', 'ok').error).toBeUndefined()
    const errors = items.filter((i) => i.error !== undefined)
    expect(errors.map((i) => i.name).sort()).toEqual(['installed_plugins.json', 'settings.json'])
    expect(JSON.stringify(errors)).not.toContain('ghp_fixture')
  })
})

describe('readConfig scans and masking', () => {
  it.each(['account', 'plugin'] as const)(
    'masks hook commands and URLs in %s previews without changing their source',
    async (source) => {
      const hooks = {
        SessionEnd: [
          {
            hooks: [
              { type: 'command', command: 'hook --api-key qa-fixture-secret --mode fast' },
              {
                type: 'command',
                command:
                  'API_TOKEN="qa-fixture-secret with spaces" hook --password=\'qa-fixture-secret more\''
              },
              { type: 'http', url: 'https://hooks.test/?token=qa-fixture-secret&mode=fast' }
            ]
          }
        ]
      }
      const claude = makeClaudeBase(root)
      let scope: ConfigScope
      let state: AppState
      let path: string
      if (source === 'account') {
        const acct = account({})
        state = stateOf({ aiAccounts: [acct] })
        scope = { kind: 'account', accountId: acct.id }
        mkdirSync(acct.configDir, { recursive: true })
        path = join(acct.configDir, 'settings.json')
      } else {
        state = stateOf()
        scope = base
        path = join(makePlugin(claude, { id: 'p@mkt', hooks }), 'hooks', 'hooks.json')
      }
      writeFileSync(path, JSON.stringify({ hooks }))
      const before = readFileSync(path, 'utf8')

      const items = await readWith(claude, state, scope, 'claude')
      expect(JSON.stringify(items).includes('qa-fixture-secret')).toBe(false)
      expect(items.filter((item) => item.kind === 'hook').map((item) => item.detail)).toEqual([
        'command: hook --api-key *** --mode fast',
        'command: API_TOKEN=*** hook --password=***',
        'http: https://hooks.test/?token=***&mode=fast'
      ])
      expect(readFileSync(path, 'utf8')).toBe(before)
    }
  )

  it('masks shell commands and env nested in settings arrays', async () => {
    const claude = makeClaudeBase(root, {
      settings: {
        previews: [
          { command: 'hook --api-key qa-fixture-secret', env: { CUSTOM: 'qa-fixture-secret' } }
        ]
      }
    })
    const items = await readWith(claude, stateOf(), base, 'claude')
    expect(JSON.stringify(items).includes('qa-fixture-secret')).toBe(false)
    expect(JSON.parse(find(items, 'setting', 'previews').detail)).toEqual([
      { command: 'hook --api-key ***', env: { CUSTOM: '***' } }
    ])
  })

  it.each(['claude', 'space'] as const)('masks %s MCP command previews', async (source) => {
    const claude = makeClaudeBase(root)
    const command = 'sh'
    const args = [
      '-c',
      'API_KEY=qa-fixture-secret hook --token "qa-fixture-secret more" --mode fast'
    ]
    let state: AppState
    let scope: ConfigScope = { kind: 'account', accountId: 'a1' }
    mkdirSync(join(root, 'acct'), { recursive: true })
    if (source === 'space') {
      const shared = space({ mcpServerIds: ['cli', 'web'] })
      state = stateOf({
        spaces: [shared],
        mcpServers: [
          { id: 'cli', name: 'cli', transport: 'stdio', command, args },
          {
            id: 'web',
            name: 'web',
            transport: 'http',
            url: 'https://x.test?token=qa-fixture-secret'
          }
        ]
      })
      scope = { kind: 'space', spaceId: shared.id }
    } else {
      state = stateOf({ aiAccounts: [account({})] })
      writeFileSync(
        join(root, 'acct', '.claude.json'),
        JSON.stringify({ mcpServers: { cli: { command, args } } })
      )
    }
    const items = await readWith(claude, state, scope, 'claude')
    expect(JSON.stringify(items).includes('qa-fixture-secret')).toBe(false)
    expect(find(items, 'mcp', 'cli').detail).toBe('sh -c API_KEY=*** hook --token *** --mode fast')
  })

  it('masks shell commands in account command definitions', async () => {
    const configDir = makeClaudeBase(root)
    writeFileSync(
      join(configDir, 'commands', 'deploy.md'),
      'Run hook --api-key qa-fixture-secret\n'
    )
    const items = await readWith(
      configDir,
      stateOf({ aiAccounts: [account({ configDir })] }),
      { kind: 'account', accountId: 'a1' },
      'claude'
    )
    expect(JSON.stringify(items).includes('qa-fixture-secret')).toBe(false)
    expect(find(items, 'command', 'deploy').detail).toBe('Run hook --api-key ***\n')
  })

  it.each([
    [
      'hook --api-key \\\n  qaCredentialValue42 --mode fast',
      'hook --api-key \\\n  *** --mode fast'
    ],
    [
      'hook --token \\\r\n  \\\r\n  "qaCredentialValue42 more" --mode fast',
      'hook --token \\\r\n  \\\r\n  *** --mode fast'
    ],
    [
      `curl -s -d '{"password":"hunter2","token":"abc123xyz","mode":"fast"}' https://x.test`,
      `curl -s -d '{"password":"***","token":"***","mode":"fast"}' https://x.test`
    ],
    [
      String.raw`curl -d '{"api_key": "abc\"xyz", "clientSecret":"one\\two", "mode":"fast"}'`,
      `curl -d '{"api_key": "***", "clientSecret":"***", "mode":"fast"}'`
    ],
    [
      `curl -d '{"password":123456,"token":null,"secret":false,"mode":1}'`,
      `curl -d '{"password":"***","token":"***","secret":"***","mode":1}'`
    ],
    ['curl -u user:pass https://x.test', 'curl -u user:*** https://x.test'],
    ['curl -u "user:pass word" --silent', 'curl -u "user:***" --silent'],
    ["curl -u 'user:pass:word' --silent", "curl -u 'user:***' --silent"],
    [
      'curl https://x.test/?key=one&sig=two&auth=three&mode=fast',
      'curl https://x.test/?key=***&sig=***&auth=***&mode=fast'
    ],
    [
      `npm config set //registry.npmjs.org/:_authToken ${'npm_' + 'a'.repeat(36)} --location project`,
      'npm config set //registry.npmjs.org/:_authToken *** --location project'
    ],
    ['hook Bearer x --mode fast', 'hook Bearer *** --mode fast'],
    ['hook "bEaReR abc123xyz" --mode fast', 'hook "bEaReR ***" --mode fast'],
    [
      [
        'hook ',
        ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
        '.',
        ['eyJz', 'dWIiOiJmaXh0dXJlIn0'].join(''),
        '.',
        'c2lnbmF0dXJl',
        ' --mode fast'
      ].join(''),
      'hook *** --mode fast'
    ],
    ['curl "https://x/?access_token=abc"', 'curl "https://x/?access_token=***"'],
    ["curl 'https://x/?apikey=abc' --silent", "curl 'https://x/?apikey=***' --silent"],
    ['curl "https://x/?access-token=abc" --silent', 'curl "https://x/?access-token=***" --silent']
  ])('masks additional hook secret syntax case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    [
      'curl -d "user=a&password=hunter2" https://x.test',
      'curl -d "user=a&password=***" https://x.test'
    ],
    [
      "curl 'localhost:3000/api?token=abc' --silent",
      "curl 'localhost:3000/api?token=***' --silent"
    ],
    ['curl "x.test/api?api_key=abc&mode=1"', 'curl "x.test/api?api_key=***&mode=1"'],
    [
      String.raw`curl -d "{\"password\":\"hunter2\",\"token\":\"abc\"}" https://x.test`,
      String.raw`curl -d "{\"password\":\"***\",\"token\":\"***\"}" https://x.test`
    ]
  ])('masks secrets in form bodies and inline JSON case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  const credential = ['qa', 'Credential', '42'].join('')
  const userPair = ['user', credential].join(':')
  it.each([
    [`TOKEN='first-part'${credential} hook`, 'TOKEN=*** hook'],
    [`hook --token="first-part"${credential}`, 'hook --token=***'],
    [`curl "x.test/api?sig=${credential}"`, 'curl "x.test/api?sig=***"'],
    [`curl x.test/api?key=${credential}&mode=1`, 'curl x.test/api?key=***&mode=1'],
    [`curl 'localhost:3000/api?key=${credential}'`, "curl 'localhost:3000/api?key=***'"],
    [`curl x.test/api?auth=${credential}`, 'curl x.test/api?auth=***'],
    [`curl --user ${userPair} https://x.test`, 'curl --user user:*** https://x.test'],
    [`curl -u${userPair} https://x.test`, 'curl -uuser:*** https://x.test'],
    [
      `npm config set //registry.npmjs.org/:_authToken ${credential}`,
      'npm config set //registry.npmjs.org/:_authToken ***'
    ],
    [`hook BEARER "${credential}"`, 'hook BEARER ***'],
    [`hook Bearer\\\n ${credential}`, 'hook Bearer\\\n ***'],
    [`curl -d '{"password":{"a":"${credential}"}}'`, `curl -d '{"password":"***"}'`],
    [`curl -d '{"password":["a","${credential}"]}'`, `curl -d '{"password":"***"}'`]
  ])('masks the whole value of a secret shell word case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it('masks a curl user given as separate argv entries', () => {
    expect(maskCommandLine(['curl', '-u', userPair, 'https://x.test'])).toBe(
      'curl -u user:*** https://x.test'
    )
  })

  const jwt = [['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''), 'eyJzdWIiOiJ4In0', 'c2ln'].join('.')
  it.each([
    [
      `curl --header="Authorization: Basic ${credential}" x.test`,
      "curl '--header=Authorization: ***' x.test"
    ],
    [`curl -H 'Authorization:Basic ${credential}' x.test`, "curl -H 'Authorization:***' x.test"],
    [`curl -H 'X-Api-Key:a ${credential}' x.test`, "curl -H 'X-Api-Key:***' x.test"],
    [`hook "--password=a ${credential}"`, 'hook "--password=***"'],
    [`env "TOKEN=a ${credential}" hook`, 'env "TOKEN=***" hook'],
    [`curl "x.test/p?a=1#token=${credential}"`, 'curl "x.test/p?a=1#token=***"'],
    [`curl x.test/cb#access_token=${credential}`, 'curl x.test/cb#access_token=***'],
    [`hook x-${jwt}`, 'hook x-***'],
    [
      String.raw`echo '{\"password\":{\"a\":\"${credential}\"},\"mode\":1}'`,
      String.raw`echo '{\"password\":\"***\",\"mode\":1}'`
    ]
  ])('masks the whole secret value inside one shell word case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    [['run', `--header=Authorization: Basic ${credential}`], 'run --header=Authorization: ***'],
    [['run', `--token=a ${credential}`], 'run --token=***'],
    [
      ['git', '-c', `http.extraHeader=Authorization: Basic ${credential}`, 'fetch'],
      'git -c http.extraHeader=Authorization: *** fetch'
    ]
  ])('masks a secret argv entry that holds a space case %#', (words, expected) => {
    expect(maskCommandLine(words)).toBe(expected)
  })

  it.each([
    [`TOKEN=a\\\n${credential} hook`, 'TOKEN=*** hook'],
    [`curl x.test/api?token=\\\n${credential}`, 'curl x.test/api?token=***'],
    [`hook --tok\\\nen ${credential}`, 'hook --tok\\\nen ***'],
    [`hook --token first\\\n${credential} --mode fast`, 'hook --token *** --mode fast'],
    [`hook --token\\\n${credential}`, 'hook ***'],
    [`hook Bearer\\\n${credential}`, 'hook ***'],
    ['hook --mo\\\nde fast', 'hook --mo\\\nde fast']
  ])('reads backslash-newline inside a word as one word case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it('hides a nested script deeper than the nesting cap whole', () => {
    const levels = [`hook --token ${credential}`]
    while (levels.length < 7) levels.push(`sh -c ${shellQuote(levels.at(-1) ?? '')}`)
    expect(levels.map((command) => maskCommand(command).includes(credential))).toEqual(
      levels.map(() => false)
    )
    expect(maskCommand(levels[3] ?? '')).toContain('hook --token ***')
    expect(maskCommand(levels[4] ?? '')).not.toContain('hook')
  })

  it.each([
    [`curl -d '{"password":"${credential}' next`, `curl -d '{"password":"***"' next`],
    [`curl -d '{"password": "a ${credential}'`, `curl -d '{"password": "***"'`],
    [String.raw`echo '{\"password\":\"${credential}'`, String.raw`echo '{\"password\":\"***\"'`]
  ])('hides an unterminated JSON string to the end of the word case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    'run --max-tokens 100 --mode fast',
    'run --tokens-per-minute 5 --mode fast',
    'run --token-file /etc/x --mode fast',
    'run --token-type jwt --mode fast',
    'TOKEN_FILE=/etc/x run',
    'docker login --password-stdin -u me',
    `curl -d '{"max_tokens":100}' x.test`,
    'run --hotkey ctrl --mode fast',
    'git -c credential.helper=store clone x.test'
  ])('keeps an ordinary command readable: %s', (command) => {
    expect(maskCommand(command)).toBe(command)
  })

  it.each([
    'echo bearer bad news',
    'echo "bearer of bad news"',
    `curl -d '{"note":"bearer bad news"}' x.test`
  ])('keeps prose after a lowercase bearer readable: %s', (command) => {
    expect(maskCommand(command)).toBe(command)
  })

  const lowercaseToken = 'abcdefghijkl'
  it.each([
    [`echo bearer ${credential}`, 'echo bearer ***'],
    [`echo bearer ${lowercaseToken}`, 'echo bearer ***'],
    [`echo "bearer ${lowercaseToken}"`, 'echo "bearer ***"']
  ])('still hides a token after a lowercase bearer case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    ...['auth', 'authorization', 'passwd', 'pwd', 'credentials'].map((key) => [
      `echo '{"${key}":"${credential}"}'`,
      `echo '{"${key}":"***"}'`
    ]),
    [
      String.raw`curl -d '{"pass\u0077ord":"${credential}"}'`,
      String.raw`curl -d '{"pass\u0077ord":"***"}'`
    ],
    [`curl 'x.test/?%74oken=${credential}'`, `curl 'x.test/?%74oken=***'`],
    [`curl -d 'mode=1&pass%77ord=${credential}'`, `curl -d 'mode=1&pass%77ord=***'`],
    [`curl -d 'key=${credential}'`, `curl -d 'key=***'`],
    [`PRIVATE_KEY=${credential} run`, 'PRIVATE_KEY=*** run'],
    [`API_KEYS=${credential} run`, 'API_KEYS=*** run'],
    [`ACCESS_TOKENS=${credential} run`, 'ACCESS_TOKENS=*** run'],
    [`run --api-keys ${credential}`, 'run --api-keys ***'],
    [`curl 'x.test/?tokens=${credential}'`, `curl 'x.test/?tokens=***'`],
    [`curl -d '{"apiKeys":["${credential}"]}'`, `curl -d '{"apiKeys":"***"}'`],
    [
      `npm config set //registry.npmjs.org/:_auth=${credential}`,
      'npm config set //registry.npmjs.org/:_auth=***'
    ]
  ])('masks a value named by the shared secret-name list case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    [`git clone https://${credential}@github.com/x/y`, 'git clone https://***@github.com/x/y'],
    [`curl -sSu ${userPair} x.test`, 'curl -sSu user:*** x.test'],
    [`curl -vu ${userPair} x.test`, 'curl -vu user:*** x.test'],
    [
      `npm config set //registry.npmjs.org/:_password=${credential}`,
      'npm config set //registry.npmjs.org/:_password=***'
    ],
    [
      `printf 'registry=x\\n//r/:_authToken=${credential}\\n' > .npmrc`,
      `printf 'registry=x\\n//r/:_authToken=***\\n' > .npmrc`
    ]
  ])('masks a common credential shape case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    [`curl -d {"password":"${credential}"} x.test`, 'curl -d {password:***} x.test'],
    [
      `curl -d {"mode":1,"token":"${credential}","a":2} x.test`,
      'curl -d {mode:1,token:***,a:2} x.test'
    ],
    [`curl -d [{"secret":${credential}}] x.test`, 'curl -d [{secret:***}] x.test'],
    [`curl -d {"password":"abc,${credential}"} x.test`, 'curl -d {password:***} x.test'],
    [`curl -d {"x/token":"${credential}"} x.test`, 'curl -d {x/token:***} x.test'],
    [`curl --data={"password":"${credential}"} x.test`, 'curl --data={password:***} x.test'],
    ['curl -d {"mode":"fast"} x.test', 'curl -d {"mode":"fast"} x.test']
  ])('masks an unquoted bare JSON body case %#', (command, expected) => {
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    [
      ['curl', '-d', '{"password":', `"${credential}"}`, 'x.test'],
      'curl -d {"password": *** x.test'
    ],
    [
      ['curl', '-d', '{"password":"two', `${credential}"}`, 'x.test'],
      'curl -d {"password":"***" *** x.test'
    ],
    [
      ['curl', '-d', '{"mode":1,', '"token":', `"${credential}",`, '"a":2}', 'x.test'],
      'curl -d {"mode":1, *** *** *** x.test'
    ],
    [['curl', '-d', '{"mode":', 'fast'], 'curl -d {"mode": ***'],
    [
      ['curl', '-d', '{', '"password":', `"${credential}"`, '}', 'x.test'],
      'curl -d { *** *** *** x.test'
    ],
    [
      ['curl', '-d', ' {"password":', `"${credential}"}`, 'x.test'],
      'curl -d  {"password": *** x.test'
    ],
    [['curl', '--data={"password":', `"${credential}"}`], 'curl --data={"password": ***']
  ])('hides argv entries after an unclosed JSON opener case %#', (words, expected) => {
    expect(maskCommandLine(words)).toBe(expected)
  })

  it('masks a user pair after grouped short flags in an argv entry', () => {
    expect(maskCommandLine(['curl', '-sSu', userPair, 'x.test'])).toBe('curl -sSu user:*** x.test')
  })

  it('preserves npm lifecycle variables', () => {
    const command = 'npm_config_loglevel=silent npm install && echo $npm_package_version'
    expect(maskCommand(command)).toBe(command)
  })

  it.each([
    ['hook --token=qa-fixture-secret --port 80', 'hook --token=*** --port 80'],
    ['hook --ApiKey "qa-fixture-secret more" --port 80', 'hook --ApiKey *** --port 80'],
    ["hook --password 'qa-fixture-secret more'; next", 'hook --password ***; next'],
    ['hook --secret qa-fixture-secret\\ more && next', 'hook --secret *** && next'],
    ['hook --token "qa-fixture-secret\\"more" | next', 'hook --token *** | next'],
    ['hook --token "qa-fixture-secret', 'hook --token ***'],
    [
      'API_KEY=qa-fixture-secret hook\nTOKEN=qa-fixture-secret next',
      'API_KEY=*** hook\nTOKEN=*** next'
    ],
    ['hook --mode fast --port=80', 'hook --mode fast --port=80'],
    [
      'hook -H "Authorization: Bearer qa-fixture-secret" -H "Content-Type: application/json" https://x.test',
      'hook -H "Authorization: ***" -H "Content-Type: application/json" https://x.test'
    ],
    [
      "hook -H 'Authorization: Basic qa-fixture-secret' -H 'X-Api-Key: qa-fixture-secret' --mode fast",
      "hook -H 'Authorization: ***' -H 'X-Api-Key: ***' --mode fast"
    ],
    [
      'hook --header "x-auth-token:qa-fixture-secret" --header "X-Secret-Header: qa-fixture-secret more"',
      'hook --header "x-auth-token:***" --header "X-Secret-Header: ***"'
    ],
    [
      'curl https://user:qa-fixture-secret@host.test/path?mode=fast --mode fast',
      'curl https://user:***@host.test/path?mode=fast --mode fast'
    ],
    [
      'psql postgres://admin:qa-fixture-secret@db.test:5432/app https://host.test:8443/a@b',
      'psql postgres://admin:***@db.test:5432/app https://host.test:8443/a@b'
    ]
  ])('masks command syntax case %#', (command, expected) => {
    expect(maskCommand(command).includes('qa-fixture-secret')).toBe(false)
    expect(maskCommand(command)).toBe(expected)
  })

  it.each([
    'sk-qafixture123',
    'sk-ant-api03-qafixture123',
    'ghp_qafixture123',
    'gho_qafixture123',
    'ghu_qafixture123',
    'ghs_qafixture123',
    'ghr_qafixture123',
    'github_pat_11QAFIXTURE_qafixture123',
    'xoxb-1234-qafixture123',
    'xoxp-1234-qafixture123',
    'lin_api_qafixture123',
    'lin_oauth_qafixture123',
    'xai-qafixture123',
    'AKIAQAFIXTURE1234567'
  ])('masks the well-known token shape %s anywhere in a command', (token) => {
    expect(maskCommand(`hook ${token} --mode fast "Bearer ${token}"`)).toBe(
      'hook *** --mode fast "Bearer ***"'
    )
  })

  it('handles long unbroken command names', () => {
    const command = '-a'.repeat(100000)
    expect(maskCommand(command)).toBe(command)
  })

  it('scans token-shaped text in linear time', () => {
    const timed = (command: string): number => {
      const start = performance.now()
      maskCommand(command)
      return performance.now() - start
    }
    const fragment = ['ey', 'J-'].join('')
    const smallCommand = fragment.repeat(40000)
    const largeCommand = fragment.repeat(400000)
    // Each pair runs back to back, so load from parallel test workers slows both sizes alike. A
    // tenfold input measures about 17 times slower when the scan is linear, about 170 if quadratic.
    let ratio = Infinity
    for (let run = 0; run < 7; run++) {
      const small = Math.max(timed(smallCommand), 1)
      ratio = Math.min(ratio, timed(largeCommand) / small)
    }
    expect(ratio).toBeLessThan(50)
  })

  it('lists only skills/<name>/SKILL.md and turns an unreadable skill folder into an error item', async () => {
    const claude = makeClaudeBase(root, { skills: { ok: skill('ok', 'fine') } })
    mkdirSync(join(claude, 'skills', 'ok', 'templates', 'nested'), { recursive: true })
    writeFileSync(join(claude, 'skills', 'ok', 'templates', 'nested', 'SKILL.md'), skill('x', 'x'))
    writeFileSync(join(claude, 'skills', 'SKILL.md'), skill('top', 't'))
    mkdirSync(join(claude, 'skills', 'locked'))
    writeFileSync(join(claude, 'skills', 'locked', 'SKILL.md'), skill('locked', 'l'))
    chmodSync(join(claude, 'skills', 'locked'), 0o000)
    try {
      const items = await readWith(claude, stateOf(), base, 'claude')
      const skills = items.filter((i) => i.kind === 'skill')
      expect(skills.map((i) => i.name).sort()).toEqual(['locked', 'ok'])
      expect(find(items, 'skill', 'locked').error).toBeDefined()
      expect(find(items, 'skill', 'ok').error).toBeUndefined()
    } finally {
      chmodSync(join(claude, 'skills', 'locked'), 0o700)
    }
  })

  it('RF1 secrets in MCP urls and command lines show ***', async () => {
    const claude = makeClaudeBase(root)
    mkdirSync(join(root, 'home'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.claude.json'),
      JSON.stringify({
        mcpServers: {
          web: { url: 'https://x.test/mcp?api_key=ghp_fixture&mode=fast' },
          cli: {
            command: 'srv',
            args: ['--api-key', 'ghp_fixture', '--token=ghp_fixture', '--port', '80']
          }
        }
      })
    )
    const items = await readWith(claude, stateOf(), base, 'claude')
    expect(find(items, 'mcp', 'web').detail).toBe('https://x.test/mcp?api_key=***&mode=fast')
    expect(find(items, 'mcp', 'cli').detail).toBe('srv --api-key *** --token=*** --port 80')
  })

  it('reads the MCP servers of a .claude.json larger than 4 MiB', async () => {
    const claude = makeClaudeBase(root)
    mkdirSync(join(root, 'home'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.claude.json'),
      JSON.stringify({
        history: 'x'.repeat(5 * 1024 * 1024),
        mcpServers: { big: { command: 'b' } }
      })
    )
    const items = await readWith(claude, stateOf(), base, 'claude')
    expect(find(items, 'mcp', 'big').error).toBeUndefined()
  })

  it('Codex base also reads ~/.agents/skills of the real home', async () => {
    const codex = makeCodexBase(root, {})
    mkdirSync(join(root, 'home', '.agents', 'skills', 'shared'), { recursive: true })
    writeFileSync(
      join(root, 'home', '.agents', 'skills', 'shared', 'SKILL.md'),
      skill('shared', 's')
    )
    const items = await readWith(join(root, 'cb'), stateOf(), base, 'codex', codex)
    expect(find(items, 'skill', 'shared').path).toBe(
      join(root, 'home', '.agents', 'skills', 'shared', 'SKILL.md')
    )
  })
})

describe('listConfigScopes', () => {
  it('lists base, spaces, Claude and Codex accounts and projects; only base and own-mode spaces take copies', () => {
    const own = space({ id: 'o', name: 'Own', configMode: 'own', ownConfigDir: '/x' })
    const shared = space({ id: 'sh', name: 'Shared' })
    const state = stateOf({
      spaces: [own, shared],
      aiAccounts: [
        account({}),
        account({ id: 'a2', vendor: 'grok', label: 'Grok' }),
        account({ id: 'a3', vendor: 'codex', label: 'Codex' })
      ],
      projects: [{ id: 'p1', name: 'Repo' } as AppState['projects'][number]]
    })
    expect(listConfigScopes(state).map((s) => [s.scope.kind, s.label])).toEqual([
      ['base', 'All spaces'],
      ['space', 'Own'],
      ['space', 'Shared'],
      ['account', 'Pet'],
      ['account', 'Codex'],
      ['project', 'Repo']
    ])
  })
})

describe('plugin registry', () => {
  it('selectActiveInstall takes the user-scope install unless a project install matches the cwd', () => {
    const user = { scope: 'user' as const, installPath: '/u' }
    const project = { scope: 'project' as const, installPath: '/p', projectPath: '/repo' }
    expect(selectActiveInstall([project, user], null)).toBe(user)
    expect(selectActiveInstall([project, user], '/repo')).toBe(project)
    expect(selectActiveInstall([project], null)).toBeNull()
  })

  it('loadInstalledPlugins gives {} for a missing registry', async () => {
    expect(await loadInstalledPlugins(join(root, 'nowhere'))).toEqual({ plugins: {}, error: null })
  })
})

it('hides agent staging folders from skill and definition readers', async () => {
  const claude = makeClaudeBase(root, {
    skills: { ok: skill('ok', 'Visible'), '.molylab-staging-alpha-123': skill('alpha', 'Staged') }
  })
  const staged = join(claude, 'agents', '.molylab-staging-alpha-123')
  mkdirSync(staged, { recursive: true })
  writeFileSync(join(staged, 'hidden.md'), skill('hidden', 'Staged'))
  const items = await readWith(claude, stateOf({}), base, 'claude')
  expect(items.filter((item) => item.kind === 'skill').map((item) => item.name)).toEqual(['ok'])
  expect(items.some((item) => item.path.includes('.molylab-staging-'))).toBe(false)
})
