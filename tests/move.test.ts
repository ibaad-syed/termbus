import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Registry } from '../src/core/machines.js'
import type { Runner } from '../src/core/remote.js'
import { generationForSeat, pickForMove } from '../src/commands/move.js'
import { carryAgents, mapCommand } from '../src/move/move.js'
import { findClaudeTranscript, findCodexTranscript, mapPath, rewriteHome, stageTranscript } from '../src/move/transfer.js'
import { emptyStore, importGeneration, recordGeneration } from '../src/restore/store.js'
import type { Generation } from '../src/restore/types.js'

const SID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'

describe('paths', () => {
  it('maps paths under the home only, at a boundary', () => {
    expect(mapPath('/Users/al/code/x', '/Users/al', '/Users/bo')).toBe('/Users/bo/code/x')
    expect(mapPath('/Users/alice/x', '/Users/al', '/Users/bo')).toBe('/Users/alice/x')
    expect(mapPath('/opt/x', '/Users/al', '/Users/bo')).toBe('/opt/x')
    expect(mapCommand('/Users/al/.local/bin/claude --model opus', '/Users/al', '/Users/bo')).toBe('/Users/bo/.local/bin/claude --model opus')
  })
  it('rewrites plain and encoded homes inside transcripts', () => {
    const line = JSON.stringify({ cwd: '/Users/al/code/x', file: '/Users/al/.claude/projects/-Users-al-code-x/a/tool.txt', other: '/Users/alice/y' })
    expect(rewriteHome(line, '/Users/al', '/Users/bo')).toBe(
      JSON.stringify({ cwd: '/Users/bo/code/x', file: '/Users/bo/.claude/projects/-Users-bo-code-x/a/tool.txt', other: '/Users/alice/y' }),
    )
  })
})

function home(): string {
  return mkdtempSync(join(tmpdir(), 'tb-move-'))
}
const put = (p: string, body: string | Buffer) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, body)
}

describe('transcripts', () => {
  it('finds Claude (with its tool results) and Codex sessions, and stages rewritten copies laid out for the target', () => {
    const h = home()
    const claudeRoot = join(h, '.claude')
    const codexRoot = join(h, '.codex', 'sessions')
    const cwd = `${h}/code/x`
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${SID}.jsonl`), `${JSON.stringify({ cwd })}\n`)
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), SID, 'tool-results', 'r.txt'), `out ${cwd}`)
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), SID, 'img.bin'), Buffer.from([0, 1, 2, 0]))
    put(join(codexRoot, '2026', '11', '30', `rollout-2026-11-30T10-00-00-${SID}.jsonl`), '{}\n')
    const t = findClaudeTranscript(claudeRoot, SID, cwd)!
    expect(t.folder).not.toBeNull()
    expect(findCodexTranscript(codexRoot, SID)!.file).toMatch(/rollout-.*\.jsonl$/)
    expect(findClaudeTranscript(claudeRoot, SID, '/elsewhere')!.file).toBe(t.file) // found by id in any folder

    const staging = home()
    const rels = stageTranscript(t, { srcHome: h, dstHome: '/Users/bo', dstCwd: '/Users/bo/code/x', claudeRoot, codexRoot, sessionId: SID }, staging)
    expect(rels[0]).toBe(`.claude/projects/-Users-bo-code-x/${SID}.jsonl`)
    expect(readFileSync(join(staging, rels[0]), 'utf8')).toBe(`${JSON.stringify({ cwd: '/Users/bo/code/x' })}\n`)
    expect(readFileSync(join(staging, `.claude/projects/-Users-bo-code-x/${SID}/tool-results/r.txt`), 'utf8')).toBe('out /Users/bo/code/x')
    expect([...readFileSync(join(staging, `.claude/projects/-Users-bo-code-x/${SID}/img.bin`))]).toEqual([0, 1, 2, 0]) // binary untouched
    // the original is untouched
    expect(readFileSync(t.file, 'utf8')).toContain(h)

    const c = findCodexTranscript(codexRoot, SID)!
    const crels = stageTranscript(c, { srcHome: h, dstHome: '/Users/bo', dstCwd: '/Users/bo/code/x', claudeRoot, codexRoot, sessionId: SID }, home())
    expect(crels[0]).toBe(`.codex/sessions/2026/11/30/rollout-2026-11-30T10-00-00-${SID}.jsonl`)
  })
})

describe('carryAgents', () => {
  const reg: Registry = { v: 1, self: { name: 'laptop', seat: 'al@laptop' }, machines: { mini: { ssh: 'bo@mini', home: '/Users/bo' } } }

  function setup(opts: { dirty?: boolean; remoteHas?: 'none' | 'same' | 'other' } = {}) {
    const h = home()
    const claudeRoot = join(h, '.claude')
    const cwd = `${h}/code/x`
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${SID}.jsonl`), '{}\n')
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'memory', 'MEMORY.md'), '- x')
    const calls: string[] = []
    const run: Runner = async (file, args) => {
      const line = [file, ...args].join(' ')
      calls.push(line)
      if (file === 'git') {
        if (args.includes('--show-toplevel')) return { code: 0, stdout: `${cwd}\n`, stderr: '' }
        if (args.includes('--abbrev-ref')) return { code: 0, stdout: 'feat/x\n', stderr: '' }
        if (args.includes('get-url')) return { code: 0, stdout: 'git@github.com:o/x.git\n', stderr: '' }
        if (args.includes('--porcelain')) return { code: 0, stdout: opts.dirty ? ' M a.ts\n' : '', stderr: '' }
        if (args.includes('push')) return { code: 0, stdout: '', stderr: '' }
      }
      if (file === 'ssh') {
        const cmd = args[args.length - 1]
        if (cmd.includes('shasum')) return { code: 0, stdout: opts.remoteHas === 'other' ? 'abc\n' : 'none\n', stderr: '' }
        if (cmd.includes('/.git') && cmd.startsWith('test -d')) return { code: 0, stdout: 'yes\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      }
      if (file === 'rsync') return { code: 0, stdout: '', stderr: '' }
      return { code: 1, stdout: '', stderr: `unexpected ${line}` }
    }
    const log: string[] = []
    const ctx = { reg, run, machine: 'mini', home: h, claudeRoot, codexRoot: join(h, '.codex', 'sessions'), log: (l: string) => void log.push(l) }
    return { h, cwd, calls, log, ctx }
  }

  it('pushes the branch, checks it out there, copies transcript and memory, maps paths', async () => {
    const { h, cwd, calls, ctx } = setup()
    const { moved } = await carryAgents(ctx, [{ kind: 'claude', sessionId: SID, cwd, command: 'claude --dangerously-skip-permissions' }], { failFast: true })
    const dstCwd = `/Users/bo${cwd.slice(h.length)}`
    expect(moved[0].dstCwd).toBe(dstCwd)
    expect(calls).toContain(`git -C ${cwd} push -u origin feat/x`)
    const remote = calls.filter((c) => c.startsWith('ssh')).map((c) => c.slice(c.indexOf('bo@mini ') + 8))
    expect(remote.some((c) => c.includes(`git -C ${dstCwd} status --porcelain`))).toBe(true)
    expect(remote.some((c) => c.includes('git fetch origin feat/x') && c.includes('git merge --ff-only origin/feat/x'))).toBe(true)
    const rsyncs = calls.filter((c) => c.startsWith('rsync'))
    expect(rsyncs).toHaveLength(2) // transcript, then memory (missing files only)
    expect(rsyncs[1]).toContain('--ignore-existing')
  })

  it('refuses a dirty tree unless --allow-dirty, before anything is copied', async () => {
    const { cwd, calls, ctx } = setup({ dirty: true })
    await expect(carryAgents(ctx, [{ kind: 'claude', sessionId: SID, cwd, command: 'claude' }], { failFast: true })).rejects.toThrow(/uncommitted changes/)
    expect(calls.some((c) => c.startsWith('rsync') || c.includes('push'))).toBe(false)
    const ok = setup({ dirty: true })
    await carryAgents({ ...ok.ctx, allowDirty: true }, [{ kind: 'claude', sessionId: SID, cwd: ok.cwd, command: 'claude' }], { failFast: true })
    expect(ok.calls.some((c) => c.includes('push -u origin'))).toBe(true)
  })

  it('refuses to clobber a different copy on the target unless --overwrite', async () => {
    const { cwd, ctx } = setup({ remoteHas: 'other' })
    await expect(carryAgents(ctx, [{ kind: 'claude', sessionId: SID, cwd, command: 'claude' }], { failFast: true })).rejects.toThrow(/different copy/)
    const o = setup({ remoteHas: 'other' })
    await carryAgents({ ...o.ctx, overwrite: true }, [{ kind: 'claude', sessionId: SID, cwd: o.cwd, command: 'claude' }], { failFast: true })
    expect(o.calls.some((c) => c.includes('cp -p') && c.includes('.bak'))).toBe(true)
  })

  it('restore --on skips what cannot move and carries the rest', async () => {
    const { cwd, ctx } = setup()
    const { moved, skipped } = await carryAgents(
      ctx,
      [
        { kind: 'claude', sessionId: SID, cwd, command: 'claude' },
        { kind: 'claude', sessionId: '11111111-2222-3333-4444-555555555555', cwd, command: 'claude' },
      ],
      { failFast: false },
    )
    expect(moved).toHaveLength(1)
    expect(skipped[0].reason).toMatch(/transcript .* was not found/)
  })

  it('dry run copies and pushes nothing', async () => {
    const { cwd, calls, ctx } = setup()
    await carryAgents({ ...ctx, dryRun: true }, [{ kind: 'claude', sessionId: SID, cwd, command: 'claude' }], { failFast: true })
    expect(calls.some((c) => c.startsWith('rsync') || c.startsWith('ssh') || c.includes('push'))).toBe(false)
  })
})

describe('snapshots across seats', () => {
  const gen = (id: number, instance: string, n = 1): Generation => ({
    id,
    instance,
    takenAt: 1,
    lastSeenAt: 1,
    agents: Array.from({ length: n }, (_, i) => ({ paneId: `p${i}`, windowIndex: 1, tabIndex: 1, paneIndex: i + 1, title: 't', kind: 'claude', sessionId: `${SID.slice(0, -1)}${i}`, cwd: '/Users/al/x', command: 'claude' })),
    layout: [
      { windowIndex: 1, tabIndex: 1, paneIndex: 1, cols: 80, rows: 24, windowPx: null, profile: null, name: 't', kind: 'claude', sessionId: `${SID.slice(0, -1)}0`, cwd: '/Users/al/x' },
      { windowIndex: 1, tabIndex: 1, paneIndex: 2, cols: 80, rows: 24, windowPx: null, profile: null, name: 't', kind: 'claude', sessionId: `${SID.slice(0, -1)}1`, cwd: '/Users/al/x' },
    ],
  })
  it('import keeps every generation, takes the next id, sits before the running terminal’s states', () => {
    let s = recordGeneration(emptyStore(), { instance: 'old', agents: gen(0, 'old').agents, now: 1 })
    s = recordGeneration(s, { instance: 'now', agents: [], now: 2 })
    const { store, id } = importGeneration(s, gen(99, 'from:x'), 'now')
    expect(id).toBe(3)
    expect(store.generations.map((g) => [g.id, g.instance])).toEqual([
      [1, 'old'],
      [3, 'from:x'],
      [2, 'now'],
    ])
    expect(store.nextId).toBe(4)
  })
  it('records tab names and the seat together', () => {
    const s = recordGeneration(emptyStore(), { instance: 'i', agents: [], tabs: [{ windowIndex: 1, tabIndex: 1, title: 'api' }], seat: 'a@b', now: 1 })
    expect(s.generations[0]).toMatchObject({ seat: 'a@b', tabs: [{ title: 'api' }] })
  })
  it('picks the newest generation with agents by default', () => {
    expect(pickForMove([gen(1, 'a'), gen(2, 'a', 0)])!.id).toBe(1)
    expect(pickForMove([gen(1, 'a')], 7)).toBeNull()
    expect(pickForMove([{ ...gen(1, 'a'), pinned: 'before-trip' }, gen(2, 'a')], 'before-trip')!.id).toBe(1)
    expect(pickForMove([gen(3, 'a')], '3')!.id).toBe(3)
  })
  it('rewrites the generation for the target: moved agents get new paths, skipped become shells', () => {
    const g = gen(5, 'i', 2)
    const out = generationForSeat(g, [{ ...g.agents[0], sessionId: g.agents[0].sessionId!, cwd: '/Users/al/x', dstCwd: '/Users/bo/x', dstCommand: 'claude' }], '/Users/al', '/Users/bo', 'al@laptop')
    expect(out.agents).toHaveLength(1)
    expect(out.agents[0].cwd).toBe('/Users/bo/x')
    expect(out.layout!.map((p) => [p.kind, p.cwd])).toEqual([
      ['claude', '/Users/bo/x'],
      ['shell', '/Users/bo/x'],
    ])
    expect(out.from).toEqual({ seat: 'al@laptop', generation: 5 })
    expect(out.instance).toBe('from:al@laptop')
  })
})
