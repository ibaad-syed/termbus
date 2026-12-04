import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import { TermbusError } from './errors.js'
import { shellQuote } from '../restore/resume-command.js'

/**
 * `termbus spawn`: start a NEW agent session with a task, on this Mac or
 * another. The pure parts live here (argv, flags, worktree paths, the
 * finished-notice text); src/commands/spawn.ts does the I/O.
 */

export type SpawnKind = 'claude' | 'codex'

export const MAX_SPAWN_PROMPT = 200_000

/**
 * Flags that would stop the agent from being an interactive session with this
 * task: print mode exits after one answer, resume/continue open another
 * conversation, and Claude's session id is chosen by termbus.
 */
const REFUSED_FLAGS: Record<SpawnKind, RegExp> = {
  claude: /^(-p|--print|-r|--resume|-c|--continue|--session-id|--fork-session)(=.*)?$/,
  codex: /^(exec|e|resume|apply|login|logout|mcp|-h|--help|-V|--version)$/,
}

/** `--flags "<extra cli flags>"`: split on spaces; each word is passed as one argument (quoted, never run by a shell). */
export function parseExtraFlags(kind: SpawnKind, s: string | undefined): string[] {
  const words = (s ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length > 0 && !words[0].startsWith('-')) {
    throw new TermbusError(`--flags must start with a flag (e.g. "--model opus"), got "${words[0]}"`, 2)
  }
  const bad = words.find((w) => REFUSED_FLAGS[kind].test(w))
  if (bad) throw new TermbusError(`--flags: ${bad} is not allowed for spawn (it would not start a new interactive ${kind} session with the task)`, 2)
  return words
}

/**
 * The agent command line. The task goes FIRST, before any flag: a flag that
 * takes several values (`--add-dir a b`) would otherwise swallow it. It starts
 * with the sender envelope `[termbus-msg …]`, so it can never parse as a flag,
 * a subcommand or a slash command. Claude gets a session id chosen here, so the
 * caller knows it at once.
 */
export function spawnArgv(kind: SpawnKind, firstMessage: string, flags: string[], sessionId: string | null): string[] {
  if (!firstMessage.startsWith('[')) throw new Error('spawn: the first message must start with its envelope')
  const id = kind === 'claude' && sessionId ? ['--session-id', sessionId] : []
  return [kind, firstMessage, ...flags, ...id]
}

export function spawnLine(cwd: string, argv: string[]): string {
  return `cd ${shellQuote(cwd)} && ${argv.map(shellQuote).join(' ')}`
}

export function newClaudeSessionId(): string {
  return randomUUID()
}

/** `<repo>/.worktrees/<branch, / → ->`: where `--worktree <branch>` puts the session. */
export function worktreeDir(mainRoot: string, branch: string): string {
  return join(mainRoot, '.worktrees', branch.replace(/\//g, '-'))
}

/** Is `dir` the user's home or inside it (both real paths)? */
export function insideHome(dir: string, home: string): boolean {
  return dir === home || dir.startsWith(home.endsWith(sep) ? home : home + sep)
}

/** insideHome for several roots; Windows paths compare without case. */
export function insideRoots(dir: string, roots: string[], platform: string = process.platform): boolean {
  if (platform !== 'win32') return roots.some((r) => insideHome(dir, r))
  const norm = (p: string) => p.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '')
  return roots.some((r) => norm(dir) === norm(r) || norm(dir).startsWith(`${norm(r)}\\`))
}

/**
 * Windows: the PowerShell line a spawned pane runs (the pane stays a
 * PowerShell afterwards). The task is NOT an argument here: the agent may
 * start through a .cmd wrapper, and cmd.exe would read `&`, `|`, `%` in it;
 * the host types it into the composer instead (CreatePaneOptions.firstMessage).
 * Flags are plain words, checked here for the same reason.
 */
export function windowsAgentLine(command: string, flags: string[], sessionId: string | null): string {
  const bad = flags.find((f) => !/^[A-Za-z0-9._:/=@+,\\-]+$/.test(f))
  if (bad) throw new TermbusError(`--flags: "${bad}" has characters a Windows command line would read (only letters, digits and . _ : / = @ + , - \\)`, 2)
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  const id = sessionId ? ['--session-id', sessionId] : []
  return `& ${q(command)} ${[...flags, ...id].map(q).join(' ')}`.trimEnd()
}

/** The notice the spawned session's watcher sends when the worker stops. */
export function finishedNotice(o: {
  label: string
  kind: string
  sessionId: string | null
  cwd: string
  event: 'idle' | 'exited' | 'closed' | 'timeout'
  tail: string
}): string {
  const what =
    o.event === 'idle'
      ? 'finished its turn and is idle'
      : o.event === 'exited'
        ? `exited (the ${o.kind} process ended)`
        : o.event === 'closed'
          ? 'is gone (its pane was closed)'
          : 'is still not done after the watch limit — no longer watched'
  const head = `spawned ${o.kind} worker ${o.label}${o.sessionId ? ` (session ${o.sessionId})` : ''} in ${o.cwd} ${what}.`
  const tail = o.tail.trim()
  return tail ? `${head} Last screen lines:\n${tail}` : head
}

/** The last non-empty screen lines, trimmed, at most `max` characters. */
export function screenTail(screen: string, lines = 15, max = 1500): string {
  const kept = screen
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^[─━-]{10,}$/.test(l.trim()))
    .slice(-lines)
    .join('\n')
  return kept.length > max ? kept.slice(kept.length - max) : kept
}

/** Has the watched agent finished? Busy once (or long enough), then idle twice in a row. */
export function watchStep(
  st: { sawBusy: boolean; idleCount: number; startedMs: number },
  state: 'idle' | 'busy' | 'awaiting-input',
  nowMs: number,
  graceMs = 20_000,
): { sawBusy: boolean; idleCount: number; startedMs: number; done: boolean } {
  const sawBusy = st.sawBusy || state !== 'idle'
  const idleCount = state === 'idle' ? st.idleCount + 1 : 0
  const ready = sawBusy || nowMs - st.startedMs >= graceMs
  return { sawBusy, idleCount, startedMs: st.startedMs, done: ready && idleCount >= 2 }
}
