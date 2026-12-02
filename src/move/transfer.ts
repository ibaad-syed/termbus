import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix, relative } from 'node:path'
import { TermbusError } from '../core/errors.js'
import type { Registry } from '../core/machines.js'
import { controlDir, sshOptions, sshRun, type Runner } from '../core/remote.js'
import { shellQuote } from '../restore/resume-command.js'
import { claudeMemoryDir, claudeProjectDir } from '../memory/store.js'

/**
 * Carrying a conversation to another seat: map its paths to the other user's
 * home, copy its transcript (rewritten copies only — the originals are never
 * touched), bring the git branch along, and copy the project's memory.
 */

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A path under the source home maps to the same place under the target home; others are kept. */
export function mapPath(p: string, srcHome: string, dstHome: string): string {
  if (p === srcHome) return dstHome
  return p.startsWith(`${srcHome}/`) ? dstHome + p.slice(srcHome.length) : p
}

/**
 * Rewrite the source home inside a transcript: plain paths (`/Users/a/…`) and
 * Claude's encoded folder names (`-Users-a-…`), only at a path boundary so
 * `/Users/al` never matches `/Users/alice`.
 */
export function rewriteHome(text: string, srcHome: string, dstHome: string): string {
  if (srcHome === dstHome) return text
  const plain = new RegExp(`${esc(srcHome)}(?=[/"'\\\\\\s:]|$)`, 'g')
  const enc = new RegExp(`${esc(claudeProjectDir(srcHome))}(?=-)`, 'g')
  return text.replace(plain, dstHome).replace(enc, claudeProjectDir(dstHome))
}

/**
 * Rewrite a transcript for its new place: the repo folder first (it may land
 * somewhere else than its mapped path — a worktree that already had the
 * branch), then the home for everything else.
 */
export function rewritePaths(text: string, o: { srcHome: string; dstHome: string; srcTop?: string; dstTop?: string }): string {
  let t = text
  if (o.srcTop && o.dstTop && o.srcTop !== o.dstTop) {
    t = t
      .replace(new RegExp(`${esc(o.srcTop)}(?=[/"'\\\\\\s:]|$)`, 'g'), o.dstTop)
      .replace(new RegExp(`${esc(claudeProjectDir(o.srcTop))}(?=[-"/]|$)`, 'g'), claudeProjectDir(o.dstTop))
  }
  return rewriteHome(t, o.srcHome, o.dstHome)
}

function isText(buf: Buffer): boolean {
  return !buf.subarray(0, 8192).includes(0)
}

export interface TranscriptFiles {
  kind: 'claude' | 'codex'
  /** the .jsonl */
  file: string
  /** Claude's same-named folder of tool results, when present */
  folder: string | null
}

export function findClaudeTranscript(claudeRoot: string, sessionId: string, cwd: string | null): TranscriptFiles | null {
  const projects = join(claudeRoot, 'projects')
  const dirs = cwd ? [claudeProjectDir(cwd)] : []
  try {
    dirs.push(...readdirSync(projects).filter((d) => d !== dirs[0]))
  } catch {
    return null
  }
  for (const d of dirs) {
    const file = join(projects, d, `${sessionId}.jsonl`)
    if (existsSync(file)) {
      const folder = join(projects, d, sessionId)
      return { kind: 'claude', file, folder: existsSync(folder) ? folder : null }
    }
  }
  return null
}

export function findCodexTranscript(codexRoot: string, sessionId: string): TranscriptFiles | null {
  const walk = (dir: string, depth: number): string | null => {
    let names: string[]
    try {
      names = readdirSync(dir).sort().reverse() // newest days first
    } catch {
      return null
    }
    for (const n of names) {
      const p = join(dir, n)
      if (depth < 3) {
        const hit = walk(p, depth + 1)
        if (hit) return hit
      } else if (n.endsWith(`${sessionId}.jsonl`)) return p
    }
    return null
  }
  const file = walk(codexRoot, 0)
  return file ? { kind: 'codex', file, folder: null } : null
}

/**
 * Lay out rewritten copies in a staging folder shaped like the target home,
 * so one `rsync -rt staging/ host:` puts every file where the target's
 * Claude/Codex looks for it. Returns the staging dir and the home-relative
 * paths it holds.
 */
export function stageTranscript(
  t: TranscriptFiles,
  o: { srcHome: string; dstHome: string; dstCwd: string; claudeRoot: string; codexRoot: string; sessionId: string; srcTop?: string; dstTop?: string },
  staging: string,
): string[] {
  const relRoot =
    t.kind === 'claude'
      ? posix.join('.claude', 'projects', claudeProjectDir(o.dstCwd))
      : posix.join('.codex', 'sessions', relative(o.codexRoot, dirname(t.file)).split('\\').join('/'))
  const out: string[] = []
  const copy = (src: string, rel: string) => {
    const dst = join(staging, rel)
    mkdirSync(dirname(dst), { recursive: true })
    const buf = readFileSync(src)
    writeFileSync(dst, isText(buf) ? rewritePaths(buf.toString('utf8'), o) : buf)
    const st = statSync(src)
    utimesSync(dst, st.atime, st.mtime)
    out.push(rel)
  }
  copy(t.file, posix.join(relRoot, basename(t.file)))
  if (t.folder) {
    const walk = (dir: string, rel: string) => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n)
        const r = posix.join(rel, n)
        if (statSync(p).isDirectory()) walk(p, r)
        else copy(p, r)
      }
    }
    walk(t.folder, posix.join(relRoot, o.sessionId))
  }
  return out
}

export interface SeatOps {
  reg: Registry
  run: Runner
  machine: string
  home: string
}

/** A shell command on the target seat; returns its result (offline throws). */
export async function onSeat(ops: SeatOps, command: string, timeoutMs = 60_000) {
  return sshRun({ reg: ops.reg, run: ops.run, controlDir: controlDir(ops.home) }, ops.machine, command, { timeoutMs })
}

/** Copy a staged tree into the target home. `ignoreExisting`: add missing files only. */
export async function pushTree(ops: SeatOps, staging: string, remoteDir: string, opts: { ignoreExisting?: boolean } = {}): Promise<void> {
  const dir = controlDir(ops.home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entry = ops.reg.machines[ops.machine]
  const args = ['-rt', ...(opts.ignoreExisting ? ['--ignore-existing'] : []), '-e', ['ssh', ...sshOptions(dir)].join(' '), `${staging}/`, `${entry.ssh}:${remoteDir}`]
  const r = await ops.run('rsync', args, { timeoutMs: 10 * 60_000 })
  if (r.code !== 0) throw new TermbusError(`copying to ${ops.machine} failed (rsync exit ${r.code}): ${r.stderr.trim().split('\n')[0] ?? ''}`)
}

/**
 * Send a conversation's transcript. Refuses when the target already holds a
 * different copy of it, unless `overwrite` (which keeps a .bak there).
 */
export async function sendTranscript(
  ops: SeatOps,
  t: TranscriptFiles,
  o: { srcHome: string; dstHome: string; dstCwd: string; claudeRoot: string; codexRoot: string; sessionId: string; overwrite?: boolean; srcTop?: string; dstTop?: string },
): Promise<string> {
  const staging = mkdtempSync(join(tmpdir(), 'termbus-move-'))
  try {
    const rels = stageTranscript(t, o, staging)
    const main = rels[0]
    const exists = await onSeat(ops, `if test -e ${shellQuote(main)}; then shasum -a 256 < ${shellQuote(main)} | cut -d' ' -f1; else echo none; fi`)
    const there = exists.stdout.trim()
    if (there !== 'none') {
      const here = createHash('sha256').update(readFileSync(join(staging, main))).digest('hex')
      if (there !== here) {
        if (!o.overwrite) {
          throw new TermbusError(
            `${ops.machine} already has a different copy of this conversation (${main}) — it was continued there. ` +
              'Re-run with --overwrite to replace it (the old one is kept as .bak)',
          )
        }
        await onSeat(ops, `cp -p ${shellQuote(main)} ${shellQuote(`${main}.bak`)}`)
      }
    }
    await pushTree(ops, staging, '')
    return main
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Copy the project's Claude memory to the target's folder for the mapped path: missing files only. */
export async function sendProjectMemory(ops: SeatOps, o: { claudeRoot: string; srcCwd: string; dstCwd: string }): Promise<number> {
  const src = claudeMemoryDir({ claudeRoot: o.claudeRoot }, o.srcCwd)
  if (!existsSync(src)) return 0
  const staging = mkdtempSync(join(tmpdir(), 'termbus-mem-'))
  try {
    const dst = join(staging, '.claude', 'projects', claudeProjectDir(o.dstCwd), 'memory')
    cpSync(src, dst, { recursive: true, preserveTimestamps: true })
    await pushTree(ops, staging, '', { ignoreExisting: true })
    return readdirSync(src).length
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export interface GitPlan {
  top: string
  branch: string
  remote: string
  dirty: boolean
  /** set when `top` is a linked worktree: the repo's main checkout */
  mainTop: string | null
  /** the commit the agent's checkout is at (what the target must reach) */
  sha: string
}

/** The repo at `cwd` on this seat, or null when it is not one. */
export async function localGit(run: Runner, cwd: string): Promise<GitPlan | null> {
  const top = await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 10_000 })
  if (top.code !== 0) return null
  const branch = await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10_000 })
  const remote = await run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { timeoutMs: 10_000 })
  const status = await run('git', ['-C', cwd, 'status', '--porcelain'], { timeoutMs: 30_000 })
  const head = await run('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeoutMs: 10_000 })
  // a linked worktree has its own git dir inside the main checkout's common one
  const dirs = await run('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { timeoutMs: 10_000 })
  const [gitDir, commonDir] = dirs.code === 0 ? dirs.stdout.trim().split('\n').map((l) => l.trim()) : []
  const mainTop = gitDir && commonDir && gitDir !== commonDir && basename(commonDir) === '.git' ? dirname(commonDir) : null
  return {
    top: top.stdout.trim(),
    branch: branch.stdout.trim(),
    remote: remote.code === 0 ? remote.stdout.trim() : '',
    dirty: status.stdout.trim().length > 0,
    mainTop,
    sha: head.code === 0 ? head.stdout.trim() : '',
  }
}

/** `git worktree list --porcelain` → each worktree's folder and branch (null: detached/bare). */
export function parseWorktreeList(out: string): Array<{ path: string; branch: string | null }> {
  return out
    .split(/\n\s*\n/)
    .map((block) => {
      const path = block.match(/^worktree (.+)$/m)?.[1]
      const ref = block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? null
      return path ? { path, branch: ref } : null
    })
    .filter((x): x is { path: string; branch: string | null } => x !== null)
}

/**
 * Does the target already have the source's commit? `contains`: its HEAD has
 * it (nothing to do); `present`: the object is there (fast-forward, no
 * network); `missing`: only a fetch can bring it — and a fetch over a
 * non-interactive SSH session may have no credentials.
 */
export type CommitState = 'contains' | 'present' | 'missing'

/**
 * Remote git never prompts: no username/password question (https) and no
 * passphrase (ssh remotes) with nobody to answer — it fails at once instead.
 */
export const GIT_ENV = 'export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes"; '

const AUTH_FAILURE = /could not read Username|could not read Password|Authentication failed|Permission denied \(publickey|terminal prompts disabled|HTTP Basic: Access denied/i

/**
 * Over a non-interactive SSH session git on the other Mac usually cannot use
 * its credentials (the macOS keychain, gh's keyring token), so termbus never
 * has it talk to GitHub: the commits are sent from this Mac over SSH instead.
 * Any auth failure that is left is said in those terms.
 */
export function gitAuthError(machine: string, stderr: string, what: string): TermbusError | null {
  if (!AUTH_FAILURE.test(stderr)) return null
  return new TermbusError(
    `git on ${machine} can't reach GitHub over SSH (its login is in the macOS keychain); termbus sends the commits over SSH itself, but ${what} ` +
      `(${stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? ''})`,
  )
}

/** ssh options for git's own transport from this Mac to the other: the ones termbus uses, first-contact keys accepted. */
export function gitSshCommand(home: string): string {
  return ['ssh', ...sshOptions(controlDir(home), { acceptNew: true })].map(shellQuote).join(' ')
}

/**
 * Send the source commit into the target repo over SSH, as its
 * `refs/remotes/origin/<branch>` (a remote-tracking ref of a non-bare repo
 * is never checked out, so the push is allowed). The other Mac never needs
 * GitHub credentials. Hooks are skipped: this is a copy, not a publish.
 */
export async function sendCommits(run: Runner, ops: SeatOps, git: GitPlan, dir: string, home: string): Promise<void> {
  const entry = ops.reg.machines[ops.machine]
  mkdirSync(controlDir(home), { recursive: true, mode: 0o700 })
  const r = await run(
    'git',
    ['-C', git.top, 'push', '--no-verify', '--quiet', `${entry.ssh}:${dir}`, `+${git.sha}:refs/remotes/origin/${git.branch}`],
    { timeoutMs: 15 * 60_000, env: { GIT_SSH_COMMAND: gitSshCommand(home), GIT_TERMINAL_PROMPT: '0' } },
  )
  if (r.code !== 0) {
    throw new TermbusError(`sending the commits of ${git.branch} to ${ops.machine} over SSH failed: ${lastLine(r.stderr)}`)
  }
}

async function commitState(ops: SeatOps, dir: string, sha: string): Promise<CommitState> {
  if (!sha) return 'missing'
  const q = shellQuote(dir)
  const r = await onSeat(
    ops,
    `if git -C ${q} cat-file -e ${shellQuote(`${sha}^{commit}`)} 2>/dev/null; then if git -C ${q} merge-base --is-ancestor ${shellQuote(sha)} HEAD 2>/dev/null; then echo CONTAINS; else echo PRESENT; fi; else echo MISSING; fi`,
  )
  const out = r.stdout.trim()
  return out === 'CONTAINS' ? 'contains' : out === 'PRESENT' ? 'present' : 'missing'
}

/** What bringing the branch over will do on the target; worked out with read-only probes. */
export type BranchPlan =
  /** the mapped folder is already a checkout: refuse if dirty, fetch, check out, fast-forward (as always) */
  | { kind: 'existing'; dst: string; onBranch: boolean; commit: CommitState }
  /** a worktree on the target already has the branch: use that folder */
  | { kind: 'other-worktree'; dst: string; main: string; note?: string; commit: CommitState }
  /** add a worktree from the target's main checkout */
  | { kind: 'worktree-add'; dst: string; main: string; localBranch: boolean; note?: string; commit: CommitState }
  /** the target has no copy of the repo: clone it */
  | { kind: 'clone'; dst: string }

export type CheckoutProbe =
  | { state: 'git'; top: string; branch: string; dirty: boolean; /** set for a linked worktree */ linkedMain: string | null; /** the repo's main checkout */ main: string }
  | { state: 'notgit' | 'missing' }

/** One ssh call: is `dir` a checkout, on which branch, clean, a linked worktree (and of which main checkout)? */
async function probeCheckout(ops: SeatOps, dir: string): Promise<CheckoutProbe> {
  const q = shellQuote(dir)
  const r = await onSeat(
    ops,
    `if [ -e ${q} ]; then if t=$(git -C ${q} rev-parse --show-toplevel 2>/dev/null); then echo "GIT $t"; ` +
      `echo "BRANCH $(git -C ${q} rev-parse --abbrev-ref HEAD 2>/dev/null)"; ` +
      `echo "DIRS $(git -C ${q} rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null | tr '\\n' ' ')"; ` +
      `[ -n "$(git -C ${q} status --porcelain 2>/dev/null)" ] && echo DIRTY; true; else echo NOTGIT; fi; else echo MISSING; fi`,
  )
  const out = r.stdout
  const top = out.match(/^GIT (.+)$/m)?.[1]
  if (top === undefined) return { state: out.trim() === 'NOTGIT' ? 'notgit' : 'missing' }
  const [gitDir, commonDir] = (out.match(/^DIRS (.*)$/m)?.[1] ?? '').trim().split(/\s+/)
  const linkedMain = gitDir && commonDir && gitDir !== commonDir && basename(commonDir) === '.git' ? dirname(commonDir) : null
  return { state: 'git', top, branch: out.match(/^BRANCH (.*)$/m)?.[1]?.trim() ?? '', dirty: /^DIRTY$/m.test(out), linkedMain, main: linkedMain ?? top }
}

/** Where a new worktree for `branch` goes in a main checkout: `<main>/.worktrees/feat-x`. */
export function worktreeFolder(main: string, branch: string): string {
  return `${main}/.worktrees/${branch.replace(/\//g, '-')}`
}

/** The worktree that has the branch, or a new one from `main` at `dst`. */
async function worktreePlan(ops: SeatOps, branch: string, main: string, dst: string, sha: string, note?: string): Promise<BranchPlan> {
  const q = shellQuote(main)
  const list = await onSeat(ops, `git -C ${q} worktree list --porcelain`)
  const holder = parseWorktreeList(list.stdout).find((w) => w.branch === branch)
  if (holder) return { kind: 'other-worktree', dst: holder.path, main, ...(note ? { note } : {}), commit: await commitState(ops, holder.path, sha) }
  const local = await onSeat(ops, `git -C ${q} show-ref --verify --quiet ${shellQuote(`refs/heads/${branch}`)} && echo yes || echo no`)
  const c = await commitState(ops, main, sha)
  return { kind: 'worktree-add', dst, main, localBranch: local.stdout.trim() === 'yes', ...(note ? { note } : {}), commit: c === 'contains' ? 'present' : c }
}

/**
 * Where the branch lands on the target. Never switches the branch of a folder
 * other agents may be working in: the mapped folder is used only when it is
 * already on the branch, or is a clean linked worktree (made for this work).
 * A main checkout on another branch gets a worktree beside it instead.
 */
export async function planBranch(ops: SeatOps, git: GitPlan, dstTop: string, home: string): Promise<BranchPlan> {
  const here = await probeCheckout(ops, dstTop)
  if (here.state === 'notgit') throw new TermbusError(`${dstTop} exists on ${ops.machine} but is not a git checkout — move it aside first`)
  if (here.state === 'git') {
    if (here.branch === git.branch || (here.linkedMain !== null && !here.dirty)) {
      const onBranch = here.branch === git.branch
      const c = await commitState(ops, dstTop, git.sha)
      // on another branch, "contains" says nothing about the branch itself: it still needs a checkout
      return { kind: 'existing', dst: dstTop, onBranch, commit: !onBranch && c === 'contains' ? 'present' : c }
    }
    const note = `${ops.machine}'s ${basename(here.top)} is on ${here.branch || 'a detached HEAD'}${here.dirty ? ' with uncommitted changes' : ''}, so it is left alone`
    return worktreePlan(ops, git.branch, here.main, worktreeFolder(here.main, git.branch), git.sha, note)
  }
  if (git.mainTop) {
    const main = mapPath(git.mainTop, home, ops.reg.machines[ops.machine].home)
    const m = await probeCheckout(ops, main)
    if (m.state === 'git') return worktreePlan(ops, git.branch, m.main, dstTop, git.sha)
  }
  return { kind: 'clone', dst: dstTop }
}

/** One line for `--dry-run` and the report. */
export function describeBranchPlan(p: BranchPlan, branch: string, machine: string): string {
  const lead = 'note' in p && p.note ? `${p.note}; ` : ''
  const how = (c: CommitState) =>
    c === 'present' ? ' (the commit is already there: no fetch)' : c === 'missing' ? ` (commits sent over SSH (no GitHub login needed on ${machine}))` : ''
  switch (p.kind) {
    case 'existing':
      if (p.onBranch && p.commit === 'contains') return `${p.dst} on ${machine} is already on ${branch} and up to date — nothing to fetch or check out`
      return `${p.onBranch ? 'fast-forward' : 'check out'} ${branch} in ${p.dst} on ${machine}${how(p.commit)} (refused if it has uncommitted changes)`
    case 'other-worktree':
      if (p.commit === 'contains') return `${lead}${branch} is already checked out and up to date in ${p.dst} on ${machine} — use that folder`
      return `${lead}${branch} is already checked out in ${p.dst} on ${machine} — use that folder, fast-forward it if it has no uncommitted changes${how(p.commit)}`
    case 'worktree-add':
      return `${lead}add worktree ${p.dst} for ${branch} from ${p.main} on ${machine}${p.localBranch ? '' : ' (new branch)'}${how(p.commit)}`
    case 'clone':
      return `clone the repo into ${p.dst} on ${machine} (no copy of it there yet; if GitHub can't be reached from there, the repo is set up there and the commits sent over SSH (no GitHub login needed on ${machine})) and check out ${branch}`
  }
}

/** Branches that are never pushed by `move`: they are shared, so work goes on a feature branch. */
export const PROTECTED_BRANCHES = ['main', 'master', 'dev']

export type PushDecision = { push: boolean; line: string }

/**
 * Push only what origin does not have yet, and never a shared branch: the
 * default branch, main, master or dev. Fetches the branch first so "ahead"
 * is measured against origin as it is now.
 */
export async function pushDecision(run: Runner, git: GitPlan): Promise<PushDecision> {
  const g = (args: string[], timeoutMs = 30_000) => run('git', ['-C', git.top, ...args], { timeoutMs })
  const head = await g(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const defaultBranch = head.code === 0 ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, '') : null
  const shared = PROTECTED_BRANCHES.includes(git.branch) || git.branch === defaultBranch
  await g(['fetch', 'origin', git.branch], 120_000) // fails for a branch origin does not have: that is fine
  const onOrigin = (await g(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${git.branch}`])).code === 0
  const ahead = onOrigin ? Number((await g(['rev-list', '--count', `origin/${git.branch}..${git.branch}`])).stdout.trim()) || 0 : null
  if (shared) {
    if (ahead === 0) return { push: false, line: `${git.branch} is already on origin (not pushed: shared branch)` }
    throw new TermbusError(
      `${git.branch} is a shared branch and ${ahead === null ? 'is not on origin' : `has ${ahead} commit${ahead === 1 ? '' : 's'} origin does not have`} — ` +
        'termbus move never pushes it. Commit to a feature branch first (git switch -c <name>), then move',
    )
  }
  if (ahead === 0) return { push: false, line: `${git.branch} is already on origin` }
  return { push: true, line: ahead === null ? `push ${git.branch} (new on origin)` : `push ${git.branch} (${ahead} commit${ahead === 1 ? '' : 's'} ahead of origin)` }
}

/** The refusals that hold whatever the target looks like. */
export function checkSource(git: GitPlan, machine: string, o: { allowDirty?: boolean }): string[] {
  const log: string[] = []
  if (git.dirty && !o.allowDirty) {
    throw new TermbusError(
      `${git.top} has uncommitted changes — commit or stash them first (they would not come along), or pass --allow-dirty to move without them`,
    )
  }
  if (git.dirty) log.push(`uncommitted changes in ${git.top} stay on this Mac (--allow-dirty)`)
  if (git.branch === 'HEAD') throw new TermbusError(`${git.top} is on a detached HEAD — check out a branch first`)
  if (!git.remote) throw new TermbusError(`${git.top} has no origin remote, so ${machine} cannot get the branch`)
  return log
}

const lastLine = (s: string) => s.trim().split('\n').slice(-1)[0] ?? ''

/**
 * Bring the branch over: push it from here, then on the target use the
 * mapped checkout, a worktree that already has the branch, a new worktree
 * from the main checkout, or — only when the target has no copy of the repo —
 * a clone. Returns the folder actually used and a line per step.
 */
export async function syncBranch(
  ops: SeatOps,
  run: Runner,
  git: GitPlan,
  dstTop: string,
  o: { allowDirty?: boolean; home: string },
): Promise<{ log: string[]; dst: string }> {
  const log = checkSource(git, ops.machine, o)
  const decision = await pushDecision(run, git)
  if (decision.push) {
    const push = await run('git', ['-C', git.top, 'push', '-u', 'origin', git.branch], { timeoutMs: 120_000 })
    if (push.code !== 0) throw new TermbusError(`git push of ${git.branch} failed: ${lastLine(push.stderr)}`)
    log.push(`pushed ${git.branch}`)
  } else log.push(decision.line)
  const q = shellQuote
  const b = q(git.branch)
  const sha = q(git.sha)
  const plan = await planBranch(ops, git, dstTop, o.home)
  const fail = (what: string, r: { stderr: string }): never => {
    throw gitAuthError(ops.machine, r.stderr, `${what} failed`) ?? new TermbusError(`${what} on ${ops.machine} failed: ${lastLine(r.stderr)}`)
  }
  /** the commit not there yet: send it from here over SSH (the other Mac never asks GitHub) */
  const sendIfMissing = async (dir: string, c: CommitState) => {
    if (c !== 'missing') return false
    await sendCommits(run, ops, git, dir, o.home)
    log.push(`sent the commits of ${git.branch} to ${ops.machine} over SSH (no GitHub login needed there)`)
    return true
  }
  // once origin/<branch> exists there (sent, or fetched by a clone), the branch tracks it
  const track = (dir: string) => `(git -C ${q(dir)} branch --set-upstream-to=origin/${b} ${b} >/dev/null 2>&1 || true)`
  switch (plan.kind) {
    case 'clone': {
      const clone = await onSeat(ops, `${GIT_ENV}mkdir -p ${q(dirname(dstTop))} && git clone ${q(git.remote)} ${q(dstTop)}`, 10 * 60_000)
      if (clone.code === 0) {
        log.push(`cloned ${git.remote} into ${dstTop} on ${ops.machine}`)
        await sendIfMissing(dstTop, await commitState(ops, dstTop, git.sha))
      } else {
        // GitHub not reachable from there without its keychain: build the repo from here
        const init = await onSeat(
          ops,
          `test ! -e ${q(dstTop)} -o -z "$(ls -A ${q(dstTop)} 2>/dev/null)" && mkdir -p ${q(dstTop)} && git -C ${q(dstTop)} init -q && git -C ${q(dstTop)} remote add origin ${q(git.remote)}`,
        )
        if (init.code !== 0) fail(`setting up ${dstTop}`, init)
        await sendCommits(run, ops, git, dstTop, o.home)
        log.push(
          `git on ${ops.machine} can't reach GitHub over SSH (its login is in the macOS keychain); termbus sent the commits over SSH instead ` +
            `(${dstTop} has only ${git.branch}; a later \`git fetch\` there needs that Mac's own GitHub login)`,
        )
      }
      const co = await onSeat(
        ops,
        `cd ${q(dstTop)} && (git checkout -q ${b} 2>/dev/null || git checkout -q -b ${b} ${sha}) && git merge --ff-only ${sha} && ${track(dstTop)}`,
        5 * 60_000,
      )
      if (co.code !== 0) fail(`checking out ${git.branch}`, co)
      log.push(`checked out ${git.branch} in ${dstTop} on ${ops.machine}`)
      return { log, dst: dstTop }
    }
    case 'existing': {
      if (plan.onBranch && plan.commit === 'contains') {
        log.push(`${git.branch} in ${dstTop} on ${ops.machine} is already up to date`)
        return { log, dst: dstTop }
      }
      const st = await onSeat(ops, `git -C ${q(dstTop)} status --porcelain`)
      if (st.stdout.trim()) throw new TermbusError(`${dstTop} on ${ops.machine} has uncommitted changes — commit or stash them there first`)
      const sent = await sendIfMissing(dstTop, plan.commit)
      const co = await onSeat(
        ops,
        `cd ${q(dstTop)} && (git checkout ${b} 2>/dev/null || git checkout -b ${b} ${sha}) && git merge --ff-only ${sha}${sent ? ` && ${track(dstTop)}` : ''}`,
        5 * 60_000,
      )
      if (co.code !== 0) fail(`checking out ${git.branch}`, co)
      log.push(`${plan.onBranch ? 'fast-forwarded' : 'checked out'} ${git.branch} in ${dstTop} on ${ops.machine}`)
      return { log, dst: dstTop }
    }
    case 'other-worktree': {
      if (plan.note) log.push(plan.note)
      if (plan.commit === 'contains') {
        log.push(`${git.branch} is already checked out and up to date in ${plan.dst} on ${ops.machine} — using that folder`)
        return { log, dst: plan.dst }
      }
      await sendIfMissing(plan.main, plan.commit)
      const st = await onSeat(ops, `git -C ${q(plan.dst)} status --porcelain`)
      if (st.stdout.trim()) {
        log.push(`${git.branch} is already checked out in ${plan.dst} on ${ops.machine} — using that folder; it has uncommitted changes, so it was NOT fast-forwarded`)
      } else {
        const ff = await onSeat(ops, `git -C ${q(plan.dst)} merge --ff-only ${sha}`, 5 * 60_000)
        if (ff.code !== 0) fail(`fast-forwarding ${plan.dst}`, ff)
        log.push(`${git.branch} is already checked out in ${plan.dst} on ${ops.machine} — using that folder (fast-forwarded)`)
      }
      return { log, dst: plan.dst }
    }
    case 'worktree-add': {
      if (plan.note) log.push(plan.note)
      const sent = await sendIfMissing(plan.main, plan.commit)
      const add = plan.localBranch
        ? `git worktree add ${q(plan.dst)} ${b} && git -C ${q(plan.dst)} merge --ff-only ${sha}`
        : `git worktree add -b ${b} ${q(plan.dst)} ${sha}${sent ? ` && ${track(plan.dst)}` : ''}`
      const r = await onSeat(ops, `cd ${q(plan.main)} && mkdir -p ${q(dirname(plan.dst))} && ${add}`, 5 * 60_000)
      if (r.code !== 0) fail(`git worktree add for ${git.branch}`, r)
      log.push(`added worktree ${plan.dst} for ${git.branch} from ${plan.main} on ${ops.machine}`)
      return { log, dst: plan.dst }
    }
  }
}
