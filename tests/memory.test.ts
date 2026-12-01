import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Registry } from '../src/core/machines.js'
import type { Runner } from '../src/core/remote.js'
import { conflictName, manifestOf, planMerge, type Manifest } from '../src/memory/merge.js'
import { claudeProjectDir, discoverMappings, keySlug, memoryPaths, repoKey, saveMemoryConfig, type MemoryPaths } from '../src/memory/store.js'
import { foldPair, syncMemory, syncWithSeat } from '../src/memory/sync.js'

const st = (hash: string, mtimeMs = 1): Manifest[string] => ({ hash, mtimeMs, size: 1 })
const names = { a: 'laptop', b: 'mini' }
const NOW = new Date('2026-12-01T09:30:00Z')

describe('planMerge', () => {
  it('one-sided changes copy, identical files do nothing', () => {
    const { actions, nextBase } = planMerge({ x: st('1'), y: st('2'), same: st('s') }, { x: st('0'), same: st('s') }, { x: st('0'), y: st('2b') }, names, NOW)
    expect(actions).toEqual([
      { op: 'copy', path: 'x', from: 'a' },
      { op: 'copy', path: 'y', from: 'a' }, // missing on b but changed on a: change wins over delete
    ])
    expect(Object.keys(nextBase).sort()).toEqual(['same', 'x', 'y'])
  })
  it('a delete on one side propagates only when the other side did not change', () => {
    const { actions, nextBase } = planMerge({ gone: st('1') }, {}, { gone: st('1') }, names, NOW)
    expect(actions).toEqual([{ op: 'delete', path: 'gone', on: 'a' }])
    expect(nextBase).toEqual({})
  })
  it('both changed: newer wins and the other is kept as a conflict copy', () => {
    const { actions, nextBase } = planMerge({ 'MEMORY.md': st('A', 100) }, { 'MEMORY.md': st('B', 200) }, { 'MEMORY.md': st('O') }, names, NOW)
    expect(actions).toEqual([{ op: 'conflict', path: 'MEMORY.md', winner: 'b', loserCopy: 'MEMORY.conflict-laptop-20261201093000.md' }])
    expect(nextBase['MEMORY.md'].hash).toBe('B')
    expect(nextBase['MEMORY.conflict-laptop-20261201093000.md'].hash).toBe('A')
  })
  it('first sync with no base: both new and different is a conflict', () => {
    expect(planMerge({ f: st('A', 5) }, { f: st('B', 1) }, {}, names, NOW).actions[0]).toMatchObject({ op: 'conflict', winner: 'a' })
  })
  it('conflict names keep the extension', () => {
    expect(conflictName('dir/notes', 'mini', NOW)).toBe('dir/notes.conflict-mini-20261201093000')
  })
})

describe('project keys', () => {
  it('normalises remotes so the same repo matches everywhere', () => {
    for (const r of ['git@github.com:Ponder-Technologies/Ponder.git', 'https://github.com/ponder-technologies/ponder', 'ssh://git@github.com:22/Ponder-Technologies/Ponder.git', 'https://user@github.com/Ponder-Technologies/Ponder/'])
      expect(repoKey(r)).toBe('github.com/ponder-technologies/ponder')
    expect(repoKey('')).toBeNull()
    expect(keySlug('github.com/org/repo')).toBe('github.com__org__repo')
  })
  it("encodes a cwd the way Claude Code names its project folder", () => {
    expect(claudeProjectDir('/Users/ibrahimibaadsyed/Documents/GitHub/Ponder')).toBe('-Users-ibrahimibaadsyed-Documents-GitHub-Ponder')
    expect(claudeProjectDir('/Users/a/x/.claude/worktrees/y')).toBe('-Users-a-x--claude-worktrees-y')
  })
})

function tmpHome(): MemoryPaths {
  const home = mkdtempSync(join(tmpdir(), 'tb-mem-'))
  return memoryPaths({}, home)
}
const put = (p: string, body: string, mtimeSec?: number) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, body)
  if (mtimeSec) utimesSync(p, mtimeSec, mtimeSec)
}

describe('foldPair (Claude folder ↔ store)', () => {
  it('copies (never moves), then merges both ways with a base', () => {
    const paths = tmpHome()
    const a = join(paths.home, 'claude-mem')
    const b = join(paths.store, 'projects', 'k', 'memory')
    put(join(a, 'MEMORY.md'), 'index', 1000)
    put(join(a, 'fact.md'), 'one', 1000)
    let r = foldPair(paths, { id: 'p', a, b, names: { a: 'laptop', b: 'shared' }, now: NOW })
    expect(r.actions.length).toBe(2)
    expect(readFileSync(join(a, 'fact.md'), 'utf8')).toBe('one') // original still there
    expect(statSync(join(b, 'fact.md')).mtimeMs).toBe(1_000_000) // mtime kept
    // a change in the store reaches Claude's folder; a delete in Claude's folder reaches the store
    put(join(b, 'fact.md'), 'two', 2000)
    r = foldPair(paths, { id: 'p', a, b, names: { a: 'laptop', b: 'shared' }, now: NOW })
    expect(readFileSync(join(a, 'fact.md'), 'utf8')).toBe('two')
    rmSync(join(a, 'MEMORY.md'))
    foldPair(paths, { id: 'p', a, b, names: { a: 'laptop', b: 'shared' }, now: NOW })
    expect(existsSync(join(b, 'MEMORY.md'))).toBe(false)
    expect(readdirSync(join(paths.store, '.trash')).length).toBe(1) // trashed, not destroyed
  })
})

/**
 * Another seat simulated in a second tmp dir: `memory manifest` reads it,
 * rsync copies by the --files-from list, `memory trash` moves to its trash.
 */
function fakeSeat(remoteHome: string, o: { busy?: boolean } = {}): { run: Runner; calls: string[] } {
  const calls: string[] = []
  const remoteStore = join(remoteHome, '.termbus', 'shared')
  const run: Runner = async (file, args, opts) => {
    calls.push([file, ...args].join(' '))
    if (file === 'ssh') {
      const cmd = args[args.length - 1]
      if (cmd.includes('memory lock')) return { code: 0, stdout: JSON.stringify({ ok: !o.busy }), stderr: '' }
      if (cmd.includes('memory unlock')) return { code: 0, stdout: '{}', stderr: '' }
      if (cmd.includes('memory set-base')) {
        const seat = cmd.match(/set-base ([^' ]+)/)![1]
        mkdirSync(join(remoteStore, '.sync'), { recursive: true })
        writeFileSync(join(remoteStore, '.sync', `peer-${seat}.json`), opts!.input!)
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (cmd.includes('memory manifest')) return { code: 0, stdout: JSON.stringify(manifestOf(remoteStore)), stderr: '' }
      if (cmd.includes('memory trash')) {
        for (const rel of JSON.parse(opts!.input!) as string[]) {
          const { renameSync } = await import('node:fs')
          const to = join(remoteHome, 'trash', rel)
          mkdirSync(dirname(to), { recursive: true })
          renameSync(join(remoteStore, rel), to)
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (cmd.startsWith('mkdir -p')) return (mkdirSync(remoteStore, { recursive: true }), { code: 0, stdout: '', stderr: '' })
      return { code: 1, stdout: '', stderr: `unexpected ${cmd}` }
    }
    if (file === 'rsync') {
      const list = readFileSync(args.find((x) => x.startsWith('--files-from='))!.slice(13), 'utf8').trim().split('\n')
      const [from, to] = args.slice(-2).map((x) => x.replace(/^[^/]*:\.termbus\/shared\//, `${remoteStore}/`))
      for (const rel of list) {
        mkdirSync(dirname(join(to, rel)), { recursive: true })
        cpSync(join(from, rel), join(to, rel), { preserveTimestamps: true })
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (file === 'git') return { code: 1, stdout: '', stderr: 'not a repo' }
    return { code: 127, stdout: '', stderr: `no ${file}` }
  }
  return { run, calls }
}

const regFor = (selfSeat: string, otherSeat: string): Registry => ({
  v: 1,
  self: { name: 'laptop', seat: selfSeat },
  machines: { mini: { ssh: 'aaron@mini', home: '/Users/aaron', seat: otherSeat } },
})

describe('syncWithSeat (store ↔ another seat over SSH)', () => {
  it('pushes, pulls, keeps conflict copies on both sides, propagates deletes', async () => {
    const paths = tmpHome()
    const remoteHome = mkdtempSync(join(tmpdir(), 'tb-remote-'))
    const remoteStore = join(remoteHome, '.termbus', 'shared')
    const { run } = fakeSeat(remoteHome)
    const reg = regFor('a@laptop', 'b@mini')
    put(join(paths.store, 'projects/k/memory/mine.md'), 'from laptop', 1000)
    put(join(remoteStore, 'projects/k/memory/theirs.md'), 'from mini', 1000)
    await syncWithSeat(paths, reg, 'mini', run, NOW)
    expect(readFileSync(join(remoteStore, 'projects/k/memory/mine.md'), 'utf8')).toBe('from laptop')
    expect(readFileSync(join(paths.store, 'projects/k/memory/theirs.md'), 'utf8')).toBe('from mini')

    // both edit the same file; mini's edit is newer
    put(join(paths.store, 'projects/k/memory/mine.md'), 'laptop edit', 2000)
    put(join(remoteStore, 'projects/k/memory/mine.md'), 'mini edit', 3000)
    const r = await syncWithSeat(paths, reg, 'mini', run, NOW)
    expect(r.actions).toEqual([{ op: 'conflict', path: 'projects/k/memory/mine.md', winner: 'b', loserCopy: 'projects/k/memory/mine.conflict-laptop-20261201093000.md' }])
    for (const s of [paths.store, remoteStore]) {
      expect(readFileSync(join(s, 'projects/k/memory/mine.md'), 'utf8')).toBe('mini edit')
      expect(readFileSync(join(s, 'projects/k/memory/mine.conflict-laptop-20261201093000.md'), 'utf8')).toBe('laptop edit')
    }

    // a delete on mini reaches the laptop (to its trash)
    rmSync(join(remoteStore, 'projects/k/memory/theirs.md'))
    await syncWithSeat(paths, reg, 'mini', run, NOW)
    expect(existsSync(join(paths.store, 'projects/k/memory/theirs.md'))).toBe(false)

    // nothing changed: no transfer at all
    const again = await syncWithSeat(paths, reg, 'mini', run, NOW)
    expect(again.actions).toEqual([])
  })

  it('a seat busy with its own round is skipped, nothing transferred', async () => {
    const paths = tmpHome()
    saveMemoryConfig(paths.config, { v: 1, global: false, projects: {} })
    const { run, calls } = fakeSeat(mkdtempSync(join(tmpdir(), 'tb-remote-')), { busy: true })
    const r = await syncMemory({ paths, reg: regFor('z@laptop', 'b@mini'), run, now: NOW })
    expect(r!.skipped).toEqual(['mini (busy with a sync of its own; next round)'])
    expect(calls.some((c) => c.includes('memory manifest') || c.startsWith('rsync'))).toBe(false)
  })

  it('both seats keep the same base, so the other may start the next sync without false conflicts', async () => {
    const paths = tmpHome()
    const remoteHome = mkdtempSync(join(tmpdir(), 'tb-remote-'))
    const { run } = fakeSeat(remoteHome)
    put(join(paths.store, 'projects/k/memory/a.md'), 'v1', 1000)
    await syncWithSeat(paths, regFor('a@laptop', 'b@mini'), 'mini', run, NOW)
    const here = readFileSync(join(paths.store, '.sync', 'peer-b@mini.json'), 'utf8')
    const there = readFileSync(join(remoteHome, '.termbus/shared/.sync/peer-a@laptop.json'), 'utf8')
    expect(JSON.parse(there)).toEqual(JSON.parse(here))
  })

  it('a local round in progress blocks another one', async () => {
    const { tryLock, unlock } = await import('../src/memory/sync.js')
    const paths = tmpHome()
    expect(tryLock(paths, 'x')).toBe(true)
    expect(tryLock(paths, 'y')).toBe(false)
    unlock(paths, 'y') // not the holder: no effect
    expect(tryLock(paths, 'y')).toBe(false)
    unlock(paths, 'x')
    expect(tryLock(paths, 'y')).toBe(true)
  })

  it('an offline seat is reported, not fatal', async () => {
    const paths = tmpHome()
    saveMemoryConfig(paths.config, { v: 1, global: false, projects: {} })
    const run: Runner = async () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host mini: Operation timed out' })
    const r = await syncMemory({ paths, reg: regFor('a@laptop', 'b@mini'), run, now: NOW })
    expect(r!.peers[0].error).toMatch(/offline/)
  })

  it('no memory.json: nothing happens', async () => {
    const paths = tmpHome()
    expect(await syncMemory({ paths, reg: null, run: async () => ({ code: 0, stdout: '', stderr: '' }) })).toBeNull()
    expect(existsSync(paths.store)).toBe(false)
  })
})

describe('end to end: memory follows the project to a Mac with another user name', () => {
  it('laptop memory reaches mini’s Claude folder for the same repo at a different path', async () => {
    const laptop = tmpHome()
    const mini = memoryPaths({}, mkdtempSync(join(tmpdir(), 'tb-mini-')))
    const laptopCwd = '/Users/ibrahim/Documents/GitHub/Ponder'
    const miniCwd = '/Users/aaron/code/Ponder'
    const remote = 'git@github.com:Ponder-Technologies/Ponder.git'
    saveMemoryConfig(laptop.config, { v: 1, global: false, projects: { 'github.com/ponder-technologies/ponder': { remote, cwd: laptopCwd } } })
    put(join(laptop.claudeRoot, 'projects', claudeProjectDir(laptopCwd), 'memory', 'MEMORY.md'), '- fact', 1000)

    // mini: sharing on, a checkout of the same repo with a transcript naming its cwd
    saveMemoryConfig(mini.config, { v: 1, global: false, projects: {} })
    put(join(mini.claudeRoot, 'projects', claudeProjectDir(miniCwd), 's.jsonl'), `${JSON.stringify({ cwd: miniCwd })}\n`)
    const gitRun: Runner = async (file, args) =>
      file === 'git' && args[1] === miniCwd && args.includes('get-url') ? { code: 0, stdout: 'https://github.com/ponder-technologies/ponder\n', stderr: '' } : { code: 1, stdout: '', stderr: '' }

    const { run } = fakeSeat(mini.home)
    await syncMemory({ paths: laptop, reg: regFor('a@laptop', 'b@mini'), run, now: NOW })
    // mini's own background round
    await syncMemory({ paths: mini, reg: null, run: gitRun, now: NOW })
    expect(readFileSync(join(mini.claudeRoot, 'projects', claudeProjectDir(miniCwd), 'memory', 'MEMORY.md'), 'utf8')).toBe('- fact')
  })

  it('discoverMappings prefers the main checkout over worktrees', async () => {
    const p = tmpHome()
    for (const cwd of ['/r/Ponder', '/r/Ponder/.claude/worktrees/x'])
      put(join(p.claudeRoot, 'projects', claudeProjectDir(cwd), 's.jsonl'), `${JSON.stringify({ type: 'x', cwd })}\n`)
    const run: Runner = async () => ({ code: 0, stdout: 'git@github.com:o/r.git\n', stderr: '' })
    expect(await discoverMappings(run, p, new Set(['github.com/o/r']))).toEqual({ 'github.com/o/r': { remote: 'git@github.com:o/r.git', cwd: '/r/Ponder' } })
  })
})
