import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { otherSeats, type Registry } from '../core/machines.js'
import { controlDir, MachineOfflineError, parseRemoteJson, runTermbus, sshOptions, sshRun, type Runner } from '../core/remote.js'
import { manifestOf, planMerge, type Manifest, type MergeAction } from './merge.js'
import {
  claudeMemoryDir,
  discoverMappings,
  keySlug,
  loadMemoryConfig,
  saveMemoryConfig,
  storeProjectDir,
  type MemoryConfig,
  type MemoryPaths,
} from './store.js'

/** Remote store, relative to the remote home (rsync and ssh both start there). */
export const REMOTE_STORE = '.termbus/shared'

const readJson = <T>(p: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return fallback
  }
}

const writeJson = (p: string, v: unknown) => {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(v))
  renameSync(tmp, p)
}

/** Copy keeping the mtime: newer-wins compares mtimes across Macs. */
function copyKeepTime(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true })
  const st = statSync(src)
  copyFileSync(src, dst)
  utimesSync(dst, st.atime, st.mtime)
}

function trash(paths: MemoryPaths, root: string, rel: string, label: string, now: Date): void {
  const src = join(root, rel)
  if (!existsSync(src)) return
  const dst = join(paths.store, '.trash', now.toISOString().slice(0, 10), label, rel)
  mkdirSync(dirname(dst), { recursive: true })
  renameSync(src, dst)
}

export interface PairResult {
  pair: string
  actions: MergeAction[]
  error?: string
  /** the other seat was in a sync round of its own; next minute */
  busy?: boolean
}

/** Merge two local folders against their last synced state; returns what it did. */
export function foldPair(
  paths: MemoryPaths,
  o: { id: string; a: string; b: string; names: { a: string; b: string }; include?: string[]; now?: Date },
): PairResult {
  const now = o.now ?? new Date()
  const baseFile = join(paths.store, '.sync', `fold-${o.id}.json`)
  const { actions, nextBase } = planMerge(manifestOf(o.a, o.include), manifestOf(o.b, o.include), readJson<Manifest>(baseFile, {}), o.names, now)
  const root = { a: o.a, b: o.b }
  for (const act of actions) {
    if (act.op === 'copy') copyKeepTime(join(root[act.from], act.path), join(root[act.from === 'a' ? 'b' : 'a'], act.path))
    else if (act.op === 'delete') trash(paths, root[act.on], act.path, `${o.id}-${act.on}`, now)
    else {
      const W = root[act.winner]
      const L = root[act.winner === 'a' ? 'b' : 'a']
      copyKeepTime(join(L, act.path), join(L, act.loserCopy))
      copyKeepTime(join(W, act.path), join(L, act.path))
      copyKeepTime(join(L, act.loserCopy), join(W, act.loserCopy))
    }
  }
  writeJson(baseFile, nextBase)
  return { pair: o.id, actions }
}

function rsyncSsh(dir: string): string {
  return ['ssh', ...sshOptions(dir)].join(' ')
}

/**
 * This seat's store ↔ another seat's store. Plans against the remote's
 * manifest, then moves only what changed with rsync over the shared SSH
 * connection (times kept, so newer-wins means the same on both Macs).
 */
export async function syncWithSeat(
  paths: MemoryPaths,
  reg: Registry,
  machine: string,
  run: Runner,
  now = new Date(),
): Promise<PairResult> {
  const entry = reg.machines[machine]
  const ctx = { reg, run, controlDir: controlDir(paths.home) }
  // either seat may start a sync with the other; the other's lock keeps it to one at a time
  const lock = await runTermbus(ctx, machine, ['memory', 'lock', '--holder', reg.self.seat], { timeoutMs: 30_000 })
  if (lock.code !== 0) throw new Error(lock.stderr.trim().split('\n')[0] || `memory lock exited ${lock.code}`)
  if (!parseRemoteJson<{ ok: boolean }>(machine, lock).ok) return { pair: machine, actions: [], busy: true }
  try {
    return await syncLocked(paths, reg, machine, run, now, ctx)
  } finally {
    await runTermbus(ctx, machine, ['memory', 'unlock', '--holder', reg.self.seat], { timeoutMs: 30_000 }).catch(() => {})
  }
}

async function syncLocked(
  paths: MemoryPaths,
  reg: Registry,
  machine: string,
  run: Runner,
  now: Date,
  ctx: { reg: Registry; run: Runner; controlDir: string },
): Promise<PairResult> {
  const entry = reg.machines[machine]
  const res = await runTermbus(ctx, machine, ['memory', 'manifest', '--json'], { timeoutMs: 30_000 })
  if (res.code !== 0) throw new Error(res.stderr.trim().split('\n')[0] || `memory manifest exited ${res.code}`)
  const remote = parseRemoteJson<Manifest>(machine, res)
  // both seats keep the same base for the pair (by seat id), so whichever
  // starts the next sync sees the same "last synced" state
  const baseFile = peerBaseFile(paths, entry.seat ?? machine)
  const local = manifestOf(paths.store)
  const { actions, nextBase } = planMerge(local, remote, readJson<Manifest>(baseFile, {}), { a: reg.self.name, b: machine }, now)
  const saveBase = async () => {
    writeJson(baseFile, nextBase)
    const r = await runTermbus(ctx, machine, ['memory', 'set-base', reg.self.seat], { input: JSON.stringify(nextBase), timeoutMs: 30_000 })
    if (r.code !== 0) throw new Error(`could not record the sync on ${machine}: ${r.stderr.trim().split('\n')[0] ?? ''}`)
  }
  if (actions.length === 0) {
    await saveBase()
    return { pair: machine, actions }
  }
  const staging = join(paths.store, '.sync', 'staging', machine)
  rmSync(staging, { recursive: true, force: true })
  const pulls: string[] = []
  const staged: Array<{ path: string; to: string }> = []
  const pushes: string[] = []
  const remoteTrash: string[] = []
  for (const act of actions) {
    if (act.op === 'copy') (act.from === 'a' ? pushes : pulls).push(act.path)
    else if (act.op === 'delete') {
      if (act.on === 'a') trash(paths, paths.store, act.path, `peer-${machine}`, now)
      else remoteTrash.push(act.path)
    } else if (act.winner === 'a') {
      // keep theirs as the conflict copy, then send ours
      staged.push({ path: act.path, to: act.loserCopy })
      pushes.push(act.path, act.loserCopy)
    } else {
      // keep ours as the conflict copy, then take theirs
      copyKeepTime(join(paths.store, act.path), join(paths.store, act.loserCopy))
      pulls.push(act.path)
      pushes.push(act.loserCopy)
    }
  }
  const dir = ctx.controlDir
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const listFile = join(paths.store, '.sync', `list-${machine}-${process.pid}`)
  const rsync = async (files: string[], from: string, to: string) => {
    if (files.length === 0) return
    writeFileSync(listFile, `${files.join('\n')}\n`)
    const r = await run('rsync', ['-t', `--files-from=${listFile}`, '-e', rsyncSsh(dir), from, to], { timeoutMs: 120_000 })
    if (r.code === 255) throw new MachineOfflineError(machine, r.stderr.trim().split('\n')[0] ?? '')
    if (r.code !== 0) throw new Error(`rsync exited ${r.code}: ${r.stderr.trim().split('\n')[0] ?? ''}`)
  }
  try {
    mkdirSync(staging, { recursive: true })
    await rsync(pulls, `${entry.ssh}:${REMOTE_STORE}/`, `${paths.store}/`)
    await rsync(staged.map((s) => s.path), `${entry.ssh}:${REMOTE_STORE}/`, `${staging}/`)
    for (const s of staged) {
      const to = join(paths.store, s.to)
      mkdirSync(dirname(to), { recursive: true })
      renameSync(join(staging, s.path), to)
    }
    if (pushes.length) await sshRun(ctx, machine, `mkdir -p ${REMOTE_STORE}`)
    await rsync(pushes, `${paths.store}/`, `${entry.ssh}:${REMOTE_STORE}/`)
    if (remoteTrash.length) {
      const t = await runTermbus(ctx, machine, ['memory', 'trash'], { input: JSON.stringify(remoteTrash), timeoutMs: 30_000 })
      if (t.code !== 0) throw new Error(`remote trash failed: ${t.stderr.trim().split('\n')[0] ?? ''}`)
    }
  } finally {
    rmSync(listFile, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
  await saveBase()
  return { pair: machine, actions }
}

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9@._-]+/g, '-')

export function peerBaseFile(paths: MemoryPaths, peerSeat: string): string {
  return join(paths.store, '.sync', `peer-${safeName(peerSeat)}.json`)
}

/** `memory set-base <seat>` on the receiving seat: the pair's new base, from stdin. */
export function setPeerBase(paths: MemoryPaths, peerSeat: string, base: Manifest): void {
  writeJson(peerBaseFile(paths, peerSeat), base)
}

/** One sync round at a time per seat, local or started by another seat. Stale after 5 minutes. */
export function tryLock(paths: MemoryPaths, holder: string): boolean {
  const lock = join(paths.store, '.sync', 'lock')
  mkdirSync(dirname(lock), { recursive: true })
  try {
    mkdirSync(lock)
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs < 5 * 60_000) return false
      rmSync(lock, { recursive: true, force: true })
      mkdirSync(lock)
    } catch {
      return false
    }
  }
  writeFileSync(join(lock, 'holder'), holder)
  return true
}

export function unlock(paths: MemoryPaths, holder: string): void {
  const lock = join(paths.store, '.sync', 'lock')
  try {
    if (readFileSync(join(lock, 'holder'), 'utf8') !== holder) return
  } catch {
    return
  }
  rmSync(lock, { recursive: true, force: true })
}

/** `memory trash` on the receiving seat: move these store paths to the trash. */
export function trashPaths(paths: MemoryPaths, rels: string[], label: string, now = new Date()): number {
  let n = 0
  for (const rel of rels) {
    if (typeof rel !== 'string' || rel.split('/').some((s) => s === '..' || s === '') || rel.startsWith('/')) continue
    if (existsSync(join(paths.store, rel))) {
      trash(paths, paths.store, rel, label, now)
      n++
    }
  }
  return n
}

/** Copy this seat's departments and snapshots into the store (read by other seats, never folded back). */
export function mirrorSeatFiles(paths: MemoryPaths, seat: string, files: { org: string; snapshots: string }): void {
  const dir = join(paths.store, 'seats', seat)
  for (const [name, src] of [['org.json', files.org], ['snapshots.json', files.snapshots]] as const) {
    if (!existsSync(src)) continue
    const dst = join(dir, name)
    try {
      if (existsSync(dst) && statSync(dst).mtimeMs >= statSync(src).mtimeMs) continue
      copyKeepTime(src, dst)
    } catch {
      // vanished mid-copy: next round
    }
  }
}

/** One project's folders: this seat's Claude memory ↔ the store. */
export function projectPairs(paths: MemoryPaths, cfg: MemoryConfig, selfName: string) {
  const out: Array<Parameters<typeof foldPair>[1]> = []
  for (const [key, m] of Object.entries(cfg.projects)) {
    if (cfg.unshared?.includes(key)) continue
    const store = storeProjectDir(paths, key)
    writeProjectMeta(store, key, m.remote)
    out.push({ id: `p-${keySlug(key)}`, a: claudeMemoryDir(paths, m.cwd), b: join(store, 'memory'), names: { a: selfName, b: 'shared' } })
  }
  if (cfg.global) {
    out.push({ id: 'global', a: paths.claudeRoot, b: join(paths.store, 'global'), names: { a: selfName, b: 'shared' }, include: ['CLAUDE.md', 'skills'] })
  }
  return out
}

function writeProjectMeta(storeDir: string, key: string, remote: string): void {
  const f = join(storeDir, 'project.json')
  if (existsSync(f)) return
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(f, JSON.stringify({ key, remote }))
}

/** Keys in the store (from other seats) this seat has not mapped to a folder. */
export function unmappedKeys(paths: MemoryPaths, cfg: MemoryConfig): Set<string> {
  const out = new Set<string>()
  const meta = (slug: string) => readJson<{ key?: string } | null>(join(paths.store, 'projects', slug, 'project.json'), null)
  let slugs: string[] = []
  try {
    slugs = readdirSync(join(paths.store, 'projects'))
  } catch {
    return out
  }
  for (const slug of slugs) {
    const k = meta(slug)?.key
    if (k && !cfg.projects[k] && !cfg.unshared?.includes(k)) out.add(k)
  }
  return out
}

export interface SyncReport {
  folds: PairResult[]
  peers: PairResult[]
  skipped: string[]
}

/**
 * One round, as the background service runs it every minute: map new
 * projects, fold each Claude memory folder into the store, sync the store
 * with each other seat this seat is responsible for, then fold again so what
 * arrived reaches Claude's folders at once. One round at a time per seat.
 */
export async function syncMemory(o: {
  paths: MemoryPaths
  reg: Registry | null
  run: Runner
  now?: Date
  remote?: boolean
  seatFiles?: { org: string; snapshots: string }
}): Promise<SyncReport | null> {
  const cfg = loadMemoryConfig(o.paths.config)
  if (!cfg) return null
  const now = o.now ?? new Date()
  const holder = `${o.reg?.self.seat ?? 'local'}#${process.pid}`
  if (!tryLock(o.paths, holder)) return null // a round is running here, or another seat is syncing with this one
  const report: SyncReport = { folds: [], peers: [], skipped: [] }
  try {
    const selfName = o.reg?.self.name ?? 'local'
    // projects other seats shared that this seat has a checkout of
    const wanted = unmappedKeys(o.paths, cfg)
    if (wanted.size > 0 && now.getTime() - (cfg.lastDiscoverAt ?? 0) > 10 * 60_000) {
      const found = await discoverMappings(o.run, o.paths, wanted)
      Object.assign(cfg.projects, found)
      cfg.lastDiscoverAt = now.getTime()
      saveMemoryConfig(o.paths.config, cfg)
    }
    const fold = () => {
      for (const p of projectPairs(o.paths, cfg, selfName)) {
        try {
          report.folds.push(foldPair(o.paths, { ...p, now }))
        } catch (e) {
          report.folds.push({ pair: p.id, actions: [], error: e instanceof Error ? e.message : String(e) })
        }
      }
    }
    fold()
    if (o.reg && o.seatFiles) mirrorSeatFiles(o.paths, o.reg.self.seat, o.seatFiles)
    if (o.reg && o.remote !== false) {
      for (const machine of otherSeats(o.reg)) {
        try {
          const r = await syncWithSeat(o.paths, o.reg, machine, o.run, now)
          if (r.busy) report.skipped.push(`${machine} (busy with a sync of its own; next round)`)
          else report.peers.push(r)
        } catch (e) {
          report.peers.push({ pair: machine, actions: [], error: e instanceof Error ? e.message : String(e) })
        }
      }
      if (report.peers.some((p) => p.actions.length > 0)) fold()
    }
  } finally {
    unlock(o.paths, holder)
  }
  return report
}
