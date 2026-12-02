import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { defaultClock } from '../core/ask.js'
import { TermbusError } from '../core/errors.js'
import type { Backend } from '../core/types.js'
import { remapMarks, updateMarks } from '../core/marks.js'
import { remapMembers, updateOrg } from '../core/org.js'
import { extractPlacement, normalizePlacement, placementOrDefault, resolvePlacement, type Placement } from '../core/placement.js'
import { seatRegistry } from '../core/seats.js'
import { liveAgents, snapshotFile, terminalInstance } from '../restore/capture.js'
import { describeTree, planRestore, tabLayout, type LeafSpec } from '../restore/plan.js'
import { firstLeaf, type SplitTree } from '../restore/layout.js'
import { buildResumeArgv, launchScript, restoreShellLine, shellQuote } from '../restore/resume-command.js'
import { loadStore, pickGeneration } from '../restore/store.js'
import type { Generation, SavedAgent } from '../restore/types.js'

const USAGE =
  'usage: termbus restore [N | --generation N|name] [--dry-run] [--list] [--force]\n' +
  'Reopens the agent panes that were open before iTerm2 quit or the Mac\n' +
  'restarted, each resuming its own conversation. Agents already running are\n' +
  'skipped, so running it twice is harmless.\n' +
  '  --dry-run       show what would open, change nothing\n' +
  '  --list          list saved snapshots\n' +
  '  --generation N  restore a specific snapshot from --list (or just `termbus restore N`);\n' +
  '                  a pinned snapshot can be named instead (`termbus snapshot --pin <name>`)\n' +
  '  --force         also open agents skipped as "possibly running" (an agent running here\n' +
  '                  could not be identified); agents known to be running are still skipped\n' +
  '  --window        (default) each saved window in a new window; --tab [<window>]: as new tabs of\n' +
  '                  that window (number, or a pane label in it; default the front one)\n' +
  '  --on <machine>  reopen it on another Mac (transcripts, git branch and memory go along;\n' +
  '                  --allow-dirty, --overwrite as for `termbus move`)'

const when = (ms: number) => new Date(ms).toLocaleString()

const describe = (a: SavedAgent) =>
  `${a.kind.padEnd(6)} ${(a.sessionId ?? '?').slice(0, 8)}  ${a.cwd ?? '?'}${a.title ? `  "${a.title.slice(0, 40)}"` : ''}`

function printList(gens: Generation[], current: string | null): void {
  if (gens.length === 0) {
    console.log('no snapshots yet — run `termbus snapshot --install` to start remembering')
    return
  }
  console.log('GEN   SAVED                    AGENTS  ITERM RUN')
  for (const g of [...gens].reverse()) {
    const run = g.instance === current ? 'current' : 'earlier'
    console.log(`${String(g.id).padEnd(5)} ${when(g.lastSeenAt).padEnd(24)} ${String(g.agents.length).padEnd(7)} ${run}${g.pinned ? `  📌 ${g.pinned}` : ''}`)
  }
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * One restore at a time: two concurrent runs would both see the same
 * sessions as "not running" and open each twice. The lock names its owner's
 * pid; it is reclaimed only when that process is gone, and released only by
 * its owner.
 */
export function acquireLock(path: string, pid = process.pid): () => void {
  mkdirSync(dirname(path), { recursive: true })
  const owner = () => {
    try {
      return Number(readFileSync(path, 'utf8')) || null
    } catch {
      return null
    }
  }
  const held = owner()
  if (held !== null && held !== pid && pidAlive(held)) {
    throw new TermbusError('another `termbus restore` is running — wait for it to finish')
  }
  const tmp = `${path}.${pid}`
  writeFileSync(tmp, String(pid))
  try {
    if (held === null) linkSync(tmp, path) // atomic create; EEXIST if someone beat us
    else renameSync(tmp, path) // reclaim from a dead owner
  } catch {
    throw new TermbusError('another `termbus restore` is running — wait for it to finish')
  } finally {
    rmSync(tmp, { force: true })
  }
  if (owner() !== pid) throw new TermbusError('another `termbus restore` is running — wait for it to finish')
  return () => {
    if (owner() === pid) rmSync(path, { force: true })
  }
}

export async function cmdRestore(argv: string[]): Promise<void> {
  const ex = extractPlacement(argv, { required: 0, valued: ['--generation', '--on'] })
  if (ex.placement?.kind === 'split') {
    throw new TermbusError('--split opens one session; a snapshot has several — restore with --tab or --window (to split, use `termbus move`)')
  }
  const { values, positionals } = parseArgs({
    args: ex.rest,
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      list: { type: 'boolean' },
      force: { type: 'boolean' },
      generation: { type: 'string' },
      on: { type: 'string' },
      'allow-dirty': { type: 'boolean' },
      overwrite: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  if (values.on) return (await import('./move.js')).restoreOn({ ...values, generation: values.generation ?? positionals[0] }, ex.placement)
  const store = loadStore(snapshotFile())
  const instance = await terminalInstance()
  if (values.list) return printList(store.generations, instance)

  if (positionals.length > 1) throw new TermbusError(USAGE)
  const wanted = values.generation ?? positionals[0]
  let gen: Generation | null
  if (wanted) {
    gen =
      store.generations.find((g) => String(g.id) === wanted) ??
      [...store.generations].reverse().find((g) => g.pinned === wanted) ??
      null
    if (!gen) throw new TermbusError(`no snapshot ${wanted} — see \`termbus restore --list\``)
  } else {
    gen = pickGeneration(store, instance)
    if (!gen) {
      throw new TermbusError(
        store.generations.length === 0
          ? 'no snapshots yet — run `termbus snapshot --install` so there is something to restore next time'
          : 'nothing to restore from before this iTerm2 session started — see `termbus restore --list` and pick one with --generation N',
      )
    }
  }

  if (!wanted && gen.agents.length > 0) {
    const lastOfRun = [...store.generations].reverse().find((g) => g.instance === gen!.instance)
    if (lastOfRun && lastOfRun.agents.length === 0) {
      console.log(`that iTerm2 run ended with no agents open (a crash or logout?); using its last state that had them`)
    }
  }
  const backend = detectBackend()
  const release = values['dry-run'] ? () => {} : acquireLock(join(dirname(snapshotFile()), 'restore.lock'))
  try {
    await runRestore(backend, gen, !!values['dry-run'], !!values.force, normalizePlacement(placementOrDefault(ex.placement), seatRegistry(), null))
  } finally {
    release()
  }
}

async function runRestore(backend: Backend, gen: Generation, dryRun: boolean, force: boolean, placement: Placement = { kind: 'window' }): Promise<void> {
  // live = running anywhere on this Mac, found by process, not by pane list; pane
  // titles (when iTerm2 is up) identify Codex conversations
  const panes = backend.listPanesIfRunning ? await backend.listPanesIfRunning().catch(() => null) : null
  const paneTitles = new Map((panes ?? []).map((p) => [p.tty.replace(/^\/dev\//, ''), p.title]))
  const live = await liveAgents({ paneTitles })
  const plan = planRestore(gen, live.ids, force ? [] : live.uncertain)

  console.log(`snapshot ${gen.id}${gen.pinned ? ` (📌 ${gen.pinned})` : ''} from ${when(gen.lastSeenAt)}:`)
  if (!force && plan.skipped.some((s) => s.reason.startsWith('possibly running'))) {
    console.log('  (an agent running here could not be identified; --force opens these anyway)')
  }
  for (const s of plan.skipped) console.log(`  skip   ${describe(s.agent)}  (${s.reason})`)
  const lines = new Map<SavedAgent, string>()
  for (const a of plan.windows.flat(2)) {
    const { argv: cmd, dropped } = buildResumeArgv(a.kind, a.command, a.sessionId!)
    lines.set(a, restoreShellLine(a.cwd!, cmd))
    console.log(`  open   ${describe(a)}`)
    console.log(`         $ ${lines.get(a)}${dropped.length ? `   (not carried over: ${dropped.join(' ')})` : ''}`)
  }
  if (lines.size === 0) {
    console.log('nothing to open')
    return
  }
  const tabName = (saved: SavedAgent) => gen.tabs?.find((t) => t.windowIndex === saved.windowIndex && t.tabIndex === saved.tabIndex)?.title ?? null
  const tabs = plan.windows.map((win) => win.map((tab) => ({ ...tabLayout(gen.layout, tab), name: tabName(tab[0]) })))
  const leafLabel = (spec: LeafSpec) =>
    spec.agent ? `${spec.agent.kind} ${spec.agent.sessionId!.slice(0, 8)}` : `shell ${spec.cwd.split('/').pop()}`
  tabs.forEach((win, wi) =>
    win.forEach((tab, ti) =>
      console.log(
        `  window ${wi + 1} tab ${ti + 1}${tab.name ? ` "${tab.name}"` : ''}: ${describeTree(tab.tree, (i) => leafLabel(tab.leaves.get(i)!))}`,
      ),
    ),
  )
  // --tab: every restored tab goes into that window instead of new windows (checked before anything opens)
  const where = placement.kind === 'window' ? ({ kind: 'window' } as const) : resolvePlacement((await backend.listPanesIfRunning?.()) ?? [], placement, 'this Mac')
  console.log(`  opens ${where.kind === 'tab' ? `as new tabs of window ${where.windowIndex}` : 'in new windows'}`)
  if (dryRun) return

  if (!backend.createWindow || !backend.createTab || !backend.splitPane) {
    throw new TermbusError(`the ${backend.name} backend cannot create panes`)
  }
  const launchDir = join(dirname(snapshotFile()), 'launch')
  mkdirSync(launchDir, { recursive: true, mode: 0o700 })
  const shell = userInfo().shell || process.env.SHELL || '/bin/zsh'
  const opened: string[] = []
  let n = 0
  // each pane EXECUTES its own launch script: nothing is typed into a pane
  const optsFor = (spec: LeafSpec) => {
    const script = join(launchDir, `${spec.agent?.sessionId ?? `shell-${process.pid}-${n++}`}.sh`)
    const line = spec.agent ? lines.get(spec.agent)! : `cd ${shellQuote(spec.cwd)}`
    writeFileSync(script, launchScript(shell, line), { mode: 0o700 })
    chmodSync(script, 0o700)
    if (spec.agent) opened.push(spec.agent.sessionId!)
    return { command: /\s/.test(script) ? `"${script}"` : script, profile: spec.profile ?? undefined }
  }
  // saved pane id → new pane id, so department memberships and marks follow the agents
  const remap = new Map<string, string>()
  const placed = (spec: LeafSpec, paneId: string) => {
    if (spec.agent) remap.set(spec.agent.paneId, paneId)
  }
  const build = async (tree: SplitTree, pane: string, leaves: Map<number, LeafSpec>): Promise<void> => {
    if ('leaf' in tree) return
    const spec = leaves.get(firstLeaf(tree.b))!
    const created = await backend.splitPane!(pane, { ...optsFor(spec), stacked: tree.dir === 'h' })
    placed(spec, created)
    await build(tree.a, pane, leaves)
    await build(tree.b, created, leaves)
  }
  const names: Array<{ paneId: string; title: string }> = []
  for (const win of tabs) {
    let anchor: string | null = where.kind === 'tab' ? where.nearId : null // a pane in this window, for new tabs
    for (const { tree, leaves, name } of win) {
      const rootSpec = leaves.get(firstLeaf(tree))!
      const opts = optsFor(rootSpec)
      const root: string = anchor ? await backend.createTab(anchor, opts) : await backend.createWindow(opts)
      placed(rootSpec, root)
      if (name) names.push({ paneId: root, title: name })
      anchor ??= root
      await build(tree, root, leaves)
    }
  }
  console.log(`reopened ${opened.length} agent pane${opened.length === 1 ? '' : 's'}`)
  if (names.length > 0) {
    const failed = new Set(backend.setTabTitles ? await backend.setTabTitles(names) : names.map((n) => n.paneId))
    const unnamed = names.filter((n) => failed.has(n.paneId)).map((n) => `"${n.title}"`)
    if (unnamed.length > 0) console.error(`could not name ${unnamed.length} tab${unnamed.length === 1 ? '' : 's'} (iTerm2 Python API unavailable): ${unnamed.join(', ')}`)
    else console.log(`named ${names.length} tab${names.length === 1 ? '' : 's'}`)
  }
  if (remap.size > 0) {
    updateOrg((org) => remapMembers(org, remap))
    updateMarks((marks) => remapMarks(marks, remap))
  }
  // hold the lock until the agents are visibly running, so a second restore
  // started right now cannot mistake them for missing and open them again
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const now = await liveAgents().catch(() => null)
    if (now && opened.every((id) => now.ids.has(id))) return
    await defaultClock.sleep(1000)
  }
  console.error('some restored agents have not started yet — check their panes before restoring again')
}
