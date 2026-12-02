import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Registry } from '../src/core/machines.js'
import type { Runner } from '../src/core/remote.js'
import { generationForSeat, pickForMove } from '../src/commands/move.js'
import { carryAgents, mapCommand } from '../src/move/move.js'
import { findClaudeTranscript, findCodexTranscript, GIT_ENV, mapPath, rewriteHome, stageTranscript } from '../src/move/transfer.js'
import { emptyStore, importGeneration, recordGeneration } from '../src/restore/store.js'
import type { Generation } from '../src/restore/types.js'

const SID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'
const SHA = 'abc1234def5678abc1234def5678abc1234def56'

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

  interface Target {
    /** folders on the target that are git checkouts: their branch, and their main checkout when linked */
    checkouts: Record<string, { branch: string; main?: string }>
    /** `git worktree list --porcelain` of the main checkout */
    worktrees?: string
    localBranch?: boolean
    dirty?: string[]
    /** what each folder knows of the source commit (default: missing, so a fetch is needed) */
    commit?: Record<string, 'contains' | 'present' | 'missing'>
    /** stderr of a fetch / clone / ls-remote that fails */
    fetchFails?: string
  }

  function setup(
    opts: {
      dirty?: boolean
      remoteHas?: 'none' | 'same' | 'other'
      /** the source is a linked worktree of <h>/code/x at <h>/code/x/.worktrees/feat */
      worktree?: boolean
      /** the agent runs in this subfolder of the repo */
      sub?: string
      /** the source branch (default feat/x) and what origin knows */
      branch?: string
      ahead?: number | 'new'
      defaultBranch?: string
      target?: (h: string) => Target
    } = {},
  ) {
    const h = home()
    const claudeRoot = join(h, '.claude')
    const mainTop = `${h}/code/x`
    const top = opts.worktree ? `${mainTop}/.worktrees/feat` : mainTop
    const cwd = opts.sub ? `${top}/${opts.sub}` : top
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${SID}.jsonl`), `${JSON.stringify({ cwd })}\n`)
    put(join(claudeRoot, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'memory', 'MEMORY.md'), '- x')
    const dst = (p: string) => `/Users/bo${p.slice(h.length)}`
    const branch = opts.branch ?? 'feat/x'
    const target: Target = opts.target ? opts.target(h) : { checkouts: { [dst(top)]: { branch } } }
    const calls: string[] = []
    const staged: Record<string, string> = {}
    const envs: Record<string, Record<string, string> | undefined> = {}
    const run: Runner = async (file, args, ropts) => {
      const line = [file, ...args].join(' ')
      calls.push(line)
      envs[line] = ropts?.env
      if (file === 'git') {
        if (args.includes('--show-toplevel')) return { code: 0, stdout: `${top}\n`, stderr: '' }
        if (args.includes('--git-common-dir')) {
          const gitDir = opts.worktree ? `${mainTop}/.git/worktrees/feat` : `${mainTop}/.git`
          return { code: 0, stdout: `${gitDir}\n${mainTop}/.git\n`, stderr: '' }
        }
        if (args.includes('--abbrev-ref')) return { code: 0, stdout: `${branch}\n`, stderr: '' }
        if (args.includes('symbolic-ref')) return { code: 0, stdout: `refs/remotes/origin/${opts.defaultBranch ?? 'main'}\n`, stderr: '' }
        if (args.includes('fetch')) return { code: opts.ahead === 'new' ? 128 : 0, stdout: '', stderr: '' }
        if (args.includes('--verify')) return { code: opts.ahead === 'new' ? 1 : 0, stdout: '', stderr: '' }
        if (args.includes('rev-list')) return { code: 0, stdout: `${opts.ahead ?? 1}\n`, stderr: '' }
        if (args[args.length - 2] === 'rev-parse' && args[args.length - 1] === 'HEAD') return { code: 0, stdout: `${SHA}\n`, stderr: '' }
        if (args.includes('get-url')) return { code: 0, stdout: 'git@github.com:o/x.git\n', stderr: '' }
        if (args.includes('--porcelain')) return { code: 0, stdout: opts.dirty ? ' M a.ts\n' : '', stderr: '' }
        if (args.includes('push')) return { code: 0, stdout: '', stderr: '' }
      }
      if (file === 'ssh') {
        const cmd = args[args.length - 1]
        if (cmd.includes('shasum')) return { code: 0, stdout: opts.remoteHas === 'other' ? 'abc\n' : 'none\n', stderr: '' }
        const cs = cmd.match(/^if git -C (\S+) cat-file -e /)
        if (cs) {
          const state = target.commit?.[cs[1]] ?? 'missing'
          return { code: 0, stdout: `${state.toUpperCase()}\n`, stderr: '' }
        }
        if (target.fetchFails && /git (-C \S+ )?(fetch|clone|ls-remote)/.test(cmd)) return { code: 128, stdout: '', stderr: target.fetchFails }
        const probe = cmd.match(/^if \[ -e (\S+) \]; then if t=\$\(git -C/)
        if (probe) {
          const p = probe[1].replace(/^'|'$/g, '')
          const c = target.checkouts[p]
          if (!c) return { code: 0, stdout: 'MISSING\n', stderr: '' }
          const common = `${c.main ?? p}/.git`
          const gitDir = c.main ? `${common}/worktrees/${p.split('/').pop()}` : common
          return { code: 0, stdout: `GIT ${p}\nBRANCH ${c.branch}\nDIRS ${gitDir} ${common} \n${target.dirty?.includes(p) ? 'DIRTY\n' : ''}`, stderr: '' }
        }
        if (cmd.endsWith('worktree list --porcelain')) return { code: 0, stdout: target.worktrees ?? '', stderr: '' }
        if (cmd.includes('show-ref --verify')) return { code: 0, stdout: target.localBranch ? 'yes\n' : 'no\n', stderr: '' }
        const st = cmd.match(/^git -C (\S+) status --porcelain$/)
        if (st) return { code: 0, stdout: target.dirty?.includes(st[1]) ? ' M y\n' : '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      }
      if (file === 'rsync') {
        // what was laid out to send, read before the staging folder is removed
        const from = args[args.length - 2].replace(/\/$/, '')
        const walk = (d: string, rel: string) => {
          for (const n of readdirSync(d, { withFileTypes: true })) {
            if (n.isDirectory()) walk(join(d, n.name), `${rel}${n.name}/`)
            else staged[`${rel}${n.name}`] = readFileSync(join(d, n.name), 'utf8')
          }
        }
        walk(from, '')
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: `unexpected ${line}` }
    }
    const log: string[] = []
    const ctx = { reg, run, machine: 'mini', home: h, claudeRoot, codexRoot: join(h, '.codex', 'sessions'), log: (l: string) => void log.push(l) }
    // remote commands, without the no-prompt git environment in front (asserted on its own)
    const remote = () => calls.filter((c) => c.startsWith('ssh')).map((c) => c.slice(c.indexOf('bo@mini ') + 8).replace(GIT_ENV, ''))
    // the commits sent from this Mac into the target repo over SSH
    const sends = () => calls.filter((c) => c.startsWith('git ') && c.includes(' push --no-verify --quiet '))
    return { h, cwd, top, mainTop, dst, calls, log, ctx, remote, staged, sends, envs }
  }

  it('a worktree whose main checkout is on the target: git worktree add, no clone', async () => {
    const t = setup({
      worktree: true,
      target: (h) => {
        const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
        return { checkouts: { [main]: { branch: 'main' } }, worktrees: `worktree ${main}\nHEAD 1\nbranch refs/heads/main\n\n` }
      },
    })
    const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
    const main = t.dst(t.mainTop)
    const wt = t.dst(t.top)
    expect(moved[0].dstCwd).toBe(wt)
    expect(t.sends()).toEqual([`git -C ${t.top} push --no-verify --quiet bo@mini:${main} +${SHA}:refs/remotes/origin/feat/x`])
    expect(t.remote().some((c) => / fetch /.test(c))).toBe(false)
    expect(t.remote().some((c) => c.startsWith(`cd ${main} && mkdir -p ${main}/.worktrees && git worktree add -b feat/x ${wt} ${SHA} && (git -C ${wt} branch --set-upstream-to=origin/feat/x feat/x`))).toBe(true)
    expect(t.remote().some((c) => c.includes('git clone'))).toBe(false)
    expect(t.log).toContain(`  git: added worktree ${wt} for feat/x from ${main} on mini`)
  })

  it('an existing local branch is added as a worktree and fast-forwarded', async () => {
    const t = setup({
      worktree: true,
      target: (h) => {
        const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
        return { checkouts: { [main]: { branch: 'main' } }, worktrees: `worktree ${main}\nHEAD 1\nbranch refs/heads/main\n`, localBranch: true }
      },
    })
    await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
    const wt = t.dst(t.top)
    expect(t.remote().some((c) => c.endsWith(`git worktree add ${wt} feat/x && git -C ${wt} merge --ff-only ${SHA}`))).toBe(true)
  })

  it('the branch is already checked out in another worktree there: that folder is used, cwd and transcript follow it', async () => {
    let other = ''
    const t = setup({
      worktree: true,
      sub: 'packages/app',
      target: (h) => {
        const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
        other = `${main}/.claude/worktrees/elsewhere`
        return {
          checkouts: { [main]: { branch: 'main' } },
          worktrees: `worktree ${main}\nHEAD 1\nbranch refs/heads/main\n\nworktree ${other}\nHEAD 2\nbranch refs/heads/feat/x\n\n`,
        }
      },
    })
    const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
    expect(moved[0].dstCwd).toBe(`${other}/packages/app`) // the subfolder offset under the folder actually used
    expect(t.remote()).toContain(`git -C ${other} merge --ff-only ${SHA}`)
    expect(t.remote().some((c) => c.includes('worktree add') || c.includes('git clone'))).toBe(false)
    expect(t.log.some((l) => l.includes(`already checked out in ${other}`) && l.includes('fast-forwarded'))).toBe(true)
    // the transcript lands in the Claude folder of that cwd, and its paths say so
    const enc = `${other}/packages/app`.replace(/[^a-zA-Z0-9]/g, '-')
    expect(t.staged[`.claude/projects/${enc}/${SID}.jsonl`]).toBe(`${JSON.stringify({ cwd: `${other}/packages/app` })}\n`)
  })

  it('that other worktree has uncommitted changes: used, but not fast-forwarded', async () => {
    let other = ''
    const t = setup({
      worktree: true,
      target: (h) => {
        const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
        other = `${main}/wt2`
        return { checkouts: { [main]: { branch: 'main' } }, worktrees: `worktree ${other}\nHEAD 2\nbranch refs/heads/feat/x\n`, dirty: [other] }
      },
    })
    const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
    expect(moved[0].dstCwd).toBe(other)
    expect(t.remote().some((c) => c.includes('merge --ff-only'))).toBe(false)
    expect(t.log.some((l) => /NOT fast-forwarded/.test(l))).toBe(true)
  })

  it('no copy of the repo on the target: clone (worktree source or not)', async () => {
    for (const worktree of [true, false]) {
      const t = setup({ worktree, target: () => ({ checkouts: {} }) })
      await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      const wt = t.dst(t.top)
      expect(t.remote()).toContain(`mkdir -p ${dirname(wt)} && git clone git@github.com:o/x.git ${wt}`)
      expect(t.sends()).toEqual([`git -C ${t.top} push --no-verify --quiet bo@mini:${wt} +${SHA}:refs/remotes/origin/feat/x`]) // the clone lacked the commit
      expect(t.remote().some((c) => c.startsWith(`cd ${wt} && (git checkout -q feat/x 2>/dev/null || git checkout -q -b feat/x ${SHA}) && git merge --ff-only ${SHA}`))).toBe(true)
    }
  })

  describe('the other Mac never asks GitHub: commits go over SSH, only when missing', () => {
    const onBranch = (commit: 'contains' | 'present' | 'missing', extra: Partial<Target> = {}) =>
      setup({ ahead: 0, target: (h) => ({ checkouts: { [`/Users/bo${`${h}/code/x`.slice(h.length)}`]: { branch: 'feat/x' } }, commit: { [`/Users/bo${`${h}/code/x`.slice(h.length)}`]: commit }, ...extra }) })
    const go = (t: ReturnType<typeof setup>) => carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })

    it('already on the branch with the commit: no fetch, no checkout — "already up to date"', async () => {
      const t = onBranch('contains')
      await go(t)
      expect(t.remote().some((c) => / fetch |git checkout|merge --ff-only|status --porcelain$/.test(c))).toBe(false)
      expect(t.log).toContain(`  git: feat/x in ${t.dst(t.top)} on mini is already up to date`)
    })

    it('has the commit but is behind: fast-forward to it, nothing sent, no fetch', async () => {
      const t = onBranch('present')
      await go(t)
      expect(t.remote().some((c) => / fetch /.test(c))).toBe(false)
      expect(t.sends()).toEqual([])
      expect(t.remote().some((c) => c.includes(`git merge --ff-only ${SHA}`))).toBe(true)
    })

    it('the commit is missing: sent from here over SSH into origin/<branch> there, with termbus’s ssh options; the target never fetches', async () => {
      const t = onBranch('missing', { fetchFails: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" })
      await go(t)
      const send = t.sends()
      expect(send).toEqual([`git -C ${t.top} push --no-verify --quiet bo@mini:${t.dst(t.top)} +${SHA}:refs/remotes/origin/feat/x`])
      const env = t.envs[send[0]]!
      expect(env.GIT_TERMINAL_PROMPT).toBe('0')
      expect(env.GIT_SSH_COMMAND).toMatch(/^ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=3 .*-o ControlMaster=auto -o '?ControlPath=.*\/%C'? -o ControlPersist=60$/)
      expect(t.remote().some((c) => / fetch |ls-remote/.test(c))).toBe(false)
      // the branch then tracks the origin/<branch> that was sent
      expect(t.remote().some((c) => c.includes('git merge --ff-only') && c.includes('--set-upstream-to=origin/feat/x'))).toBe(true)
    })

    it('a remaining GitHub auth failure there is worded without gh auth setup-git', async () => {
      const { gitAuthError } = await import('../src/move/transfer.js')
      const e = gitAuthError('laptop', "fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'checking out dev failed')!
      expect(e.message).toBe(
        "git on laptop can't reach GitHub over SSH (its login is in the macOS keychain); termbus sends the commits over SSH itself, but checking out dev failed (fatal: could not read Username for 'https://github.com': terminal prompts disabled)",
      )
      expect(e.message).not.toMatch(/setup-git/)
    })

    it('a failed send is said as such (no GitHub advice)', async () => {
      const t = onBranch('missing')
      const run = t.ctx.run
      t.ctx.run = async (file, args, o) =>
        file === 'git' && args.includes('--no-verify') ? { code: 128, stdout: '', stderr: 'fatal: Could not read from remote repository.' } : run(file, args, o)
      await expect(go(t)).rejects.toThrow(/^sending the commits of feat\/x to mini over SSH failed: fatal: Could not read from remote repository\.$/)
    })

    it('no repo there and GitHub not reachable from it: init there, send the commits over SSH, check out', async () => {
      const t = setup({ target: () => ({ checkouts: {}, fetchFails: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" }) })
      await go(t)
      const wt = t.dst(t.top)
      expect(t.calls.find((x) => x.includes('git clone'))).toContain('GIT_TERMINAL_PROMPT=0')
      expect(t.remote().some((c) => c.includes(`git -C ${wt} init -q && git -C ${wt} remote add origin git@github.com:o/x.git`))).toBe(true)
      expect(t.sends()).toEqual([`git -C ${t.top} push --no-verify --quiet bo@mini:${wt} +${SHA}:refs/remotes/origin/feat/x`])
      expect(t.remote().some((c) => c.startsWith(`cd ${wt} && (git checkout -q feat/x 2>/dev/null || git checkout -q -b feat/x ${SHA})`))).toBe(true)
      expect(t.log).toContain(
        `  git: git on mini can't reach GitHub over SSH (its login is in the macOS keychain); termbus sent the commits over SSH instead (${wt} has only feat/x; a later \`git fetch\` there needs that Mac's own GitHub login)`,
      )
      expect(t.log.join('\n')).not.toMatch(/gh auth setup-git/)
    })

    it('a worktree from a main checkout that has the commit: nothing sent, no upstream change', async () => {
      const t = setup({
        worktree: true,
        target: (h) => {
          const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
          return { checkouts: { [main]: { branch: 'main' } }, commit: { [main]: 'present' } }
        },
      })
      await go(t)
      expect(t.sends()).toEqual([])
      expect(t.remote().some((c) => c.includes(`git worktree add -b feat/x ${t.dst(t.top)} ${SHA}`) && !c.includes('set-upstream'))).toBe(true)
    })

    it('--dry-run says the commits would be sent from here, and sends nothing', async () => {
      const t = onBranch('missing')
      await carryAgents({ ...t.ctx, dryRun: true }, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      expect(t.log.some((l) => l.includes('(commits sent over SSH (no GitHub login needed on mini))'))).toBe(true)
      expect(t.calls.some((c) => c.includes('ls-remote'))).toBe(false)
      expect(t.sends()).toEqual([])
      const ok = onBranch('contains')
      await carryAgents({ ...ok.ctx, dryRun: true }, [{ kind: 'claude', sessionId: SID, cwd: ok.cwd, command: 'claude' }], { failFast: true })
      expect(ok.log.some((l) => l.includes('is already on feat/x and up to date — nothing to fetch or check out'))).toBe(true)
    })
  })

  describe('safe push', () => {
    const go = async (o: Parameters<typeof setup>[0]) => {
      const t = setup(o)
      const r = carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      return { t, r }
    }
    it('a feature branch ahead of origin is pushed; one origin already has is not', async () => {
      const a = await go({ ahead: 2 })
      await a.r
      expect(a.t.calls).toContain(`git -C ${a.t.top} push -u origin feat/x`)
      expect(a.t.calls).toContain(`git -C ${a.t.top} rev-list --count origin/feat/x..feat/x`)
      const b = await go({ ahead: 0 })
      await b.r
      expect(b.t.calls.some((c) => c.includes('push -u'))).toBe(false)
      expect(b.t.log).toContain('  git: feat/x is already on origin')
      const n = await go({ ahead: 'new' })
      await n.r
      expect(n.t.calls).toContain(`git -C ${n.t.top} push -u origin feat/x`)
    })
    it('the default branch, not ahead: no push, "already on origin"', async () => {
      const { t, r } = await go({ branch: 'main', ahead: 0 })
      await r
      expect(t.calls.some((c) => c.includes('push -u'))).toBe(false)
      expect(t.log).toContain('  git: main is already on origin (not pushed: shared branch)')
    })
    it('a shared branch ahead of origin is refused: commit to a feature branch first', async () => {
      for (const [branch, def] of [['main', 'main'], ['dev', 'main'], ['master', 'main'], ['trunk', 'trunk']]) {
        const { t, r } = await go({ branch, ahead: 3, defaultBranch: def })
        await expect(r).rejects.toThrow(/shared branch and has 3 commits origin does not have .*Commit to a feature branch first/)
        expect(t.calls.some((c) => c.includes('push -u') || c.startsWith('rsync'))).toBe(false)
      }
    })
  })

  describe('never switch the branch of the target’s main checkout', () => {
    it('the main checkout is on another branch: a worktree beside it, no checkout there', async () => {
      // source: the laptop's main checkout on main; target: mini's checkout on dev
      const t = setup({ branch: 'main', ahead: 0, sub: 'apps/server', target: (h) => ({ checkouts: { [`/Users/bo${`${h}/code/x`.slice(h.length)}`]: { branch: 'dev' } } }) })
      const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      const main = t.dst(t.mainTop)
      const wt = `${main}/.worktrees/main`
      expect(moved[0].dstCwd).toBe(`${wt}/apps/server`)
      expect(t.remote().some((c) => c.includes('git checkout'))).toBe(false)
      expect(t.sends()).toEqual([`git -C ${t.top} push --no-verify --quiet bo@mini:${main} +${SHA}:refs/remotes/origin/main`])
      expect(t.remote().some((c) => c.startsWith(`cd ${main} && mkdir -p ${main}/.worktrees && git worktree add -b main ${wt} ${SHA}`))).toBe(true)
      expect(t.log).toContain("  git: mini's x is on dev, so it is left alone")
      const enc = `${wt}/apps/server`.replace(/[^a-zA-Z0-9]/g, '-')
      expect(Object.keys(t.staged)).toContain(`.claude/projects/${enc}/${SID}.jsonl`)
      expect(Object.keys(t.staged).some((k) => k.startsWith(`.claude/projects/${enc}/memory/`))).toBe(true)
    })
    it('dry run says so', async () => {
      const t = setup({ branch: 'feat/y', target: (h) => ({ checkouts: { [`/Users/bo${`${h}/code/x`.slice(h.length)}`]: { branch: 'dev' } } }) })
      await carryAgents({ ...t.ctx, dryRun: true }, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      const main = t.dst(t.mainTop)
      expect(t.log).toContain(`  git: push feat/y (1 commit ahead of origin), then mini's x is on dev, so it is left alone; add worktree ${main}/.worktrees/feat-y for feat/y from ${main} on mini (new branch) (commits sent over SSH (no GitHub login needed on mini))`)
    })
    it('a worktree there already has the branch: that one is used', async () => {
      const t = setup({
        target: (h) => {
          const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
          return { checkouts: { [main]: { branch: 'dev' } }, worktrees: `worktree ${main}\nbranch refs/heads/dev\n\nworktree ${main}/.worktrees/feat-x\nbranch refs/heads/feat/x\n` }
        },
      })
      const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      expect(moved[0].dstCwd).toBe(`${t.dst(t.mainTop)}/.worktrees/feat-x`)
      expect(t.remote().some((c) => c.includes('git checkout') || c.includes('worktree add'))).toBe(false)
    })
    it('already on the branch there: unchanged (checkout + fast-forward in place)', async () => {
      const t = setup()
      const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      expect(moved[0].dstCwd).toBe(t.dst(t.top))
      expect(t.sends()).toHaveLength(1)
      expect(t.remote().some((c) => c.startsWith(`cd ${t.dst(t.top)} && (git checkout feat/x 2>/dev/null || git checkout -b feat/x ${SHA}) && git merge --ff-only ${SHA}`))).toBe(true)
      expect(t.remote().some((c) => c.includes('worktree'))).toBe(false)
    })
    it('a clean linked worktree at the mapped path (made for this work) may be switched to the branch', async () => {
      const t = setup({
        worktree: true,
        target: (h) => {
          const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
          return { checkouts: { [`${main}/.worktrees/feat`]: { branch: 'old', main } } }
        },
      })
      const { moved } = await carryAgents(t.ctx, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
      expect(moved[0].dstCwd).toBe(t.dst(t.top))
      expect(t.remote().some((c) => c.includes('(git checkout feat/x'))).toBe(true)
    })
  })

  it('--dry-run says which it would do, with read-only probes only', async () => {
    const t = setup({
      worktree: true,
      target: (h) => {
        const main = `/Users/bo${`${h}/code/x`.slice(h.length)}`
        return { checkouts: { [main]: { branch: 'main' } }, worktrees: `worktree ${main}\nbranch refs/heads/main\n` }
      },
    })
    await carryAgents({ ...t.ctx, dryRun: true }, [{ kind: 'claude', sessionId: SID, cwd: t.cwd, command: 'claude' }], { failFast: true })
    expect(t.log).toContain(`  git: push feat/x (1 commit ahead of origin), then add worktree ${t.dst(t.top)} for feat/x from ${t.dst(t.mainTop)} on mini (new branch) (commits sent over SSH (no GitHub login needed on mini))`)
    // only read-only probes there; here, at most a fetch to measure "ahead"
    expect(t.calls.some((c) => c.startsWith('rsync') || c.includes('push -u') || c.includes('worktree add') || c.includes('clone'))).toBe(false)
    expect(t.remote().some((c) => / fetch |merge --ff-only|worktree add/.test(c))).toBe(false)
  })

  it('pushes the branch, checks it out there, copies transcript and memory, maps paths', async () => {
    const { h, cwd, calls, ctx } = setup()
    const { moved } = await carryAgents(ctx, [{ kind: 'claude', sessionId: SID, cwd, command: 'claude --dangerously-skip-permissions' }], { failFast: true })
    const dstCwd = `/Users/bo${cwd.slice(h.length)}`
    expect(moved[0].dstCwd).toBe(dstCwd)
    expect(calls).toContain(`git -C ${cwd} push -u origin feat/x`)
    const remote = calls.filter((c) => c.startsWith('ssh')).map((c) => c.slice(c.indexOf('bo@mini ') + 8))
    expect(remote.some((c) => c.includes(`git -C ${dstCwd} status --porcelain`))).toBe(true)
    expect(remote.some((c) => / fetch /.test(c))).toBe(false)
    expect(calls).toContain(`git -C ${cwd} push --no-verify --quiet bo@mini:${dstCwd} +${SHA}:refs/remotes/origin/feat/x`)
    expect(remote.some((c) => c.includes(`git merge --ff-only ${SHA}`))).toBe(true)
    // a normal repo: no worktree probing beyond the checkout itself
    expect(remote.some((c) => c.includes('worktree') || c.includes('git clone'))).toBe(false)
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
    expect(calls.some((c) => c.startsWith('rsync') || c.includes('push -u') || c.includes('git clone') || c.includes('merge --ff-only'))).toBe(false)
    expect(calls.filter((c) => c.startsWith('ssh')).some((c) => c.includes('fetch'))).toBe(false)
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
