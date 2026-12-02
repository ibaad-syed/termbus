import { agentDef, isAgentKind as registryHas } from './agents.js'
import { AwaitingInputError, BusyPaneError, TermbusError, WaitTimeoutError } from './errors.js'
import { agentScreenState, type AgentScreenState } from './idle.js'
import type { AgentKind, Backend, Occupant, Pane } from './types.js'

export type DeliveryMode = 'refuse' | 'queue' | 'wait' | 'force'

/**
 * Per-agent delivery capabilities come from the agent registry
 * (src/core/agents.ts). nativeQueue: the TUI accepts a submitted message while
 * busy and surfaces it itself (claude and codex both queue input typed
 * mid-turn), so termbus can deliver immediately and report "queued" instead
 * of refusing.
 */
export function nativeQueue(kind: AgentKind): boolean {
  return agentDef(kind)?.nativeQueue === true
}

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'

/**
 * Text for an agent's composer, wrapped as one bracketed paste when the agent
 * supports it. iTerm writes a long string to the tty in pieces; Claude Code
 * read the pieces as separate pastes and kept only the last ~500 characters.
 * Inside paste markers the whole text arrives as one paste, busy or idle.
 * Markers inside the text are removed so it cannot end the paste early.
 */
export function composerText(kind: Occupant['kind'], text: string): string {
  if (!isAgentKind(kind) || agentDef(kind)?.bracketedPaste !== true) return text
  return `${PASTE_START}${text.split(PASTE_START).join('').split(PASTE_END).join('')}${PASTE_END}`
}

export function isAgentKind(kind: Occupant['kind']): kind is AgentKind {
  return registryHas(kind)
}

/**
 * Pane-level state: agents report idle/busy/awaiting-input from their screen;
 * a foreground program (sleep, build, dev server) owning a shell's tty is
 * busy. An idle shell prompt is not busy; unknown panes are treated as idle
 * so the default permissive path keeps working.
 */
export function paneState(occ: Occupant, screen: string): AgentScreenState {
  if (isAgentKind(occ.kind)) return agentScreenState(occ.kind, screen)
  return occ.kind === 'command' ? 'busy' : 'idle'
}

export function paneBusy(occ: Occupant, screen: string): boolean {
  return paneState(occ, screen) !== 'idle'
}

export interface DeliveryDeps {
  backend: Backend
  clock: { now(): number; sleep(ms: number): Promise<void> }
  /** Re-probe the pane's occupant (a running shell command ends by the fg
   * process changing, not by anything visible on screen). Defaults to the
   * static occupant snapshot, which is fine for agent panes. */
  probeOccupant?: () => Promise<Occupant>
}

export interface WaitOptions {
  timeoutMs: number
  pollMs: number
}

export interface DeliveryOutcome {
  outcome: 'idle' | 'queued'
  waitedMs: number
}

export async function waitForIdle(
  deps: DeliveryDeps,
  pane: Pane,
  occ: Occupant,
  opts: WaitOptions,
): Promise<DeliveryOutcome> {
  const probe = deps.probeOccupant ?? (async () => occ)
  const start = deps.clock.now()
  while (deps.clock.now() - start < opts.timeoutMs) {
    await deps.clock.sleep(opts.pollMs)
    const [fresh, screen] = await Promise.all([probe(), deps.backend.readScreen(pane.id)])
    if (!paneBusy(fresh, screen)) return { outcome: 'idle', waitedMs: deps.clock.now() - start }
  }
  throw new WaitTimeoutError(pane, deps.clock.now() - start)
}

/**
 * Gate a delivery on the pane's busy state according to mode:
 *  - force:  deliver now, no questions asked
 *  - refuse: (default) busy agent panes throw BusyPaneError; shell/command
 *            panes stay permissive for back-compat (raw keys to TUIs etc.)
 *  - queue:  busy agent with a native input queue → deliver now, report
 *            'queued'; anything else busy → error pointing at --wait
 *  - wait:   poll until idle (agents finish their turn, shells finish their
 *            foreground command), then deliver
 */
export async function ensureDeliverable(
  deps: DeliveryDeps,
  pane: Pane,
  occ: Occupant,
  mode: DeliveryMode,
  opts: WaitOptions,
): Promise<DeliveryOutcome> {
  if (mode === 'force') return { outcome: 'idle', waitedMs: 0 }
  if (mode === 'refuse' && !isAgentKind(occ.kind)) return { outcome: 'idle', waitedMs: 0 }

  const screen = await deps.backend.readScreen(pane.id)
  const state = paneState(occ, screen)
  if (state === 'idle') return { outcome: 'idle', waitedMs: 0 }

  // A modal dialog has no composer: text typed "into" it becomes stray
  // keystrokes, and there is no native queue behind it. Only --wait (someone
  // else may answer the prompt) or --force get past this.
  if (state === 'awaiting-input' && mode !== 'wait') throw new AwaitingInputError(pane, screen)

  switch (mode) {
    case 'refuse':
      throw new BusyPaneError(pane, screen)
    case 'queue': {
      if (isAgentKind(occ.kind) && nativeQueue(occ.kind)) {
        return { outcome: 'queued', waitedMs: 0 }
      }
      throw new TermbusError(
        `pane ${pane.label} is busy running "${occ.command ?? occ.kind}", which has no input queue — use --wait instead`,
        4,
      )
    }
    case 'wait':
      return waitForIdle(deps, pane, occ, opts)
  }
}

/** Resolve --force/--queue/--wait flags into a single mode; they are mutually exclusive. */
export function resolveMode(flags: { force?: boolean; queue?: boolean; wait?: boolean }): DeliveryMode {
  const chosen = (['force', 'queue', 'wait'] as const).filter((f) => flags[f])
  if (chosen.length > 1) {
    throw new TermbusError(`--${chosen[0]} and --${chosen[1]} are mutually exclusive — pick one`)
  }
  return chosen[0] ?? 'refuse'
}
