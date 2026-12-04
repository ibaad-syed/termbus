import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { agentDef } from '../core/agents.js'
import { TermbusError } from '../core/errors.js'
import { splitSeatTarget, type Registry } from '../core/machines.js'
import { agentProcessForTty } from '../core/occupant.js'
import { parseRemoteJson, relay, runTermbus } from '../core/remote.js'
import { resolveTarget } from '../core/resolve.js'
import { activeRunner, remoteContext, seatRegistry } from '../core/seats.js'
import { sourceTrust } from '../core/trust.js'
import {
  describePlacement,
  extractPlacement,
  normalizePlacement,
  placementArgs,
  placementOrDefault,
  resolvePlacement,
  type Placement,
  type ResolvedPlacement,
} from '../core/placement.js'
import type { Backend, CreatePaneOptions, Pane } from '../core/types.js'
import { carryAgents, defaultRoots, type MovableAgent, type MoveContext } from '../move/move.js'
import { mapPath } from '../move/transfer.js'
import { liveAgents, snapshotFile, terminalInstance } from '../restore/capture.js'
import { probeAgentIdentity } from '../restore/identity.js'
import { buildResumeArgv, launchScript, restoreShellLine } from '../restore/resume-command.js'
import { importGeneration, loadStore, saveStore } from '../restore/store.js'
import type { Generation } from '../restore/types.js'

const MOVE_USAGE =
  'usage: termbus move <pane> <machine> [--allow-dirty] [--overwrite] [--dry-run]\n' +
  'Continues a Claude or Codex conversation on another Mac: pushes the git branch,\n' +
  'copies the transcript (paths rewritten for that user) and the project memory,\n' +
  'and resumes it in a new iTerm2 window there. The pane here keeps running.'

function needRegistry(): Registry {
  const reg = seatRegistry()
  if (!reg) throw new TermbusError('no other Macs yet — add one with `termbus machine add <name> <ssh-target>`')
  return reg
}

function moveContext(reg: Registry, machine: string, v: { 'allow-dirty'?: boolean; overwrite?: boolean; 'dry-run'?: boolean }): MoveContext {
  if (!reg.machines[machine]) throw new TermbusError(`no machine "${machine}" — see \`termbus machine list\``)
  const home = homedir()
  return {
    reg,
    run: activeRunner(),
    machine,
    home,
    ...defaultRoots(home),
    allowDirty: v['allow-dirty'],
    overwrite: v.overwrite,
    dryRun: v['dry-run'],
    log: (l) => console.log(l),
  }
}

export async function cmdMove(argv: string[]): Promise<void> {
  const ex = extractPlacement(argv, { required: 2 })
  const { values, positionals } = parseArgs({
    args: ex.rest,
    options: {
      'allow-dirty': { type: 'boolean' },
      overwrite: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
  const [target, machineArg] = positionals
  if (values.help || !target || !machineArg) {
    console.log(MOVE_USAGE)
    if (!values.help) process.exitCode = 1
    return
  }
  const reg = needRegistry()
  const seat = splitSeatTarget(reg, target)
  if (seat.machine) throw new TermbusError(`${target} is on ${seat.machine} — run \`termbus move\` there`)
  const machine = machineArg.toLowerCase()
  const ctx = moveContext(reg, machine, values)
  const pane = resolveTarget(await detectBackend().listPanes(), seat.target)
  const proc = await agentProcessForTty(pane.tty)
  if (!proc) throw new TermbusError(`${pane.label} is not running an agent termbus can move (claude or codex)`)
  const id = await probeAgentIdentity(proc.kind, proc.pid)
  if (!id.sessionId || !id.cwd) throw new TermbusError(`could not tell which ${proc.kind} conversation ${pane.label} is running — nothing moved`)
  const agent: MovableAgent = { kind: proc.kind, sessionId: id.sessionId, cwd: id.cwd, command: proc.command }
  // where it opens there: checked before anything is copied
  const where = await targetPlacement(reg, machine, ex.placement)
  console.log(`${values['dry-run'] ? 'would move' : 'moving'} ${pane.label} (${proc.kind} ${id.sessionId.slice(0, 8)}, ${id.cwd}) → ${machine}, ${describePlacement(where, machine)}`)
  const { moved } = await carryAgents(ctx, [agent], { failFast: true })
  const m = moved[0]
  await carryTrust(reg, machine, moved, !!values['dry-run'])
  const open = [
    'open-agent', '--kind', m.kind, '--session', m.sessionId, '--cwd', m.dstCwd, '--command', m.dstCommand,
    ...placementArgs(where),
    ...(pane.title ? ['--title', pane.title] : []),
  ]
  if (values['dry-run']) {
    console.log(`  then on ${machine}: open it ${describePlacement(where, machine)} — termbus ${open.join(' ')}`)
    return
  }
  const res = await runTermbus(remoteContext(reg), machine, open, { timeoutMs: 60_000 })
  relay(res)
  if (res.code === 0) {
    console.log(
      `the pane here (${pane.label}) still runs its own copy — close it, or the two copies of this conversation will drift apart`,
    )
  }
}

/** Internal (called over SSH by `move`): open a resumed agent in a new iTerm2 window. */
export async function cmdOpenAgent(argv: string[]): Promise<void> {
  const ex = extractPlacement(argv, { required: 0, valued: ['--kind', '--session', '--cwd', '--command', '--title'] })
  const { values } = parseArgs({
    args: ex.rest,
    options: { kind: { type: 'string' }, session: { type: 'string' }, cwd: { type: 'string' }, command: { type: 'string' }, title: { type: 'string' } },
  })
  const kind = values.kind ?? ''
  const def = agentDef(kind)
  if (!def?.resume) throw new TermbusError(`cannot resume a "${kind}" conversation`)
  const session = values.session ?? ''
  if (!def.resume.sessionId.test(session)) throw new TermbusError(`invalid ${kind} session id "${session}"`)
  const cwd = values.cwd ?? ''
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new TermbusError(`no such directory on this Mac: ${cwd}`)
  const live = await liveAgents().catch(() => null)
  if (live?.ids.has(session)) throw new TermbusError(`${kind} ${session} is already running on this Mac — not opening a second copy`)
  const { argv: cmd, dropped } = buildResumeArgv(kind, values.command || kind, session)
  const line = restoreShellLine(cwd, cmd)
  const launchDir = join(dirname(snapshotFile()), 'launch')
  mkdirSync(launchDir, { recursive: true, mode: 0o700 })
  const script = join(launchDir, `${session}.sh`)
  writeFileSync(script, launchScript(userInfo().shell || process.env.SHELL || '/bin/zsh', line), { mode: 0o700 })
  chmodSync(script, 0o700)
  const backend = detectBackend()
  // the caller resolved the placement on this Mac's panes; resolve again (panes may have moved meanwhile)
  const placement = normalizePlacement(ex.placement ?? { kind: 'window' }, seatRegistry(), null)
  const where = placement.kind === 'window' ? ({ kind: 'window' } as const) : resolvePlacement(await backend.listPanes(), placement, 'this Mac')
  const opts = { command: /\s/.test(script) ? `"${script}"` : script }
  const opened = await openPlaced(backend, where, opts)
  // name the tab after the session, as restore does (not for a split: the tab is shared)
  if (values.title && where.kind !== 'split') await backend.setTabTitles?.([{ paneId: opened, title: values.title }]).catch(() => [])
  console.log(`opened ${kind} ${session.slice(0, 8)} ${describePlacement(where, 'this Mac').replace(/ on this Mac/, '')}: $ ${line}${dropped.length ? `   (not carried over: ${dropped.join(' ')})` : ''}`)
}

/** The generation to send: the one asked for, else the newest that had agents. */
export function pickForMove(gens: Generation[], wanted?: number | string): Generation | null {
  if (wanted !== undefined) {
    // an id, or the name of a pinned snapshot
    return gens.find((g) => String(g.id) === String(wanted)) ?? [...gens].reverse().find((g) => g.pinned === wanted) ?? null
  }
  for (let i = gens.length - 1; i >= 0; i--) if (gens[i].agents.length > 0) return gens[i]
  return null
}

/** The generation as the target seat should see it: moved agents with their new paths, the rest as shells. */
export function generationForSeat(
  gen: Generation,
  moved: Array<MovableAgent & { dstCwd: string; dstCommand: string }>,
  srcHome: string,
  dstHome: string,
  srcSeat: string,
): Generation {
  const bySession = new Map(moved.map((m) => [m.sessionId, m]))
  const agents = gen.agents.flatMap((a) => {
    const m = a.sessionId ? bySession.get(a.sessionId) : undefined
    return m ? [{ ...a, cwd: m.dstCwd, command: m.dstCommand }] : []
  })
  const layout = gen.layout?.map((p) => {
    const keep = p.sessionId && bySession.has(p.sessionId)
    return {
      ...p,
      cwd: p.cwd ? mapPath(p.cwd, srcHome, dstHome) : p.cwd,
      ...(keep || p.kind === 'shell' || p.kind === 'other' ? {} : { kind: 'shell' as const, sessionId: null }),
    }
  })
  return {
    ...gen,
    instance: `from:${srcSeat}`,
    agents,
    ...(layout ? { layout } : {}),
    seat: gen.seat ?? srcSeat,
    from: { seat: srcSeat, generation: gen.id },
  }
}

/** `termbus restore [--generation N] --on <machine>` */
export async function restoreOn(
  values: {
    on?: string
    generation?: string
    'dry-run'?: boolean
    'allow-dirty'?: boolean
    overwrite?: boolean
  },
  placement: Placement | null = null,
): Promise<void> {
  const reg = needRegistry()
  const machine = (values.on ?? '').toLowerCase()
  const ctx = moveContext(reg, machine, values)
  // where the snapshot opens there: checked before anything is copied
  const where = await targetPlacement(reg, machine, placement)
  console.log(`opens ${where.kind === 'tab' ? `as new tabs of window ${where.windowIndex} on ${machine}` : `in new windows on ${machine}`}`)
  const store = loadStore(snapshotFile())
  const gen = pickForMove(store.generations, values.generation)
  if (!gen) throw new TermbusError(values.generation ? `no snapshot ${values.generation} — see \`termbus restore --list\`` : 'no snapshot with agents to restore')
  console.log(`snapshot ${gen.id} → ${machine}:`)
  const movable: MovableAgent[] = []
  for (const a of gen.agents) {
    if (!agentDef(a.kind)?.resume || !a.sessionId || !a.cwd) console.log(`  skip   ${a.kind} ${a.title}  (cannot be resumed)`)
    else movable.push({ kind: a.kind, sessionId: a.sessionId, cwd: a.cwd, command: a.command })
  }
  const { moved, skipped } = await carryAgents(ctx, movable, { failFast: false })
  for (const s of skipped) console.log(`  skip   ${s.agent.kind} ${s.agent.sessionId.slice(0, 8)} ${s.agent.cwd}  (${s.reason})`)
  if (moved.length === 0) throw new TermbusError('nothing could be moved')
  await carryTrust(reg, machine, moved, !!values['dry-run'])
  const out = generationForSeat(gen, moved, ctx.home, reg.machines[machine].home, reg.self.seat)
  if (values['dry-run']) {
    console.log(`  would add it to ${machine}'s snapshots and restore ${moved.length} agent(s) there`)
    return
  }
  const rctx = remoteContext(reg)
  const imp = await runTermbus(rctx, machine, ['snapshot', '--import'], { input: JSON.stringify(out), timeoutMs: 30_000 })
  if (imp.code !== 0) throw new TermbusError(`${machine} could not take the snapshot: ${imp.stderr.trim().split('\n')[0] ?? ''}`)
  const { id } = parseRemoteJson<{ id: number }>(machine, imp)
  console.log(`  added as snapshot ${id} on ${machine} (its own snapshots kept; backup made)`)
  relay(await runTermbus(rctx, machine, ['restore', '--generation', String(id), ...(where.kind === 'tab' ? [`--tab=${where.nearId}`] : ['--window'])], { timeoutMs: 120_000 }))
}

/** `snapshot --import` (over SSH, from `restore --on`): add a generation from stdin after a backup. */
export async function importSnapshotFromStdin(): Promise<void> {
  let gen: Generation
  try {
    gen = JSON.parse(readFileSync(0, 'utf8')) as Generation
  } catch {
    throw new TermbusError('snapshot --import expects a generation as JSON on stdin')
  }
  if (!gen || !Array.isArray(gen.agents)) throw new TermbusError('snapshot --import: not a generation')
  const path = snapshotFile()
  if (existsSync(path)) copyFileSync(path, `${path}.bak-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`)
  const { store, id } = importGeneration(loadStore(path), gen, await terminalInstance())
  saveStore(path, store)
  console.log(JSON.stringify({ id }))
}

/** Open on this Mac where `where` says: a window, a tab of a window, or a split. Returns the new pane's id. */
export async function openPlaced(backend: Backend, where: ResolvedPlacement, opts: CreatePaneOptions): Promise<string> {
  if (where.kind === 'tab') {
    if (!backend.createTab) throw new TermbusError(`the ${backend.name} backend cannot open tabs`)
    return backend.createTab(where.nearId, opts)
  }
  if (where.kind === 'split') {
    if (!backend.splitPane) throw new TermbusError(`the ${backend.name} backend cannot split panes`)
    return backend.splitPane(where.paneId, { ...opts, stacked: where.horizontal })
  }
  if (!backend.createWindow) throw new TermbusError(`the ${backend.name} backend cannot create panes`)
  return backend.createWindow(opts)
}

/**
 * The placement for a session opening on another Mac: the flags (else the
 * openIn default), its names checked against that Mac's panes through the
 * same remote path \`list\` uses — so a wrong window or pane fails before
 * anything is copied.
 */
export async function targetPlacement(reg: Registry, machine: string, p: Placement | null): Promise<ResolvedPlacement> {
  const placement = normalizePlacement(placementOrDefault(p), reg, machine)
  if (placement.kind === 'window') return { kind: 'window' }
  const res = await runTermbus(remoteContext(reg), machine, ['list', '--here', '--json'], { timeoutMs: 15_000 })
  if (res.code !== 0) throw new TermbusError(`could not read ${machine}'s panes to place the session: ${res.stderr.trim().split('\n')[0] ?? ''}`, res.code)
  return resolvePlacement(parseRemoteJson<Pane[]>(machine, res), placement, machine)
}

/**
 * Folder trust goes along: a folder the user trusted here (or under a trusted
 * parent, as Claude Code decides) is marked trusted for the moved session's
 * folder there, so it does not stop at "Is this a project you trust?". A
 * folder not trusted here is left untrusted there: the agent will ask.
 */
export async function carryTrust(
  reg: Registry,
  machine: string,
  moved: Array<{ kind: string; cwd: string; dstCwd: string }>,
  dryRun: boolean,
  log: (l: string) => void = (l) => console.log(l),
): Promise<void> {
  const flags: string[] = []
  for (const m of moved) {
    const app = m.kind === 'codex' ? 'Codex' : 'Claude'
    const by = sourceTrust(m.kind, m.cwd)
    if (!by) {
      log(`  folder not trusted on ${reg.self.name}: ${app} will ask on ${machine}`)
      continue
    }
    log(`  ${dryRun ? 'carries' : 'carrying'} folder trust (trusted on ${reg.self.name}${by === m.cwd ? '' : ` via ${by}`}) → ${m.dstCwd}`)
    flags.push(`--${m.kind}`, m.dstCwd)
  }
  if (dryRun || flags.length === 0) return
  try {
    const r = await runTermbus(remoteContext(reg), machine, ['trust', ...flags, '--json'], { timeoutMs: 20_000 })
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0] || `exit ${r.code}`)
  } catch (e) {
    // not fatal: the agent asks the trust question there instead
    log(`  could not carry folder trust to ${machine} (${e instanceof Error ? e.message : String(e)}) — the agent will ask there`)
  }
}
