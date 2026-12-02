import { execFile } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { defaultClock } from '../core/ask.js'
import { TermbusError } from '../core/errors.js'
import { installLaunchAgent, uninstallLaunchAgent } from '../core/launchd.js'
import { SNAPSHOT_ARGS, SNAPSHOT_LABEL, writeAutosaveState } from '../restore/autosave.js'
import { captureState, liveAgents, snapshotFile, terminalInstance } from '../restore/capture.js'
import { planRestore } from '../restore/plan.js'
import { loadStore, pickGeneration, recordGeneration, saveStore } from '../restore/store.js'
import type { SnapshotStore } from '../restore/types.js'
import type { LiveAgents } from '../restore/capture.js'
import { loadRegistry } from '../core/machines.js'

const execFileP = promisify(execFile)
const LABEL = SNAPSHOT_LABEL
const USAGE =
  'usage: termbus snapshot [--pin NAME] [--watch] [--interval S] [--install|--uninstall]\n' +
  'Remembers which agent panes are open and which conversation each runs,\n' +
  'so `termbus restore` can bring them back after a restart.\n' +
  '  --pin NAME   save now and keep this state forever under NAME (`termbus restore NAME`)\n' +
  '  --watch      keep snapshotting every --interval seconds (default 15)\n' +
  '  --install    run --watch in the background at login (launchd)\n' +
  '  --uninstall  remove the background service and keep it off\n' +
  'Background snapshots turn on by themselves the first time termbus runs.'

/**
 * How many agents from before the terminal restarted are not running now.
 * Only meaningful on the first snapshot of a new terminal instance (before it
 * is recorded); 0 otherwise.
 */
export function isNewInstance(store: SnapshotStore, instance: string): boolean {
  const last = store.generations[store.generations.length - 1]
  return !!last && last.instance !== instance
}

export function agentsToRestore(store: SnapshotStore, instance: string, live: LiveAgents): number {
  if (!isNewInstance(store, instance)) return 0
  const gen = pickGeneration(store, instance)
  return gen ? planRestore(gen, live.ids, live.uncertain).windows.flat(2).length : 0
}

async function notify(message: string): Promise<void> {
  // Notification Center via standard additions — does not touch iTerm2
  const script = `display notification ${JSON.stringify(message)} with title "termbus"`
  await execFileP('osascript', ['-e', script]).catch(() => {})
}

/**
 * One snapshot. Returns the number of agents seen, or null if iTerm2 is not
 * running (or quit/restarted mid-capture — that capture is discarded).
 * `notifyRestart`: on the first snapshot of a new iTerm2 run, post a
 * notification if agents from before are missing.
 */
async function takeSnapshot(notifyRestart: boolean): Promise<number | null> {
  const instance = await terminalInstance()
  if (!instance) return null // never launch iTerm2 just to look at it
  const state = await captureState(detectBackend())
  if (!state || (await terminalInstance()) !== instance) return null
  const { agents, layout, tabs } = state
  const path = snapshotFile()
  const store = loadStore(path)
  if (notifyRestart && isNewInstance(store, instance)) {
    const n = agentsToRestore(store, instance, await liveAgents())
    if (n > 0) await notify(`${n} agent${n === 1 ? ' was' : 's were'} open before iTerm restarted. Run: termbus restore`)
  }
  // the seat goes in only once this Mac has other seats: a one-seat install
  // writes exactly what it always did
  const seat = loadRegistry()?.self.seat
  saveStore(path, recordGeneration(store, { instance, agents, layout, tabs, now: Date.now(), ...(seat ? { seat } : {}) }))
  return agents.length
}

export async function cmdSnapshot(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      watch: { type: 'boolean' },
      interval: { type: 'string' },
      install: { type: 'boolean' },
      pin: { type: 'string' },
      uninstall: { type: 'boolean' },
      import: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  const interval = values.interval ? Number(values.interval) : 15
  if (!Number.isFinite(interval) || interval < 2) throw new TermbusError('--interval must be a number of seconds ≥ 2')

  if (values.import) return (await import('./move.js')).importSnapshotFromStdin()
  if (values.uninstall) {
    await uninstallLaunchAgent(LABEL)
    writeAutosaveState('off')
    console.log('background snapshots stopped (launchd service removed)')
    return
  }
  if (values.install) {
    const args = values.interval ? ['snapshot', '--watch', '--interval', String(interval)] : SNAPSHOT_ARGS
    const log = await installLaunchAgent(LABEL, args, 'snapshot.log')
    writeAutosaveState('on')
    console.log(`background snapshots every ${interval}s, starting at login (log: ${log})`)
    console.log('after a restart, run: termbus restore')
    return
  }
  if (!values.watch) {
    const n = await takeSnapshot(false)
    if (n === null) throw new TermbusError('iTerm2 is not running — nothing to snapshot')
    if (values.pin !== undefined) {
      const name = values.pin.trim()
      if (!name || /^\d+$/.test(name)) throw new TermbusError('--pin needs a name that is not just a number')
      const path = snapshotFile()
      const store = loadStore(path)
      const last = store.generations[store.generations.length - 1]
      // a name is one snapshot: pinning it again moves it to the current state
      saveStore(path, {
        ...store,
        generations: store.generations.map((g) => (g === last ? { ...g, pinned: name } : g.pinned === name ? { ...g, pinned: undefined } : g)),
      })
      console.log(`saved ${n} agent pane${n === 1 ? '' : 's'} as 📌 ${name} (snapshot ${last.id}); bring it back with: termbus restore ${name}`)
      return
    }
    console.log(`saved ${n} agent pane${n === 1 ? '' : 's'} → ${snapshotFile()}`)
    return
  }
  console.log(`snapshotting every ${interval}s → ${snapshotFile()} (Ctrl-C to stop)`)
  // this process IS the service: its own iTerm2 calls go straight to osascript
  process.env.TERMBUS_DIRECT = '1'
  await serveRequests()
  let lastMemorySync = 0
  let memoryEvery = 0 // first round right away
  for (;;) {
    try {
      await takeSnapshot(true)
    } catch (err) {
      console.error(`${new Date().toISOString()} snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    // shared memory rides on this service: once a minute, only when
    // `termbus memory share` turned it on (memory.json exists)
    if (Date.now() - lastMemorySync >= memoryEvery) {
      lastMemorySync = Date.now()
      // a minute, give or take: two Macs started together drift apart instead of colliding every round
      memoryEvery = 60_000 + Math.floor(Math.random() * 20_000)
      try {
        const { runSync } = await import('./memory.js')
        const r = await runSync()
        for (const p of r ? [...r.folds, ...r.peers] : []) {
          if (p.error) console.error(`memory sync ${p.pair}: ${p.error}`)
          else if (p.actions.length) console.log(`memory sync ${p.pair}: ${p.actions.length} change(s)`)
        }
      } catch (err) {
        console.error(`memory sync failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    await defaultClock.sleep(interval * 1000)
  }
}

/**
 * Serve the iTerm2 calls of commands reached over SSH (another seat's
 * termbus): this launchd job is what macOS lets control iTerm2 here. Never
 * fatal: snapshots go on without it.
 */
async function serveRequests(): Promise<void> {
  const { callService, serviceSocketPath } = await import('../service/protocol.js')
  const { defaultServerDeps, startServiceServer } = await import('../service/server.js')
  const { automationCheck } = await import('../machine/automation.js')
  const { defaultRunner } = await import('../core/remote.js')
  const { packageRoot } = await import('./install-skill.js')
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const path = serviceSocketPath()
  try {
    // another service already answers here (a second `snapshot --watch`): leave it be
    const other = (await callService(path, 'ping', {}, { connectMs: 500, replyMs: 3000 }).catch(() => null)) as { pid?: number } | null
    if (other) {
      console.error(`termbus service: another one (pid ${other.pid ?? '?'}) already answers on ${path}; not serving here`)
      return
    }
    const version = (JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version
    await startServiceServer(path, defaultServerDeps(version, (waitMs) => automationCheck(defaultRunner, waitMs)))
    console.log(`termbus service: serving iTerm2 calls for other Macs on ${path}`)
  } catch (err) {
    console.error(`termbus service: could not serve on ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
