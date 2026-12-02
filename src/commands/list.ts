import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { agentScreenState, type AgentScreenState } from '../core/idle.js'
import { occupantForPane } from '../core/occupant.js'
import { departmentOf, loadOrg } from '../core/org.js'
import { isAgentKind } from '../core/agents.js'
import { otherSeats, type Registry } from '../core/machines.js'
import { parseRemoteJson, runTermbus, type RemoteContext } from '../core/remote.js'
import { activeRunner, explainOldRemote, remoteContext, seatRegistry } from '../core/seats.js'
import { MachineTimeoutError, sshRun } from '../core/remote.js'
import { TermbusError } from '../core/errors.js'
import { classifyRemoteFailure, consoleUser, itermRunning, seatStatusText } from '../machine/automation.js'

export interface ListedPane {
  id: string
  label: string
  title: string
  tty: string
  isSelf: boolean
  occupant: string
  marked: boolean
  state: AgentScreenState | null
  department?: string | null
  /** set when several seats are listed */
  machine?: string
  target?: string
  [k: string]: unknown
}

export type SeatStatus = 'offline' | 'waiting' | 'denied' | 'not-running' | 'no-console' | 'error'

export type SeatListing =
  | { machine: string; panes: ListedPane[] }
  | { machine: string; offline: true; status: SeatStatus; error: string }

/** Every other seat's panes, in parallel; a seat that does not answer is reported offline. */
export async function listOtherSeats(ctx: RemoteContext, timeoutMs = 12_000): Promise<SeatListing[]> {
  return Promise.all(
    otherSeats(ctx.reg).map(async (machine): Promise<SeatListing> => {
      try {
        const res = explainOldRemote(machine, await runTermbus(ctx, machine, ['list', '--here', '--json'], { timeoutMs }))
        if (res.code !== 0) {
          // SSH got there: say what stopped termbus, not "offline"
          const why = classifyRemoteFailure(res.stderr)
          const error = res.stderr.trim().split('\n')[0] || `exit ${res.code}`
          return why ? { machine, offline: true, status: why, error: seatStatusText(machine, why) } : { machine, offline: true, status: 'error', error }
        }
        const panes = parseRemoteJson<ListedPane[]>(machine, res)
        return { machine, panes: panes.map((p) => ({ ...p, isSelf: false, machine, target: `${machine}:${p.label}` })) }
      } catch (e) {
        if (e instanceof MachineTimeoutError) {
          // connected but no answer (an older termbus there hung on the Automation prompt?): is SSH itself fine?
          const alive = await sshRun(ctx, machine, 'true', { timeoutMs: 5000 }).then((r) => r.code === 0, () => false)
          if (alive) return { machine, offline: true, status: 'waiting', error: seatStatusText(machine, 'waiting') }
        }
        return { machine, offline: true, status: 'offline', error: e instanceof Error ? e.message : String(e) }
      }
    }),
  )
}

const row = (p: ListedPane, label: string) => {
  const state = p.state === 'awaiting-input' ? 'input!' : (p.state ?? '-')
  const title = p.title.length > 46 ? `${p.title.slice(0, 45)}…` : p.title
  return `${label.padEnd(10)} ${(p.marked ? `${p.occupant}*` : p.occupant).padEnd(9)} ${state.padEnd(7)} ${p.tty.replace('/dev/', '').padEnd(10)} ${title}${p.isSelf ? '  (self)' : ''}`
}

/** The text table across seats: a MACHINE column, other seats' labels written as targets. */
export function formatSeatTable(reg: Registry, local: ListedPane[], others: SeatListing[]): string[] {
  const all: Array<{ machine: string; pane: ListedPane; label: string }> = [
    ...local.map((p) => ({ machine: reg.self.name, pane: p, label: p.label })),
    ...others.flatMap((s) => ('panes' in s ? s.panes.map((p) => ({ machine: s.machine, pane: p, label: p.target ?? p.label })) : [])),
  ]
  const w = Math.max(7, reg.self.name.length, ...others.map((s) => s.machine.length))
  const lw = Math.max(10, ...all.map((x) => x.label.length))
  const lines = [`${'MACHINE'.padEnd(w)} ${'LABEL'.padEnd(lw)} OCCUPANT  STATE   TTY        TITLE`]
  for (const x of all) lines.push(`${x.machine.padEnd(w)} ${row(x.pane, x.label.padEnd(lw))}`)
  for (const s of others) {
    if (!('offline' in s)) continue
    lines.push(s.status === 'offline' || s.status === 'error' ? `${s.machine.padEnd(w)} ${s.status.padEnd(8)} — ${s.error}` : `${s.machine.padEnd(w)} ${s.error}`)
  }
  return lines
}

export async function cmdList(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, here: { type: 'boolean' } } })
  const reg = values.here ? null : seatRegistry()
  const backend = detectBackend()
  if (values.here && process.env.SSH_CONNECTION) await assertDrivable()
  const remote = reg && otherSeats(reg).length > 0 ? listOtherSeats(remoteContext(reg)) : null
  const panes = await backend.listPanes()
  const org = loadOrg()
  const enriched = await Promise.all(
    panes.map(async (p) => {
      const occ = await occupantForPane(p)
      let state: AgentScreenState | null = null
      if (isAgentKind(occ.kind)) {
        try {
          state = agentScreenState(occ.kind, await backend.readScreen(p.id))
        } catch {
          // pane may have closed between list and read; leave state unknown
        }
      }
      return { ...p, occupant: occ.kind, marked: occ.marked === true, occupantCommand: occ.command, state, busy: state === 'busy', department: departmentOf(org, p.id)?.name ?? null }
    }),
  )
  if (reg && remote) {
    const others = await remote
    if (values.json) {
      const local = enriched.map((p) => ({ ...p, machine: reg.self.name, target: p.label }))
      console.log(JSON.stringify([...local, ...others.flatMap((s) => ('panes' in s ? s.panes : []))], null, 2))
      for (const s of others) if ('offline' in s) console.error(`termbus: ${s.machine} ${s.status === 'offline' ? 'offline — ' : ''}${s.error}`)
      return
    }
    for (const l of formatSeatTable(reg, enriched, others)) console.log(l)
    if (enriched.some((p) => p.marked)) console.log('* marked with `termbus mark` (unmark: termbus unmark <target>)')
    return
  }
  if (values.json) {
    console.log(JSON.stringify(enriched, null, 2))
    return
  }
  console.log('LABEL      OCCUPANT  STATE   TTY        TITLE')
  for (const p of enriched) console.log(row(p, p.label))
  if (enriched.some((p) => p.marked)) console.log('* marked with `termbus mark` (unmark: termbus unmark <target>)')
}

/**
 * Another seat is asking over SSH: never launch iTerm2 for it, and say plainly
 * when no one is at this Mac or iTerm2 is closed (shown there as the seat's status).
 */
async function assertDrivable(): Promise<void> {
  const run = activeRunner()
  if ((await consoleUser(run)) === 'root') throw new TermbusError('no one is logged in at this Mac\'s screen — termbus needs a logged-in user with iTerm2 open', 7)
  if (!(await itermRunning(run))) throw new TermbusError('iTerm2 is not running on this Mac — open it there', 7)
}
