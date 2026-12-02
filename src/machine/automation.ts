import { itermInstanceFromPs } from '../restore/capture.js'
import type { Runner } from '../core/remote.js'

/**
 * Can termbus, reached over SSH, drive iTerm2 on this Mac? macOS asks once,
 * on the Mac's own screen, whether "sshd-keygen-wrapper" may control iTerm2;
 * until someone clicks Allow, every osascript hangs. These checks tell that
 * apart from a Mac that is simply off.
 */

export type AutomationStatus = 'ok' | 'waiting' | 'denied' | 'not-running' | 'no-console' | 'error'

export interface AutomationResult {
  status: AutomationStatus
  detail?: string
}

/** Who is at the screen: `root` means the login window (no one logged in). */
export async function consoleUser(run: Runner): Promise<string> {
  const r = await run('stat', ['-f', '%Su', '/dev/console'], { timeoutMs: 5000 })
  return r.code === 0 ? r.stdout.trim() : ''
}

export async function itermRunning(run: Runner): Promise<boolean> {
  const r = await run('ps', ['-axo', 'pid=,lstart=,comm='], { timeoutMs: 10_000 })
  return r.code === 0 && itermInstanceFromPs(r.stdout) !== null
}

/** Ask iTerm2 something harmless, waiting up to `waitMs` for the person to answer macOS's prompt. */
export async function automationCheck(run: Runner, waitMs: number): Promise<AutomationResult> {
  if (!(await itermRunning(run))) return { status: 'not-running' }
  const who = await consoleUser(run)
  if (who === 'root' || who === '') return { status: 'no-console', detail: 'the login window is showing' }
  const r = await run('osascript', ['-e', 'tell application "iTerm2" to count windows'], { timeoutMs: waitMs })
  if (r.timedOut) return { status: 'waiting' }
  if (r.code === 0) return { status: 'ok' }
  if (/-1743|not allowed|authoriz/i.test(r.stderr)) return { status: 'denied' }
  return { status: 'error', detail: r.stderr.trim().split('\n')[0] ?? `exit ${r.code}` }
}

export const ALLOW_HOWTO = 'System Settings → Privacy & Security → Automation → sshd-keygen-wrapper → iTerm2'

/** One line for a person, about the Mac called `name`. */
export function describeAutomation(name: string, r: AutomationResult): string {
  switch (r.status) {
    case 'ok':
      return `iTerm2 on ${name}: termbus may control it`
    case 'waiting':
      return `iTerm2 on ${name}: still waiting — click Allow on ${name}'s screen ("wants to control iTerm2"), or turn it on in ${ALLOW_HOWTO}`
    case 'denied':
      return `iTerm2 on ${name}: permission DENIED — turn it on in ${ALLOW_HOWTO} (on ${name})`
    case 'not-running':
      return `iTerm2 on ${name}: not running — open iTerm2 there; macOS will then ask once to let termbus control it`
    case 'no-console':
      return `iTerm2 on ${name}: no one is logged in at its screen — log in there, then open iTerm2`
    default:
      return `iTerm2 on ${name}: could not check (${r.detail ?? 'unknown error'})`
  }
}

/** What a failed remote `list`/`check` said, as a seat status (null: nothing iTerm-specific). */
export function classifyRemoteFailure(stderr: string): Exclude<AutomationStatus, 'ok' | 'error'> | null {
  if (/did not answer within|sshd-keygen-wrapper/.test(stderr)) return 'waiting'
  if (/blocked automation|-1743/.test(stderr)) return 'denied'
  if (/iTerm2 is not running|iTerm2 is not available/.test(stderr)) return 'not-running'
  if (/no one is logged in/.test(stderr)) return 'no-console'
  return null
}

/** The status column of `list` for another seat. */
export function seatStatusText(name: string, s: Exclude<AutomationStatus, 'ok' | 'error'>): string {
  switch (s) {
    case 'waiting':
      return `needs permission — click Allow on ${name}'s screen (Automation → iTerm2)`
    case 'denied':
      return `permission denied — on ${name}: ${ALLOW_HOWTO}`
    case 'not-running':
      return 'iTerm2 not running'
    case 'no-console':
      return 'no one logged in'
  }
}
