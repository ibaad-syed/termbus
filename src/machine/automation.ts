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
  /** who asked iTerm2: the termbus service (the normal way), or this SSH session (service down) */
  via?: 'service' | 'ssh'
  /** the service could not be reached */
  service?: 'down'
}

const SERVICE_HOWTO = 'System Settings → Privacy & Security → Automation → node → iTerm2'
const START_SERVICE = '`termbus snapshot --install` (in a terminal on that Mac)'

/**
 * The check as a command reached over SSH runs it: through this Mac's termbus
 * service, which is what macOS lets drive iTerm2; directly only when the
 * service is not there (and then it says so).
 */
export async function automationThroughService(
  socketPath: string,
  waitMs: number,
  direct: () => Promise<AutomationResult>,
): Promise<AutomationResult> {
  const { callService, ServiceUnavailableError } = await import('../service/protocol.js')
  try {
    const r = (await callService(socketPath, 'automation', { waitMs }, { timeoutMs: waitMs, replyMs: waitMs + 15_000 })) as AutomationResult
    return { ...r, via: 'service' }
  } catch (e) {
    if (e instanceof ServiceUnavailableError) return { ...(await direct()), via: 'ssh', service: 'down' }
    return { status: 'error', detail: e instanceof Error ? e.message.split('\n')[0] : String(e), via: 'service' }
  }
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
  if (r.via === 'service') {
    switch (r.status) {
      case 'ok':
        return `iTerm2 on ${name}: the termbus service may control it`
      case 'waiting':
        return `iTerm2 on ${name}: still waiting — on ${name}'s screen, click Allow on '"node" wants to control iTerm2' (once; that is the termbus service, not SSH), or turn it on in ${SERVICE_HOWTO}`
      case 'denied':
        return `iTerm2 on ${name}: the termbus service is DENIED — turn it on in ${SERVICE_HOWTO} (on ${name})`
      default:
        break // not running / no one logged in / errors read the same either way
    }
  }
  const lead = r.service === 'down' ? `termbus service not running on ${name} — start it there with ${START_SERVICE}. Asked directly instead: ` : ''
  return lead + describeDirect(name, r)
}

function describeDirect(name: string, r: AutomationResult): string {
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
export type SeatProblem = Exclude<AutomationStatus, 'ok' | 'error'> | 'service-waiting' | 'service-denied' | 'service-down'

export function classifyRemoteFailure(stderr: string): SeatProblem | null {
  if (/termbus service not running/.test(stderr)) return 'service-down'
  if (/termbus service on this Mac waited/.test(stderr)) return 'service-waiting'
  if (/termbus service on this Mac is not allowed/.test(stderr)) return 'service-denied'
  if (/did not answer within|sshd-keygen-wrapper/.test(stderr)) return 'waiting'
  if (/blocked automation|-1743/.test(stderr)) return 'denied'
  if (/iTerm2 is not running|iTerm2 is not available/.test(stderr)) return 'not-running'
  if (/no one is logged in/.test(stderr)) return 'no-console'
  return null
}

/** The status column of `list` for another seat. */
export function seatStatusText(name: string, s: SeatProblem): string {
  switch (s) {
    case 'service-waiting':
      return `needs permission (termbus service) — on ${name}'s screen, click Allow on '"node" wants to control iTerm2' (Automation → node → iTerm2)`
    case 'service-denied':
      return `permission denied (termbus service) — on ${name}: ${SERVICE_HOWTO}`
    case 'service-down':
      return `termbus service not running on ${name} — start it there with ${START_SERVICE}`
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
