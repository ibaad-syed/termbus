import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { TermbusError } from '../core/errors.js'
import { loadRegistry, otherSeats } from '../core/machines.js'
import { orgFile } from '../core/org.js'
import { activeRunner } from '../core/seats.js'
import { manifestOf } from '../memory/merge.js'
import { claudeMemoryDir, loadMemoryConfig, memoryPaths, repoKeyAt, saveMemoryConfig, storeProjectDir, type MemoryConfig } from '../memory/store.js'
import { syncMemory, trashPaths, type SyncReport } from '../memory/sync.js'
import { snapshotFile } from '../restore/capture.js'
import { join } from 'node:path'

const USAGE = `usage: termbus memory <command>
  share [path]          share this project's Claude memory with your other Macs (default: the current folder's repo)
  share --global        also share ~/.claude/CLAUDE.md and ~/.claude/skills
  status                what is shared, and with whom
  sync                  sync now (the background service does it every minute)
  unshare <key|path>    stop syncing a project here (its files stay where they are)
A project is known by its git remote, not its folder, so the same repo shares one
memory on every Mac. Sharing copies; it never moves or deletes your files.`

export async function cmdMemory(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { global: { type: 'boolean' }, json: { type: 'boolean' }, holder: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  })
  const [sub, arg] = positionals
  const paths = memoryPaths()
  const run = activeRunner()
  if (!sub || values.help || sub === 'help') {
    console.log(USAGE)
    return
  }
  switch (sub) {
    case 'share': {
      const cfg: MemoryConfig = loadMemoryConfig(paths.config) ?? { v: 1, global: false, projects: {} }
      if (values.global) {
        cfg.global = true
        saveMemoryConfig(paths.config, cfg)
        console.log('sharing ~/.claude/CLAUDE.md and ~/.claude/skills with your other Macs')
      } else {
        const cwd = resolve(arg ?? process.cwd())
        const k = await repoKeyAt(run, cwd)
        if (!k) throw new TermbusError(`${cwd} has no git remote — memory is shared by the repo's remote, so the same project matches on every Mac`)
        cfg.projects[k.key] = { remote: k.remote, cwd }
        cfg.unshared = cfg.unshared?.filter((x) => x !== k.key)
        saveMemoryConfig(paths.config, cfg)
        const n = Object.keys(manifestOf(claudeMemoryDir(paths, cwd))).length
        console.log(`sharing the memory of ${k.key} (${n} file${n === 1 ? '' : 's'} in ${claudeMemoryDir(paths, cwd)})`)
      }
      const report = await runSync(paths, false)
      if (report) printReport(report)
      const reg = loadRegistry()
      if (!reg || otherSeats(reg).length === 0) console.log('no other Macs yet — add one with `termbus machine add <name> <ssh-target>`')
      else console.log(`syncs with ${otherSeats(reg).join(', ')} every minute in the background (now: termbus memory sync)`)
      return
    }
    case 'unshare': {
      const cfg = loadMemoryConfig(paths.config)
      if (!cfg) throw new TermbusError('nothing is shared on this Mac')
      let key = arg && cfg.projects[arg] ? arg : null
      if (!key) {
        const k = await repoKeyAt(run, resolve(arg ?? process.cwd()))
        key = k?.key ?? null
      }
      if (!key || !cfg.projects[key]) throw new TermbusError(`not shared here: ${arg ?? process.cwd()} — see \`termbus memory status\``)
      delete cfg.projects[key]
      cfg.unshared = [...new Set([...(cfg.unshared ?? []), key])]
      saveMemoryConfig(paths.config, cfg)
      console.log(`stopped syncing ${key} on this Mac (its files stay in place)`)
      return
    }
    case 'status': {
      const cfg = loadMemoryConfig(paths.config)
      if (!cfg) {
        console.log('memory sharing is off on this Mac — termbus memory share (in a project folder) turns it on')
        return
      }
      const reg = loadRegistry()
      const rows = Object.entries(cfg.projects).map(([key, m]) => ({
        key,
        cwd: m.cwd,
        here: Object.keys(manifestOf(claudeMemoryDir(paths, m.cwd))).length,
        shared: Object.keys(manifestOf(join(storeProjectDir(paths, key), 'memory'))).length,
      }))
      if (values.json) {
        console.log(JSON.stringify({ global: cfg.global, projects: rows, machines: otherSeats(reg) }, null, 2))
        return
      }
      for (const r of rows) console.log(`${r.key}\n  ${r.cwd}  (${r.here} here, ${r.shared} shared)`)
      if (rows.length === 0) console.log('no projects shared yet')
      console.log(`global (CLAUDE.md, skills): ${cfg.global ? 'shared' : 'not shared'}`)
      console.log(`other Macs: ${otherSeats(reg).join(', ') || 'none'}`)
      return
    }
    case 'sync': {
      if (!loadMemoryConfig(paths.config)) throw new TermbusError('memory sharing is off on this Mac — termbus memory share')
      const report = await runSync(paths, true)
      if (!report) throw new TermbusError('a sync is already running — try again in a moment')
      printReport(report)
      return
    }
    // ---- internal: what another seat calls over SSH ----
    case 'manifest':
      console.log(JSON.stringify(manifestOf(paths.store)))
      return
    case 'lock': {
      const { tryLock } = await import('../memory/sync.js')
      console.log(JSON.stringify({ ok: tryLock(paths, `${values.holder ?? 'peer'}#remote`) }))
      return
    }
    case 'unlock': {
      const { unlock } = await import('../memory/sync.js')
      unlock(paths, `${values.holder ?? 'peer'}#remote`)
      console.log('{}')
      return
    }
    case 'set-base': {
      if (!arg) throw new TermbusError('memory set-base <seat>')
      const { setPeerBase } = await import('../memory/sync.js')
      setPeerBase(paths, arg, JSON.parse(readFileSync(0, 'utf8')))
      console.log('{}')
      return
    }
    case 'trash': {
      let rels: unknown
      try {
        rels = JSON.parse(readFileSync(0, 'utf8'))
      } catch {
        throw new TermbusError('memory trash expects a JSON array of paths on stdin')
      }
      if (!Array.isArray(rels)) throw new TermbusError('memory trash expects a JSON array of paths on stdin')
      console.log(JSON.stringify({ trashed: trashPaths(paths, rels as string[], 'from-peer') }))
      return
    }
    default:
      throw new TermbusError(`unknown memory command "${sub}"\n${USAGE}`)
  }
}

export async function runSync(paths = memoryPaths(), remote = true): Promise<SyncReport | null> {
  let reg = null
  try {
    reg = loadRegistry()
  } catch {
    reg = null
  }
  return syncMemory({ paths, reg, run: activeRunner(), remote, seatFiles: { org: orgFile(), snapshots: snapshotFile() } })
}

function printReport(r: SyncReport): void {
  for (const p of [...r.folds, ...r.peers]) {
    if (p.error) console.log(`  ${p.pair}: ${p.error}`)
    else if (p.actions.length) {
      const n = (op: string) => p.actions.filter((a) => a.op === op).length
      console.log(`  ${p.pair}: ${n('copy')} copied, ${n('conflict')} conflict(s) kept as copies, ${n('delete')} deleted`)
    }
  }
  for (const s of r.skipped) console.log(`  skipped ${s}`)
  if (![...r.folds, ...r.peers].some((p) => p.actions.length || p.error)) console.log('  everything is in sync')
}
