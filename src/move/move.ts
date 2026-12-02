import { join, relative } from 'node:path'
import { TermbusError } from '../core/errors.js'
import type { Registry } from '../core/machines.js'
import type { Runner } from '../core/remote.js'
import type { AgentKind } from '../core/types.js'
import {
  findClaudeTranscript,
  findCodexTranscript,
  checkSource,
  describeBranchPlan,
  localGit,
  planBranch,
  pushDecision,
  remoteGitAuthWarning,
  mapPath,
  sendProjectMemory,
  sendTranscript,
  syncBranch,
  type GitPlan,
  type SeatOps,
} from './transfer.js'

/** One conversation to carry over: what restore records about an agent. */
export interface MovableAgent {
  kind: AgentKind
  sessionId: string
  cwd: string
  command: string
}

export interface MoveContext {
  reg: Registry
  run: Runner
  machine: string
  /** this user's home */
  home: string
  claudeRoot: string
  codexRoot: string
  allowDirty?: boolean
  overwrite?: boolean
  dryRun?: boolean
  log: (line: string) => void
}

export interface MovedAgent extends MovableAgent {
  /** where it lives on the target */
  dstCwd: string
  /** the original command with its binary path mapped to the target home */
  dstCommand: string
}

export function seatOps(ctx: MoveContext): SeatOps {
  return { reg: ctx.reg, run: ctx.run, machine: ctx.machine, home: ctx.home }
}

/** The command line with its binary mapped (`/Users/a/.local/bin/claude` → `/Users/b/…`). */
export function mapCommand(command: string, srcHome: string, dstHome: string): string {
  const [bin, ...rest] = command.trim().split(/\s+/)
  return [mapPath(bin, srcHome, dstHome), ...rest].join(' ')
}

/**
 * Carry agents to another seat. Git is synced once per repo; an agent whose
 * repo cannot be brought over is skipped with the reason (a whole `move`
 * fails instead, since it has one agent). Returns what arrived.
 */
export async function carryAgents(
  ctx: MoveContext,
  agents: MovableAgent[],
  opts: { failFast: boolean },
): Promise<{ moved: MovedAgent[]; skipped: Array<{ agent: MovableAgent; reason: string }> }> {
  const entry = ctx.reg.machines[ctx.machine]
  if (!entry) throw new TermbusError(`no machine "${ctx.machine}" — see \`termbus machine list\``)
  const dstHome = entry.home
  const ops = seatOps(ctx)
  const moved: MovedAgent[] = []
  const skipped: Array<{ agent: MovableAgent; reason: string }> = []
  // per repo: the folder it lands in on the target (a worktree may already hold the branch elsewhere)
  const repos = new Map<string, { ok: true; dst: string } | { ok: false; reason: string }>()
  for (const a of agents) {
    try {
      if (a.kind !== 'claude' && a.kind !== 'codex') throw new TermbusError(`${a.kind} conversations cannot be moved (claude and codex can)`)
      const t =
        a.kind === 'claude' ? findClaudeTranscript(ctx.claudeRoot, a.sessionId, a.cwd) : findCodexTranscript(ctx.codexRoot, a.sessionId)
      if (!t) throw new TermbusError(`the ${a.kind} transcript of ${a.sessionId} was not found on this Mac`)
      let dstCwd = mapPath(a.cwd, ctx.home, dstHome)
      let tops: { srcTop: string; dstTop: string } | null = null
      const git: GitPlan | null = await localGit(ctx.run, a.cwd)
      if (git) {
        let state = repos.get(git.top)
        if (!state) {
          const dstTop = mapPath(git.top, ctx.home, dstHome)
          try {
            if (ctx.dryRun) {
              checkSource(git, ctx.machine, { allowDirty: ctx.allowDirty })
              const push = await pushDecision(ctx.run, git)
              const plan = await planBranch(ops, git, dstTop, ctx.home)
              ctx.log(`  git: ${push.line}, then ${describeBranchPlan(plan, git.branch, ctx.machine)}`)
              const warn = await remoteGitAuthWarning(ops, plan, git)
              if (warn) ctx.log(`  ${warn}`)
              state = { ok: true, dst: plan.dst }
            } else {
              const r = await syncBranch(ops, ctx.run, git, dstTop, { allowDirty: ctx.allowDirty, home: ctx.home })
              for (const l of r.log) ctx.log(`  git: ${l}`)
              state = { ok: true, dst: r.dst }
            }
          } catch (e) {
            state = { ok: false, reason: e instanceof Error ? e.message : String(e) }
          }
          repos.set(git.top, state)
        }
        if (!state.ok) throw new TermbusError(state.reason)
        // the agent's place inside the repo, under the folder actually used
        const rel = relative(git.top, a.cwd)
        dstCwd = rel && !rel.startsWith('..') ? join(state.dst, rel) : state.dst
        tops = { srcTop: git.top, dstTop: state.dst }
      } else {
        ctx.log(`  ${a.cwd} is not a git repo — ${ctx.machine} needs ${dstCwd} to exist`)
      }
      const o = { srcHome: ctx.home, dstHome, dstCwd, claudeRoot: ctx.claudeRoot, codexRoot: ctx.codexRoot, sessionId: a.sessionId, overwrite: ctx.overwrite, ...(tops ?? {}) }
      if (ctx.dryRun) ctx.log(`  copy ${t.file}${t.folder ? ' (+ tool results)' : ''} → ${ctx.machine} (paths ${ctx.home} → ${dstHome})`)
      else ctx.log(`  transcript → ${ctx.machine}:~/${await sendTranscript(ops, t, o)}`)
      if (a.kind === 'claude') {
        if (ctx.dryRun) ctx.log(`  copy project memory (missing files only)`)
        else {
          const n = await sendProjectMemory(ops, { claudeRoot: ctx.claudeRoot, srcCwd: a.cwd, dstCwd })
          if (n) ctx.log(`  project memory → ${ctx.machine} (${n} entr${n === 1 ? 'y' : 'ies'}, existing files kept)`)
        }
      }
      moved.push({ ...a, dstCwd, dstCommand: mapCommand(a.command, ctx.home, dstHome) })
    } catch (e) {
      if (opts.failFast) throw e
      skipped.push({ agent: a, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return { moved, skipped }
}

export function defaultRoots(home: string, env: Record<string, string | undefined> = process.env) {
  return { claudeRoot: env.TERMBUS_CLAUDE_ROOT ?? join(home, '.claude'), codexRoot: env.TERMBUS_CODEX_ROOT ?? join(home, '.codex', 'sessions') }
}
