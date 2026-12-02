import { readConfig } from './config.js'
import { TermbusError } from './errors.js'
import { findSeat, type Registry } from './machines.js'
import { resolveTarget } from './resolve.js'
import type { Pane } from './types.js'

/**
 * Where a resumed session opens on its Mac: a new window (the default), a new
 * tab of a window, or a split of a pane. Window and pane names are those of
 * the Mac it opens on, as `termbus list` shows them there.
 */

export type Placement =
  | { kind: 'window' }
  /** window: a window number (`1`, `w1`), a pane label or id in it; none = the front window */
  | { kind: 'tab'; window?: string }
  | { kind: 'split'; pane: string; horizontal: boolean }

export type ResolvedPlacement =
  | { kind: 'window' }
  | { kind: 'tab'; nearId: string; windowIndex: number }
  /** --tab with no window open there: a window instead */
  | { kind: 'tab-no-window' }
  | { kind: 'split'; paneId: string; label: string; horizontal: boolean }

const WINDOW_NUMBER = /^w?(\d+)$/i
/** what may follow `--tab` without `=`: a window number, a pane label, an optional machine prefix */
const TAB_VALUE = /^([a-z][a-z0-9-]*:)?(w?\d+|w\d+\.t\d+\.p\d+)$/i

/**
 * Take the placement flags out of argv: `--window`, `--tab`, `--tab <window>`,
 * `--tab=<window>`, `--split <pane>`, `--horizontal`. `--tab`'s value is
 * optional, so a following word is taken only when it looks like a window or
 * pane AND the command still has its `required` positionals without it.
 * `valued`: the command's other flags that take a value (their values are not positionals).
 */
export function extractPlacement(
  argv: string[],
  o: { required: number; valued?: string[] },
): { rest: string[]; placement: Placement | null } {
  const valued = new Set(o.valued ?? [])
  const rest: string[] = []
  let placement: Placement | null = null
  let horizontal = false
  const set = (p: Placement) => {
    if (placement && placement.kind !== p.kind) throw new TermbusError('pick one of --window, --tab, --split')
    placement = p
  }
  const positionalsAfter = (from: number) => {
    let n = 0
    for (let i = from; i < argv.length; i++) {
      const a = argv[i]
      if (a === '--') return n + argv.length - i - 1
      if (a.startsWith('--')) {
        if (valued.has(a)) i++
        if (a === '--split') i++
        continue
      }
      n++
    }
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--window') set({ kind: 'window' })
    else if (a === '--horizontal') horizontal = true
    else if (a.startsWith('--tab=')) set({ kind: 'tab', window: a.slice(6) })
    else if (a === '--tab') {
      const next = argv[i + 1]
      const before = rest.filter((x, j) => !x.startsWith('-') && !(j > 0 && valued.has(rest[j - 1]))).length
      if (next !== undefined && TAB_VALUE.test(next) && before + positionalsAfter(i + 2) >= o.required) {
        set({ kind: 'tab', window: next })
        i++
      } else set({ kind: 'tab' })
    } else if (a.startsWith('--split=')) set({ kind: 'split', pane: a.slice(8), horizontal: false })
    else if (a === '--split') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) throw new TermbusError('--split needs the pane to split, e.g. --split w1.t3.p1')
      set({ kind: 'split', pane: next, horizontal: false })
      i++
    } else rest.push(a)
  }
  const p = placement as Placement | null
  if (horizontal) {
    if (p?.kind !== 'split') throw new TermbusError('--horizontal goes with --split')
    return { rest, placement: { ...p, horizontal: true } }
  }
  return { rest, placement: p }
}

/** The placement to use: the flags, else `openIn` from ~/.termbus/config.json, else a new window. */
export function placementOrDefault(p: Placement | null, config = readConfig()): Placement {
  if (p) return p
  return config.openIn === 'tab' ? { kind: 'tab' } : { kind: 'window' }
}

/**
 * Strip a machine prefix from a window/pane name. It must be the Mac the
 * session opens on (`target`; null = this Mac): a pane of another Mac is refused.
 */
export function onTargetMachine(spec: string, reg: Registry | null, target: string | null): string {
  const i = spec.indexOf(':')
  if (i <= 0) return spec
  const prefix = spec.slice(0, i).toLowerCase()
  const rest = spec.slice(i + 1)
  const self = reg && (prefix === reg.self.name || prefix === reg.self.seat.toLowerCase())
  const named = self ? null : reg ? findSeat(reg, prefix) : null
  if (!self && !named) return spec // a title with a colon: resolved as is
  const where = self ? null : named
  if (where === target) return rest
  const on = target ?? reg?.self.name ?? 'this Mac'
  throw new TermbusError(`${spec} is on ${where ?? reg?.self.name ?? 'this Mac'}, but the session opens on ${on} — name a window or pane of ${on} (see \`termbus list\`)`, 2)
}

export function normalizePlacement(p: Placement, reg: Registry | null, target: string | null): Placement {
  if (p.kind === 'tab' && p.window) return { ...p, window: onTargetMachine(p.window, reg, target) }
  if (p.kind === 'split') return { ...p, pane: onTargetMachine(p.pane, reg, target) }
  return p
}

type PaneLike = Pick<Pane, 'id' | 'label' | 'title' | 'tty' | 'isSelf' | 'windowIndex' | 'tabIndex' | 'paneIndex'>

/** Against the panes of the Mac it opens on: the window or pane must exist. */
export function resolvePlacement(panes: PaneLike[], p: Placement, machine: string): ResolvedPlacement {
  const real = panes.filter((x) => !x.id.startsWith('bot:')) as Pane[]
  if (p.kind === 'window') return { kind: 'window' }
  if (p.kind === 'tab') {
    let windowIndex: number
    if (!p.window) {
      if (real.length === 0) return { kind: 'tab-no-window' }
      windowIndex = Math.min(...real.map((x) => x.windowIndex)) // AppleScript's window 1 is the front one
    } else {
      const n = p.window.match(WINDOW_NUMBER)
      if (n) windowIndex = Number(n[1])
      else windowIndex = resolveOn(real, p.window, machine).windowIndex
    }
    const near = real.find((x) => x.windowIndex === windowIndex)
    if (!near) throw new TermbusError(`there is no window ${windowIndex} on ${machine} — see \`termbus list\``, 2)
    return { kind: 'tab', nearId: near.id, windowIndex }
  }
  const pane = resolveOn(real, p.pane, machine)
  return { kind: 'split', paneId: pane.id, label: pane.label, horizontal: p.horizontal }
}

function resolveOn(panes: Pane[], spec: string, machine: string): Pane {
  try {
    return resolveTarget(panes, spec)
  } catch (e) {
    if (e instanceof TermbusError && e.exitCode === 2 && /no pane matches/.test(e.message)) {
      throw new TermbusError(`there is no pane "${spec}" on ${machine} — see \`termbus list\``, 2)
    }
    throw e
  }
}

/** "in a new tab of window 1 on mini" — for --dry-run and reports. */
export function describePlacement(r: ResolvedPlacement, machine: string): string {
  switch (r.kind) {
    case 'window':
      return `in a new window on ${machine}`
    case 'tab':
      return `in a new tab of window ${r.windowIndex} on ${machine}`
    case 'tab-no-window':
      return `in a new window on ${machine} (no window is open there for a tab)`
    case 'split':
      return `in a split of ${machine}:${r.label} (${r.horizontal ? 'below it' : 'beside it'})`
  }
}

/** The flags `open-agent` gets for a resolved placement (pane ids, stable while labels shift). */
export function placementArgs(r: ResolvedPlacement): string[] {
  switch (r.kind) {
    case 'tab':
      return [`--tab=${r.nearId}`]
    case 'split':
      return ['--split', r.paneId, ...(r.horizontal ? ['--horizontal'] : [])]
    default:
      return []
  }
}
