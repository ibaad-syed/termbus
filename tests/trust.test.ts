import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Registry } from '../src/core/machines.js'
import { setRunnerForTests } from '../src/core/seats.js'
import { claudeTrustedBy, codexTrustedBy, setClaudeTrust, setCodexTrust, updateJsonAtomically } from '../src/core/trust.js'
import { carryTrust } from '../src/commands/move.js'

const dir = () => mkdtempSync(join(tmpdir(), 'tbt-'))

describe('Claude Code folder trust (~/.claude.json)', () => {
  it('trusted by the folder itself or by a parent, as Claude Code decides', () => {
    const f = join(dir(), '.claude.json')
    writeFileSync(f, JSON.stringify({ projects: { '/Users/a': { hasTrustDialogAccepted: true }, '/Users/a/x': { hasTrustDialogAccepted: false }, '/opt/y': { hasTrustDialogAccepted: true } } }))
    expect(claudeTrustedBy('/Users/a/code/repo', f)).toBe('/Users/a')
    expect(claudeTrustedBy('/opt/y', f)).toBe('/opt/y')
    expect(claudeTrustedBy('/srv/z', f)).toBeNull()
    expect(claudeTrustedBy('/x', join(dir(), 'missing.json'))).toBeNull()
  })

  it('sets only the folder’s own entry and keeps every other key', () => {
    const f = join(dir(), '.claude.json')
    writeFileSync(f, JSON.stringify({ numStartups: 7, oauthAccount: { email: 'x' }, projects: { '/Users/b/r': { allowedTools: ['Bash'], lastSessionId: 's' } } }), { mode: 0o600 })
    expect(setClaudeTrust('/Users/b/r', f)).toBe('set')
    expect(setClaudeTrust('/Users/b/new', f)).toBe('set')
    const j = JSON.parse(readFileSync(f, 'utf8'))
    expect(j.numStartups).toBe(7)
    expect(j.oauthAccount).toEqual({ email: 'x' })
    expect(j.projects['/Users/b/r']).toEqual({ allowedTools: ['Bash'], lastSessionId: 's', hasTrustDialogAccepted: true })
    expect(j.projects['/Users/b/new']).toEqual({ hasTrustDialogAccepted: true })
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(setClaudeTrust('/Users/b/r', f)).toBe('already')
  })

  it('already trusted through a parent: nothing written', () => {
    const f = join(dir(), '.claude.json')
    writeFileSync(f, JSON.stringify({ projects: { '/Users/b': { hasTrustDialogAccepted: true } } }))
    const before = readFileSync(f, 'utf8')
    expect(setClaudeTrust('/Users/b/code/r', f)).toBe('already')
    expect(readFileSync(f, 'utf8')).toBe(before)
  })

  it('atomic: a Claude that writes the file meanwhile is not overwritten — termbus reads again', () => {
    const f = join(dir(), '.claude.json')
    writeFileSync(f, JSON.stringify({ projects: {}, counter: 1 }))
    let calls = 0
    updateJsonAtomically<{ projects: Record<string, unknown>; counter: number }>(f, (j) => {
      calls++
      if (calls === 1) {
        // another process rewrites it between our read and our rename
        writeFileSync(f, JSON.stringify({ projects: {}, counter: 2 }))
        const t = new Date(Date.now() + 5000)
        utimesSync(f, t, t)
      }
      return { ...j, projects: { ...j.projects, '/d': { hasTrustDialogAccepted: true } } }
    })
    expect(calls).toBe(2)
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ projects: { '/d': { hasTrustDialogAccepted: true } }, counter: 2 })
  })
})

describe('Codex folder trust (~/.codex/config.toml)', () => {
  const base = `model = "gpt-6"\n\n[projects."/Users/a"]\ntrust_level = "trusted"\n\n[projects."/Users/a/z"]\ntrust_level = "untrusted"\n# keep me\n\n[mcp_servers.x]\ncommand = "y"\n`

  it('reads trust for the exact folder only: Codex ignores a trusted parent', () => {
    const f = join(dir(), 'config.toml')
    writeFileSync(f, base)
    expect(codexTrustedBy('/Users/a', f)).toBe('/Users/a')
    expect(codexTrustedBy('/Users/a/repo', f)).toBeNull()
    expect(codexTrustedBy('/opt/q', f)).toBeNull()
  })

  it('a minimal edit: appends a table, or sets trust_level inside the existing one; nothing else changes', () => {
    const f = join(dir(), 'config.toml')
    writeFileSync(f, base.replace('[projects."/Users/a"]\ntrust_level = "trusted"\n\n', ''))
    expect(setCodexTrust('/Users/a/z', f)).toBe('set')
    expect(setCodexTrust('/srv/new', f)).toBe('set')
    expect(readFileSync(f, 'utf8')).toBe(
      `model = "gpt-6"\n\n[projects."/Users/a/z"]\ntrust_level = "trusted"\n# keep me\n\n[mcp_servers.x]\ncommand = "y"\n\n[projects."/srv/new"]\ntrust_level = "trusted"\n`,
    )
    expect(setCodexTrust('/srv/new', f)).toBe('already')
  })

  it('a path TOML would need escaping for is skipped, not guessed', () => {
    expect(setCodexTrust('/Users/a/"odd"', join(dir(), 'config.toml'))).toBe('skipped')
  })
})

describe('carried with a moved session', () => {
  const reg: Registry = { v: 1, self: { name: 'mini', seat: 'a@mini' }, machines: { laptop: { ssh: 'i@laptop', home: '/Users/i', bin: ['/n', '/c.js'] } } }
  afterEach(() => {
    setRunnerForTests(null)
    process.env.TERMBUS_CLAUDE_JSON = '/nonexistent/termbus-tests/claude.json'
    process.env.TERMBUS_CODEX_CONFIG = '/nonexistent/termbus-tests/codex-config.toml'
  })
  const source = (projects: Record<string, unknown>) => {
    const f = join(dir(), '.claude.json')
    writeFileSync(f, JSON.stringify({ projects }))
    process.env.TERMBUS_CLAUDE_JSON = f
  }

  it('trusted on the source (here via the home folder): the target’s folder is marked, through termbus there', async () => {
    source({ '/Users/aaronclaw': { hasTrustDialogAccepted: true } })
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args[args.length - 1]), { code: 0, stdout: '{}', stderr: '' }))
    const log: string[] = []
    await carryTrust(reg, 'laptop', [{ kind: 'claude', cwd: '/Users/aaronclaw/code/x', dstCwd: '/Users/i/code/x' }], false, (l) => void log.push(l))
    expect(cmds).toEqual([expect.stringMatching(/\/n \/c\.js trust --claude \/Users\/i\/code\/x --json$/)])
    expect(log).toEqual(['  carrying folder trust (trusted on mini via /Users/aaronclaw) → /Users/i/code/x'])
  })

  it('not trusted on the source: nothing is trusted there — Claude will ask', async () => {
    source({})
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args.join(' ')), { code: 0, stdout: '', stderr: '' }))
    const log: string[] = []
    await carryTrust(reg, 'laptop', [{ kind: 'claude', cwd: '/srv/x', dstCwd: '/srv/x' }], false, (l) => void log.push(l))
    expect(cmds).toEqual([])
    expect(log).toEqual(['  folder not trusted on mini: Claude will ask on laptop'])
  })

  it('dry run says it and writes nothing; a failure there is not fatal', async () => {
    source({ '/Users/aaronclaw/code/x': { hasTrustDialogAccepted: true } })
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args.join(' ')), { code: 1, stdout: '', stderr: 'boom' }))
    const log: string[] = []
    await carryTrust(reg, 'laptop', [{ kind: 'claude', cwd: '/Users/aaronclaw/code/x', dstCwd: '/Users/i/code/x' }], true, (l) => void log.push(l))
    expect(log).toEqual(['  carries folder trust (trusted on mini) → /Users/i/code/x'])
    expect(cmds).toEqual([])
    await carryTrust(reg, 'laptop', [{ kind: 'claude', cwd: '/Users/aaronclaw/code/x', dstCwd: '/Users/i/code/x' }], false, (l) => void log.push(l))
    expect(log[log.length - 1]).toMatch(/could not carry folder trust to laptop \(boom\) — the agent will ask there/)
  })

  it('Codex trust is carried the same way', async () => {
    const f = join(dir(), 'config.toml')
    writeFileSync(f, '[projects."/Users/aaronclaw/code/x"]\ntrust_level = "trusted"\n')
    process.env.TERMBUS_CODEX_CONFIG = f
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args[args.length - 1]), { code: 0, stdout: '{}', stderr: '' }))
    await carryTrust(reg, 'laptop', [{ kind: 'codex', cwd: '/Users/aaronclaw/code/x', dstCwd: '/Users/i/code/x' }], false, () => {})
    expect(cmds[0]).toMatch(/trust --codex \/Users\/i\/code\/x --json$/)
  })
})

describe('Codex trust keys on the repository root', () => {
  it('trusting a linked worktree marks the main repo root, which Codex asks about', () => {
    const repo = dir()
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' })
    git('init', '-q')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x')
    const wt = join(repo, '.worktrees', 'b')
    git('worktree', 'add', '-q', '-b', 'b', wt)
    const file = join(dir(), 'config.toml')
    expect(setCodexTrust(wt, file)).toBe('set')
    const real = execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
    expect(readFileSync(file, 'utf8')).toContain(`[projects."${real}"]`)
    expect(codexTrustedBy(wt, file)).toBe(real)
  })
})
