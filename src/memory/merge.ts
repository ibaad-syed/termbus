import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, posix } from 'node:path'

/**
 * Three-way, per-file merge of two folders against the state they were in
 * after the last sync (the base). Pure planning here; sync.ts carries it out.
 *
 *  - changed on one side only        → copied to the other (mtime kept)
 *  - changed on both, different      → newer mtime wins; the other version is
 *                                      kept beside it as a conflict copy, on both sides
 *  - deleted on one side, unchanged
 *    on the other                    → deleted there too (to the trash)
 *  - deleted on one side, changed on
 *    the other                       → the change wins
 */

export interface FileState {
  hash: string
  mtimeMs: number
  size: number
}

/** relative posix path → state */
export type Manifest = Record<string, FileState>

export type Side = 'a' | 'b'

export type MergeAction =
  | { op: 'copy'; path: string; from: Side }
  | { op: 'conflict'; path: string; winner: Side; loserCopy: string }
  | { op: 'delete'; path: string; on: Side }

const other = (s: Side): Side => (s === 'a' ? 'b' : 'a')

/** `notes.md` → `notes.conflict-mini-20261201093000.md` */
export function conflictName(path: string, seatName: string, now: Date): string {
  const ext = extname(path)
  const stem = ext ? path.slice(0, -ext.length) : path
  const ts = now.toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${stem}.conflict-${seatName}-${ts}${ext}`
}

export function planMerge(
  a: Manifest,
  b: Manifest,
  base: Manifest,
  names: { a: string; b: string },
  now = new Date(),
): { actions: MergeAction[]; nextBase: Manifest } {
  const actions: MergeAction[] = []
  const nextBase: Manifest = {}
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(base)])].sort()
  for (const p of paths) {
    const A = a[p]
    const B = b[p]
    const O = base[p]
    if (!A && !B) continue
    if (A && B && A.hash === B.hash) {
      nextBase[p] = A
      continue
    }
    const aChanged = A?.hash !== O?.hash
    const bChanged = B?.hash !== O?.hash
    if (A && !B) {
      if (O && !aChanged) actions.push({ op: 'delete', path: p, on: 'a' })
      else {
        actions.push({ op: 'copy', path: p, from: 'a' })
        nextBase[p] = A
      }
      continue
    }
    if (B && !A) {
      if (O && !bChanged) actions.push({ op: 'delete', path: p, on: 'b' })
      else {
        actions.push({ op: 'copy', path: p, from: 'b' })
        nextBase[p] = B
      }
      continue
    }
    // both present, different
    if (!bChanged) {
      actions.push({ op: 'copy', path: p, from: 'a' })
      nextBase[p] = A!
    } else if (!aChanged) {
      actions.push({ op: 'copy', path: p, from: 'b' })
      nextBase[p] = B!
    } else {
      const winner: Side = A!.mtimeMs >= B!.mtimeMs ? 'a' : 'b'
      const loser = other(winner)
      const loserCopy = conflictName(p, names[loser], now)
      actions.push({ op: 'conflict', path: p, winner, loserCopy })
      nextBase[p] = winner === 'a' ? A! : B!
      nextBase[loserCopy] = loser === 'a' ? A! : B!
    }
  }
  return { actions, nextBase }
}

const SKIP = new Set(['.DS_Store', '.sync', '.trash'])
export const MAX_FILE_BYTES = 20 * 1024 * 1024

/**
 * Hash every regular file under `root` (symlinks and oversized files are
 * left out). `include`: only these top-level names (a file, or a folder).
 */
export function manifestOf(root: string, include?: string[]): Manifest {
  const out: Manifest = {}
  const walk = (dir: string, rel: string) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (SKIP.has(name)) continue
      if (!rel && include && !include.includes(name)) continue
      const full = join(dir, name)
      const r = rel ? posix.join(rel, name) : name
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full, r)
      else if (st.isFile() && st.size <= MAX_FILE_BYTES) {
        out[r] = { hash: createHash('sha256').update(readFileSync(full)).digest('hex'), mtimeMs: Math.floor(st.mtimeMs), size: st.size }
      }
    }
  }
  walk(root, '')
  return out
}
