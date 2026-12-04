import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TermbusError } from '../core/errors.js'

/**
 * The termbus service's request socket. macOS gives Automation permission per
 * pair (program → iTerm2): the resident service (`snapshot --watch`, a launchd
 * job) is the program allowed to drive iTerm2 on its Mac, while a command that
 * arrives over SSH runs as `sshd-keygen-wrapper`, which nobody approved. So a
 * command reached over SSH hands each iTerm2 call to the service through this
 * socket instead of running osascript itself.
 *
 * One JSON line each way per connection:
 *   → {"v":1,"op":"readScreen","args":{…},"timeoutMs":8000}
 *   ← {"v":1,"ok":true,"result":…} | {"v":1,"ok":false,"error":{"message":"…","exitCode":7}}
 * The socket lives in a 0700 folder and is itself 0600: only its owner can
 * connect, which is the same user the service acts as.
 */

export const PROTOCOL_VERSION = 1

export type ServiceOp =
  | 'ping'
  | 'listPanes'
  | 'listPanesIfRunning'
  | 'readScreen'
  | 'sendText'
  | 'setPaneName'
  | 'createWindow'
  | 'createTab'
  | 'splitPane'
  | 'paneGeometry'
  | 'tabTitles'
  | 'setTabTitles'
  | 'automation'
  | 'restart'
  // the Windows host (src/host): panes it owns
  | 'paneProcesses'
  | 'closePane'
  | 'showPane'
  | 'runDetached'
  | 'sshExec'

export interface ServiceRequest {
  v: number
  op: ServiceOp
  args?: Record<string, unknown>
  /** deadline for each iTerm2 call the service makes for this request */
  timeoutMs?: number
}

export type ServiceResponse =
  | { v: number; ok: true; result: unknown }
  | { v: number; ok: false; error: { message: string; exitCode: number } }

export function serviceSocketPath(env: Record<string, string | undefined> = process.env, home = homedir(), platform: string = process.platform): string {
  if (env.TERMBUS_AGENT_SOCKET) return env.TERMBUS_AGENT_SOCKET
  // Windows: the termbus host's named pipe (one per user; src/host/server.ts)
  if (platform === 'win32') return hostPipePath(env)
  const p = join(home, '.termbus', 'run', 'agent.sock')
  // a Unix socket path must stay under 104 bytes
  return p.length < 100 ? p : `/tmp/termbus-run-${process.getuid?.() ?? 'u'}/agent.sock`
}

/** `\\.\pipe\termbus-<user>`: where the Windows host listens. */
export function hostPipePath(env: Record<string, string | undefined> = process.env): string {
  const user = (env.USERNAME ?? env.USER ?? 'user').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  return `\\\\.\\pipe\\termbus-${user}`
}

/** The service could not be reached at all (not running, old version, socket gone). */
export class ServiceUnavailableError extends Error {
  constructor(public readonly reason: string) {
    super(`termbus service not reachable (${reason})`)
    this.name = 'ServiceUnavailableError'
  }
}

/** The service took the request but gave no answer in time. */
export class ServiceTimeoutError extends TermbusError {
  constructor(ms: number) {
    super(`the termbus service on this Mac took the request but did not answer within ${Math.round(ms / 1000)}s`, 7)
  }
}

export interface CallOptions {
  /** per-iTerm2-call deadline inside the service */
  timeoutMs?: number
  /** how long to wait for the whole reply (default: timeoutMs × retries + slack) */
  replyMs?: number
  connectMs?: number
}

export function callService(path: string, op: ServiceOp, args: Record<string, unknown> = {}, o: CallOptions = {}): Promise<unknown> {
  const timeoutMs = o.timeoutMs ?? 20_000
  const replyMs = o.replyMs ?? timeoutMs * 3 + 5000
  return new Promise((resolve, reject) => {
    const sock = connect(path)
    let buf = ''
    let connected = false
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      clearTimeout(replyTimer)
      sock.destroy()
      fn()
    }
    const connectTimer = setTimeout(() => done(() => reject(new ServiceUnavailableError('no connection'))), o.connectMs ?? 1500)
    let replyTimer: NodeJS.Timeout | undefined
    sock.once('connect', () => {
      connected = true
      clearTimeout(connectTimer)
      replyTimer = setTimeout(() => done(() => reject(new ServiceTimeoutError(replyMs))), replyMs)
      const req: ServiceRequest = { v: PROTOCOL_VERSION, op, args, timeoutMs }
      sock.write(`${JSON.stringify(req)}\n`)
    })
    sock.on('data', (d) => {
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      let res: ServiceResponse
      try {
        res = JSON.parse(buf.slice(0, nl)) as ServiceResponse
      } catch {
        return done(() => reject(new ServiceUnavailableError('unreadable reply')))
      }
      if (res.ok) done(() => resolve(res.result))
      else done(() => reject(new TermbusError(res.error.message, res.error.exitCode)))
    })
    sock.on('error', (e: NodeJS.ErrnoException) =>
      done(() => reject(connected ? new ServiceTimeoutError(replyMs) : new ServiceUnavailableError(e.code ?? e.message))),
    )
    sock.on('close', () => done(() => reject(connected ? new ServiceUnavailableError('closed without a reply') : new ServiceUnavailableError('closed'))))
  })
}
