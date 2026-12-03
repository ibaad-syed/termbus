import { describe, expect, it } from 'vitest'
import {
  finishedNotice,
  insideHome,
  parseExtraFlags,
  screenTail,
  spawnArgv,
  spawnLine,
  watchStep,
  worktreeDir,
} from '../src/core/spawn-task.js'

const MSG = '[termbus-msg v=1 from=mini:w1.t2.p1 kind=claude id=abc123] fix the bug'

describe('spawnArgv', () => {
  it('puts the task before the flags, so a many-valued flag cannot swallow it', () => {
    expect(spawnArgv('claude', MSG, ['--add-dir', '/a', '/b'], 'id-1')).toEqual(['claude', MSG, '--add-dir', '/a', '/b', '--session-id', 'id-1'])
  })

  it('gives codex no session id flag', () => {
    expect(spawnArgv('codex', MSG, [], null)).toEqual(['codex', MSG])
  })

  it('refuses a first message without its envelope (it could parse as a flag or command)', () => {
    expect(() => spawnArgv('claude', '--dangerously-skip-permissions', [], null)).toThrow()
  })

  it('quotes everything in the shell line', () => {
    expect(spawnLine('/Users/me/my repo', ['claude', "it's $(rm -rf ~)"])).toBe(`cd '/Users/me/my repo' && claude 'it'\\''s $(rm -rf ~)'`)
  })
})

describe('parseExtraFlags', () => {
  it('splits extra flags; no flags by default', () => {
    expect(parseExtraFlags('claude', undefined)).toEqual([])
    expect(parseExtraFlags('claude', ' --model  opus --dangerously-skip-permissions ')).toEqual(['--model', 'opus', '--dangerously-skip-permissions'])
  })

  it('refuses flags that would not start an interactive session with the task', () => {
    for (const f of ['-p', '--print', '--resume', '-c', '--session-id=x']) expect(() => parseExtraFlags('claude', `--model opus ${f}`)).toThrow(/not allowed/)
    expect(() => parseExtraFlags('codex', '--model o3 exec')).toThrow(/not allowed/)
  })

  it('must start with a flag', () => {
    expect(() => parseExtraFlags('claude', 'hello --model opus')).toThrow(/must start with a flag/)
  })
})

describe('paths', () => {
  it('puts a worktree under .worktrees with / turned into -', () => {
    expect(worktreeDir('/Users/me/repo', 'feat/spawn')).toBe('/Users/me/repo/.worktrees/feat-spawn')
  })

  it('knows inside home from a sibling with the same prefix', () => {
    expect(insideHome('/Users/me/code', '/Users/me')).toBe(true)
    expect(insideHome('/Users/me', '/Users/me')).toBe(true)
    expect(insideHome('/Users/meow/code', '/Users/me')).toBe(false)
  })
})

describe('watchStep', () => {
  const start = { sawBusy: false, idleCount: 0, startedMs: 0 }

  it('is done after busy, then idle twice', () => {
    let st = watchStep(start, 'busy', 1000)
    st = watchStep(st, 'idle', 2000)
    expect(st.done).toBe(false)
    st = watchStep(st, 'idle', 3000)
    expect(st.done).toBe(true)
  })

  it('does not call a session that has not started working finished, until the grace time', () => {
    let st = watchStep(start, 'idle', 1000)
    st = watchStep(st, 'idle', 2000)
    expect(st.done).toBe(false)
    st = watchStep(st, 'idle', 25_000)
    expect(st.done).toBe(true)
  })

  it('a prompt counts as working, not idle', () => {
    const st = watchStep(watchStep(start, 'awaiting-input', 1000), 'idle', 2000)
    expect(st.sawBusy).toBe(true)
    expect(st.idleCount).toBe(1)
  })
})

describe('notice', () => {
  it('names the worker, its session and the last screen lines', () => {
    const n = finishedNotice({ label: 'laptop:w1.t7.p1', kind: 'claude', sessionId: 's-1', cwd: '/Users/me/r', event: 'idle', tail: 'done: 3 files' })
    expect(n).toContain('laptop:w1.t7.p1 (session s-1) in /Users/me/r finished its turn and is idle')
    expect(n).toContain('done: 3 files')
  })

  it('keeps the tail short and drops rule lines', () => {
    const screen = `a\n${'─'.repeat(40)}\n\nb\n` + 'x'.repeat(3000)
    const t = screenTail(screen, 15, 100)
    expect(t.length).toBe(100)
    expect(screenTail('a\n──────────────────\nb')).toBe('a\nb')
  })
})
