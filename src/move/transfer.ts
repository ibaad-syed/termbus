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
  o: { srcHome: string; dstHome: string; dstCwd: string; claudeRoot: string; codexRoot: string; sessionId: string },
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
    writeFileSync(dst, isText(buf) ? rewriteHome(buf.toString('utf8'), o.srcHome, o.dstHome) : buf)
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
  o: { srcHome: string; dstHome: string; dstCwd: string; claudeRoot: string; codexRoot: string; sessionId: string; overwrite?: boolean },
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
}

/** The repo at `cwd` on this seat, or null when it is not one. */
export async function localGit(run: Runner, cwd: string): Promise<GitPlan | null> {
  const top = await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 10_000 })
  if (top.code !== 0) return null
  const branch = await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10_000 })
  const remote = await run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { timeoutMs: 10_000 })
  const status = await run('git', ['-C', cwd, 'status', '--porcelain'], { timeoutMs: 30_000 })
  return {
    top: top.stdout.trim(),
    branch: branch.stdout.trim(),
    remote: remote.code === 0 ? remote.stdout.trim() : '',
    dirty: status.stdout.trim().length > 0,
  }
}

/**
 * Bring the branch over: push it from here, then on the target clone the
 * repo if it is missing, refuse a dirty tree there, and check the branch out
 * fast-forward only. Returns a line per step for the report.
 */
export async function syncBranch(
  ops: SeatOps,
  run: Runner,
  git: GitPlan,
  dstTop: string,
  o: { allowDirty?: boolean },
): Promise<string[]> {
  const log: string[] = []
  if (git.dirty && !o.allowDirty) {
    throw new TermbusError(
      `${git.top} has uncommitted changes — commit or stash them first (they would not come along), or pass --allow-dirty to move without them`,
    )
  }
  if (git.dirty) log.push(`uncommitted changes in ${git.top} stay on this Mac (--allow-dirty)`)
  if (git.branch === 'HEAD') throw new TermbusError(`${git.top} is on a detached HEAD — check out a branch first`)
  if (!git.remote) throw new TermbusError(`${git.top} has no origin remote, so ${ops.machine} cannot get the branch`)
  const push = await run('git', ['-C', git.top, 'push', '-u', 'origin', git.branch], { timeoutMs: 120_000 })
  if (push.code !== 0) throw new TermbusError(`git push of ${git.branch} failed: ${push.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
  log.push(`pushed ${git.branch}`)
  const q = shellQuote
  const exists = await onSeat(ops, `test -d ${q(`${dstTop}/.git`)} && echo yes || echo no`)
  if (exists.stdout.trim() !== 'yes') {
    const clone = await onSeat(ops, `mkdir -p ${q(dirname(dstTop))} && git clone ${q(git.remote)} ${q(dstTop)}`, 10 * 60_000)
    if (clone.code !== 0) throw new TermbusError(`git clone on ${ops.machine} failed: ${clone.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
    log.push(`cloned ${git.remote} into ${dstTop} on ${ops.machine}`)
  } else {
    const st = await onSeat(ops, `git -C ${q(dstTop)} status --porcelain`)
    if (st.stdout.trim()) {
      throw new TermbusError(`${dstTop} on ${ops.machine} has uncommitted changes — commit or stash them there first`)
    }
  }
  const co = await onSeat(
    ops,
    `cd ${q(dstTop)} && git fetch origin ${q(git.branch)} && (git checkout ${q(git.branch)} 2>/dev/null || git checkout -b ${q(git.branch)} --track origin/${q(git.branch)}) && git merge --ff-only origin/${q(git.branch)}`,
    5 * 60_000,
  )
  if (co.code !== 0) {
    throw new TermbusError(`checking out ${git.branch} on ${ops.machine} failed: ${co.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
  }
  log.push(`checked out ${git.branch} in ${dstTop} on ${ops.machine}`)
  return log
}
