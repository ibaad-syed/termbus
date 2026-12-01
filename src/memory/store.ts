import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Runner } from '../core/remote.js'

/**
 * Where shared memory lives and how a project is named across seats.
 *
 * One copy per project in ~/.termbus/shared/projects/<key>/memory/, where the
 * key comes from the repo's git remote — the same repo has the same key on
 * every Mac, whatever its folder or user name. Claude Code keeps memory per
 * working directory (~/.claude/projects/<encoded cwd>/memory/), so each seat
 * maps a key to its own folder in ~/.termbus/memory.json.
 */

export interface MemoryPaths {
  home: string
  /** ~/.claude */
  claudeRoot: string
  /** ~/.termbus/shared */
  store: string
  /** ~/.termbus/memory.json */
  config: string
  /** ~/.termbus */
  termbusDir: string
}

export function memoryPaths(env: Record<string, string | undefined> = process.env, home = homedir()): MemoryPaths {
  const termbusDir = join(home, '.termbus')
  return {
    home,
    claudeRoot: env.TERMBUS_CLAUDE_ROOT ?? join(home, '.claude'),
    store: env.TERMBUS_SHARED_DIR ?? join(termbusDir, 'shared'),
    config: env.TERMBUS_MEMORY_FILE ?? join(termbusDir, 'memory.json'),
    termbusDir,
  }
}

export interface ProjectMapping {
  /** the git remote it was keyed from */
  remote: string
  /** this seat's checkout */
  cwd: string
}

export interface MemoryConfig {
  v: 1
  /** ~/.claude/CLAUDE.md and ~/.claude/skills */
  global: boolean
  projects: Record<string, ProjectMapping>
  /** keys this seat stopped syncing */
  unshared?: string[]
  lastDiscoverAt?: number
}

export function loadMemoryConfig(path: string): MemoryConfig | null {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Partial<MemoryConfig>
    const projects: Record<string, ProjectMapping> = {}
    for (const [k, m] of Object.entries(j.projects ?? {})) {
      if (m && typeof m.remote === 'string' && typeof m.cwd === 'string') projects[k] = { remote: m.remote, cwd: m.cwd }
    }
    return {
      v: 1,
      global: j.global === true,
      projects,
      ...(Array.isArray(j.unshared) ? { unshared: j.unshared.filter((x) => typeof x === 'string') } : {}),
      ...(typeof j.lastDiscoverAt === 'number' ? { lastDiscoverAt: j.lastDiscoverAt } : {}),
    }
  } catch {
    return null
  }
}

export function saveMemoryConfig(path: string, cfg: MemoryConfig): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`)
  renameSync(tmp, path)
}

/**
 * A git remote → a key the same on every Mac:
 * `git@github.com:Org/Repo.git`, `https://github.com/org/repo` → `github.com/org/repo`.
 */
export function repoKey(remote: string): string | null {
  let r = remote.trim()
  if (!r) return null
  r = r.replace(/\.git\/?$/, '').replace(/\/+$/, '')
  let m = r.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i) // ssh://, https://, git://
  if (!m) m = r.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/) // scp-like git@host:org/repo
  if (!m) return null
  const path = m[2].replace(/^\/+/, '')
  if (!path) return null
  return `${m[1]}/${path}`.toLowerCase()
}

/** `github.com/org/repo` → a folder name: `github.com__org__repo`. */
export function keySlug(key: string): string {
  return key.replace(/\//g, '__').replace(/[^a-z0-9._-]+/gi, '-')
}

/** Claude Code's folder name for a working directory: every non-alphanumeric becomes `-`. */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

export function claudeMemoryDir(paths: Pick<MemoryPaths, 'claudeRoot'>, cwd: string): string {
  return join(paths.claudeRoot, 'projects', claudeProjectDir(cwd), 'memory')
}

export function storeProjectDir(paths: Pick<MemoryPaths, 'store'>, key: string): string {
  return join(paths.store, 'projects', keySlug(key))
}

/** The key of the repo at `cwd` (origin, else the first remote). */
export async function repoKeyAt(run: Runner, cwd: string): Promise<{ key: string; remote: string } | null> {
  const origin = await run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { timeoutMs: 5000 })
  let remote = origin.code === 0 ? origin.stdout.trim() : ''
  if (!remote) {
    const all = await run('git', ['-C', cwd, 'remote'], { timeoutMs: 5000 })
    const first = all.code === 0 ? all.stdout.trim().split('\n')[0] : ''
    if (first) {
      const r = await run('git', ['-C', cwd, 'remote', 'get-url', first], { timeoutMs: 5000 })
      remote = r.code === 0 ? r.stdout.trim() : ''
    }
  }
  const key = remote ? repoKey(remote) : null
  return key ? { key, remote } : null
}

/** The cwd a Claude project folder belongs to, read from its newest transcript's head. */
export function claudeDirCwd(dir: string): string | null {
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return null
  }
  for (const f of files.slice(0, 5)) {
    const fd = openSync(join(dir, f), 'r')
    try {
      const buf = Buffer.alloc(256 * 1024)
      const n = readSync(fd, buf, 0, buf.length, 0)
      const m = buf.toString('utf8', 0, n).match(/"cwd":"((?:[^"\\]|\\.)*)"/)
      if (m) return JSON.parse(`"${m[1]}"`) as string
    } catch {
      // unreadable: try the next
    } finally {
      closeSync(fd)
    }
  }
  return null
}

/**
 * Find local checkouts for shared keys this seat has not mapped yet: every
 * Claude project folder names a working directory; one whose repo has the
 * same key is this seat's copy of that project.
 */
export async function discoverMappings(
  run: Runner,
  paths: Pick<MemoryPaths, 'claudeRoot'>,
  wanted: Set<string>,
): Promise<Record<string, ProjectMapping>> {
  const found: Record<string, ProjectMapping> = {}
  if (wanted.size === 0) return found
  let dirs: string[]
  try {
    dirs = readdirSync(join(paths.claudeRoot, 'projects'))
  } catch {
    return found
  }
  const seen = new Set<string>()
  for (const d of dirs) {
    const cwd = claudeDirCwd(join(paths.claudeRoot, 'projects', d))
    if (!cwd || seen.has(cwd)) continue
    seen.add(cwd)
    const k = await repoKeyAt(run, cwd)
    // the main checkout wins over worktrees of the same repo
    if (k && wanted.has(k.key) && (!found[k.key] || cwd.length < found[k.key].cwd.length)) found[k.key] = { remote: k.remote, cwd }
  }
  return found
}
