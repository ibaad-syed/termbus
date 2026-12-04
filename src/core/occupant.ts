import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { agentForCommand, isAgentKind } from './agents.js'
import { readConfig } from './config.js'
import { applyMarkToOccupant, loadMarks, type ForegroundProc, type Marks } from './marks.js'
import type { AgentKind, Occupant, Pane } from './types.js'

const execFileP = promisify(execFile)

// powershell/pwsh/cmd: the Windows host's panes (src/host/winprocs.ts names processes this way)
const SHELLS = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'tcsh', 'csh', 'ksh', 'nu', 'powershell', 'pwsh', 'cmd'])

interface PsRow {
  pid: number
  ppid: number
  stat: string
  command: string
}

function parsePs(psOutput: string): PsRow[] {
  return psOutput
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const withPpid = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)
      if (withPpid) {
        return [
          { pid: Number(withPpid[1]), ppid: Number(withPpid[2]), stat: withPpid[3], command: withPpid[4] },
        ]
      }
      const noPpid = line.match(/^(\d+)\s+(\S+)\s+(.*)$/)
      return noPpid
        ? [{ pid: Number(noPpid[1]), ppid: -1, stat: noPpid[2], command: noPpid[3] }]
        : []
    })
}

function commandBase(command: string): string {
  const first = command.split(/\s+/)[0] ?? ''
  const base = first.split('/').pop() ?? first
  return base.replace(/^-/, '') // login shells appear as "-zsh"
}

/** The pane's foreground program: the non-shell process launched directly
 *  from the pane's shell. null when only a shell (or nothing) is in front. */
export function foregroundProcess(psOutput: string): { pid: number; command: string } | null {
  const rows = parsePs(psOutput)
  const fg = rows.filter((r) => r.stat.includes('+') && !r.command.startsWith('login '))
  const nonShell = fg.filter((r) => !SHELLS.has(commandBase(r.command)))
  if (nonShell.length === 0) return null
  // The TUI (claude/codex/vim) is launched directly from the pane's shell, so
  // its ppid is a shell pid; its own children (mcp servers, node helpers) are
  // parented by the TUI instead. Prefer shell-parented rows to stay correct
  // under pid wraparound, where a child can hold a lower pid than the TUI.
  const shellPids = new Set(rows.filter((r) => SHELLS.has(commandBase(r.command))).map((r) => r.pid))
  const shellParented = nonShell.filter((r) => shellPids.has(r.ppid))
  const candidates = shellParented.length > 0 ? shellParented : nonShell
  const primary = candidates.reduce((a, b) => (a.pid < b.pid ? a : b))
  return { pid: primary.pid, command: primary.command }
}

export function classifyPs(psOutput: string): Occupant {
  const rows = parsePs(psOutput)
  const fg = rows.filter((r) => r.stat.includes('+') && !r.command.startsWith('login '))
  if (fg.length === 0) return { kind: 'unknown', command: null }
  const primary = foregroundProcess(psOutput)
  if (!primary) return { kind: 'shell', command: null }
  const agent = agentForCommand(primary.command)
  if (agent) return { kind: agent.id, command: primary.command }
  return { kind: 'command', command: primary.command }
}

/** The agent in front of a pane (by process, see the agent registry), with its pid; null otherwise. */
export async function agentProcessForTty(
  tty: string,
): Promise<{ kind: AgentKind; pid: number; command: string } | null> {
  const stdout = await psTty(tty)
  if (stdout === null) return null
  const occ = classifyPs(stdout)
  const fg = foregroundProcess(stdout)
  if (!isAgentKind(occ.kind) || !fg) return null
  return { kind: occ.kind, pid: fg.pid, command: fg.command }
}

export async function occupantForTty(tty: string): Promise<Occupant> {
  const out = await psTty(tty)
  return out === null ? { kind: 'unknown', command: null } : classifyPs(out)
}

/** The process start time as ps renders it, in UTC and in local time (pid reuse guard). */
export async function processStart(pid: number): Promise<string[] | null> {
  if (process.platform === 'win32') return null // no ps; marks there bind to the command line only
  const out: string[] = []
  for (const env of [{ ...process.env, TZ: 'UTC' }, process.env]) {
    try {
      const { stdout } = await execFileP('ps', ['-o', 'lstart=', '-p', String(pid)], { env })
      if (stdout.trim()) out.push(stdout.trim())
    } catch {
      // process gone
    }
  }
  return out.length > 0 ? out : null
}

async function psTty(tty: string): Promise<string | null> {
  if (process.platform === 'win32') {
    // no ttys on Windows: the host that owns the pane reads its process tree
    const { detectBackend } = await import('../backends/detect.js')
    const out = await detectBackend().paneProcesses?.(tty).catch(() => null)
    return out ? out : null
  }
  try {
    const { stdout } = await execFileP('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'pid=,ppid=,stat=,command='])
    return stdout
  } catch {
    return null // ps exits 1 when tty has no processes
  }
}

/** The program in front of a pane, with its start time — what a mark binds to. */
export async function foregroundForTty(tty: string): Promise<ForegroundProc | null> {
  const out = await psTty(tty)
  const fg = out ? foregroundProcess(out) : null
  return fg ? { pid: fg.pid, command: fg.command, start: await processStart(fg.pid) } : null
}

/**
 * A pane's occupant: process detection, overridden by a manual mark
 * (`termbus mark`) while the mark still describes the program in front.
 */
export async function occupantForPane(
  pane: Pick<Pane, 'id' | 'tty'>,
  marks: Marks = loadMarks(),
  ctx?: { allowExec: boolean },
): Promise<Occupant & { marked?: true }> {
  const out = await psTty(pane.tty)
  if (out === null) return { kind: 'unknown', command: null }
  const occ = classifyPs(out)
  const mark = marks[pane.id]
  if (!mark) return occ
  const p = foregroundProcess(out)
  const fg = p ? { pid: p.pid, command: p.command, start: mark.start?.length ? await processStart(p.pid) : null } : null
  return applyMarkToOccupant(occ, mark, fg, ctx ?? { allowExec: readConfig().allowExec === true })
}
