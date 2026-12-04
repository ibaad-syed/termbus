import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { readConfig } from './config.js'
import { basename, dirname, join } from 'node:path'

/**
 * Folder trust, carried with a moved session. Claude Code asks "Is this a
 * project you trust?" for a folder (or any parent) the user has not accepted;
 * Codex keeps `trust_level = "trusted"` per project. A session moved to a
 * folder the user trusted on the other Mac should not stop at that question —
 * but trust is never invented: only what the source trusted is carried, and
 * only for the session's own folder.
 */

export function claudeJsonFile(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  if (env.TERMBUS_CLAUDE_JSON) return env.TERMBUS_CLAUDE_JSON
  // Claude keeps .claude.json inside CLAUDE_CONFIG_DIR when one is set
  const dir = readConfig().claudeConfigDir
  return dir ? join(dir, '.claude.json') : join(home, '.claude.json')
}

export function codexConfigFile(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.TERMBUS_CODEX_CONFIG ?? join(home, '.codex', 'config.toml')
}

/** The folder and each parent up to `/`. */
export function selfAndParents(dir: string): string[] {
  const out: string[] = []
  let d = dir.replace(/\/+$/, '') || '/'
  for (;;) {
    out.push(d)
    const up = dirname(d)
    if (up === d) return out
    d = up
  }
}

type ClaudeJson = { projects?: Record<string, { hasTrustDialogAccepted?: unknown } & Record<string, unknown>> } & Record<string, unknown>

/**
 * Claude Code's answer for `dir`: accepted for it or for any parent (that is
 * how it decides). Returns the folder whose acceptance covers `dir`, or null.
 */
export function claudeTrustedBy(dir: string, file = claudeJsonFile()): string | null {
  let j: ClaudeJson
  try {
    j = JSON.parse(readFileSync(file, 'utf8')) as ClaudeJson
  } catch {
    return null
  }
  for (const d of selfAndParents(dir)) if (j.projects?.[claudeProjectKey(d)]?.hasTrustDialogAccepted === true) return d
  return null
}

/** Claude Code keys projects by path; on Windows with forward slashes (`D:/work/repo`). */
export function claudeProjectKey(dir: string, platform: string = process.platform): string {
  return platform === 'win32' ? dir.replace(/\\/g, '/') : dir
}

/**
 * Read-modify-write without tearing: Claude processes rewrite this file
 * while they run. Write a temp file beside it and rename over; if the file
 * changed between the read and the rename, start over (a few times).
 */
export function updateJsonAtomically<T>(file: string, fn: (j: T) => T | null): 'written' | 'unchanged' {
  for (let attempt = 0; attempt < 5; attempt++) {
    let raw = '{}'
    let mtime = 0
    let mode = 0o600
    if (existsSync(file)) {
      raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '') // a BOM (Windows editors) is not JSON
      const st = statSync(file)
      mtime = st.mtimeMs
      mode = st.mode & 0o777
    }
    const next = fn(JSON.parse(raw) as T)
    if (next === null) return 'unchanged'
    const tmp = `${file}.termbus-${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode })
    chmodSync(tmp, mode)
    const now = existsSync(file) ? statSync(file).mtimeMs : 0
    if (now !== mtime) {
      rmSync(tmp, { force: true })
      continue // someone wrote meanwhile: read their version again
    }
    renameSync(tmp, file)
    return 'written'
  }
  throw new Error(`${file} kept changing while termbus tried to update it — try again`)
}

/** Mark `dir` trusted for Claude Code (its own entry; every other key kept). */
export function setClaudeTrust(dir: string, file = claudeJsonFile()): 'set' | 'already' {
  if (claudeTrustedBy(dir, file)) return 'already'
  const key = claudeProjectKey(dir)
  const r = updateJsonAtomically<ClaudeJson>(file, (j) => {
    if (j.projects?.[key]?.hasTrustDialogAccepted === true) return null
    return { ...j, projects: { ...(j.projects ?? {}), [key]: { ...(j.projects?.[key] ?? {}), hasTrustDialogAccepted: true } } }
  })
  return r === 'written' ? 'set' : 'already'
}

// ---- Codex: ~/.codex/config.toml, [projects."<path>"] trust_level = "trusted" ----

/** Paths termbus writes into TOML as a basic string: no quotes, backslashes or control characters. */
function tomlSafe(path: string): boolean {
  return !/["\\\u0000-\u001f\u007f]/.test(path)
}

const header = (path: string) => `[projects."${path}"]`

/** The lines of the `[projects."<path>"]` table: [start, end) of its body, or null. */
function tableRange(lines: string[], path: string): { at: number; end: number } | null {
  const h = header(path)
  const at = lines.findIndex((l) => l.trim() === h)
  if (at < 0) return null
  let end = at + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  return { at, end }
}

/**
 * Codex's trust for `dir`: the exact folder Codex asks about (the repository
 * root, see codexTrustKey) marked trusted. Unlike Claude Code, a trusted
 * parent does not count — seen live: with the home folder trusted, Codex still
 * asked about a repo inside it. Returns that folder, or null.
 */
export function codexTrustedBy(dir: string, file = codexConfigFile()): string | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const lines = text.split('\n')
  for (const d of [codexTrustKey(dir)]) {
    if (!tomlSafe(d)) continue
    const r = tableRange(lines, d)
    if (r && lines.slice(r.at + 1, r.end).some((l) => /^\s*trust_level\s*=\s*"trusted"\s*(#.*)?$/.test(l))) return d
  }
  return null
}

/**
 * Mark `dir` trusted for Codex with the smallest possible edit: set
 * trust_level in its existing table, or append a new table at the end.
 * Nothing else in the file is touched. Atomic like the JSON edit.
 */
export function setCodexTrust(folder: string, file = codexConfigFile()): 'set' | 'already' | 'skipped' {
  // Codex asks about (and remembers) the repository root, not a folder inside it
  const dir = codexTrustKey(folder)
  if (!tomlSafe(dir)) return 'skipped'
  if (codexTrustedBy(dir, file)) return 'already'
  for (let attempt = 0; attempt < 5; attempt++) {
    const exists = existsSync(file)
    const text = exists ? readFileSync(file, 'utf8') : ''
    const mtime = exists ? statSync(file).mtimeMs : 0
    const mode = exists ? statSync(file).mode & 0o777 : 0o600
    const lines = text.split('\n')
    const r = tableRange(lines, dir)
    let next: string
    if (r) {
      const body = lines.slice(r.at + 1, r.end)
      const i = body.findIndex((l) => /^\s*trust_level\s*=/.test(l))
      if (i >= 0) body[i] = 'trust_level = "trusted"'
      else body.unshift('trust_level = "trusted"')
      next = [...lines.slice(0, r.at + 1), ...body, ...lines.slice(r.end)].join('\n')
    } else {
      const base = text.replace(/\n*$/, '')
      next = `${base}${base ? '\n\n' : ''}${header(dir)}\ntrust_level = "trusted"\n`
    }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.termbus-${process.pid}.tmp`
    writeFileSync(tmp, next, { mode })
    const now = existsSync(file) ? statSync(file).mtimeMs : 0
    if (now !== mtime) {
      rmSync(tmp, { force: true })
      continue
    }
    renameSync(tmp, file)
    return 'set'
  }
  throw new Error(`${file} kept changing while termbus tried to update it — try again`)
}

/** What the source Mac trusts for a session's folder. */
export function sourceTrust(kind: string, cwd: string): string | null {
  if (kind === 'claude') return claudeTrustedBy(cwd)
  if (kind === 'codex') return codexTrustedBy(cwd)
  return null
}

/**
 * The folder Codex keys trust on: for a folder in a git repo, the main
 * repository root (a linked worktree's too: "Trusting will apply to the
 * repository root"), else the folder itself.
 */
export function codexTrustKey(dir: string): string {
  try {
    const common = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim()
    return basename(common) === '.git' ? dirname(common) : dir
  } catch {
    return dir
  }
}
