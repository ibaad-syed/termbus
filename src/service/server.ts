import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import { AppleScriptBackend } from '../backends/applescript.js'
import { TermbusError } from '../core/errors.js'
import type { Backend } from '../core/types.js'
import type { AutomationResult } from '../machine/automation.js'
import { PROTOCOL_VERSION, type ServiceRequest, type ServiceResponse } from './protocol.js'

/**
 * The request side of the resident service: runs, inside the process macOS
 * already lets control iTerm2, the iTerm2 calls that commands reached over
 * SSH hand over. Each request gets a fresh backend with the request's own
 * deadline, so a blocked osascript is killed instead of piling up.
 */

export const ALLOW_SERVICE_HOWTO = 'System Settings → Privacy & Security → Automation → node → iTerm2'

export const SERVICE_WAIT_MESSAGE = (ms: number) =>
  `the termbus service on this Mac waited ${Math.round(ms / 1000)}s for permission to control iTerm2 — on this Mac's screen, ` +
  `click Allow on '"node" wants to control iTerm2' (once; that is the termbus service, not SSH). If it was dismissed: ${ALLOW_SERVICE_HOWTO}.`

export const SERVICE_DENIED_MESSAGE = `the termbus service on this Mac is not allowed to control iTerm2 — turn it on in ${ALLOW_SERVICE_HOWTO}`

export interface ServerDeps {
  /** a backend whose iTerm2 calls end at `timeoutMs` */
  backend: (timeoutMs: number) => Backend
  automation: (waitMs: number) => Promise<AutomationResult>
  version: string
  /** exit so launchd starts the new code (KeepAlive) */
  restart: () => void
  /** Windows host: show a pane in a Windows Terminal window on this PC's screen */
  showPane?: (paneId: string) => Promise<void>
  /** Windows host: start `termbus <argv>` detached from the caller (it outlives an SSH session) */
  runDetached?: (argv: string[]) => Promise<number>
  /** Windows host: run ssh/scp in the person's session for a command that came in over SSH (see src/host/server.ts) */
  sshExec?: (file: string, args: string[], input: string | undefined, timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>
}

export function defaultServerDeps(version: string, automation: (waitMs: number) => Promise<AutomationResult>): ServerDeps {
  return {
    // launchd jobs have no pane of their own: no self pane to protect
    backend: (timeoutMs) => new AppleScriptBackend(null, undefined, { timeoutMs }),
    automation,
    version,
    restart: () => setTimeout(() => process.exit(0), 100),
  }
}

/** The service's own words for a blocked or denied iTerm2 call. */
export function serviceError(e: unknown, timeoutMs: number): { message: string; exitCode: number } {
  const msg = e instanceof Error ? e.message : String(e)
  const exitCode = e instanceof TermbusError ? e.exitCode : 1
  if (/did not answer within/.test(msg)) return { message: SERVICE_WAIT_MESSAGE(timeoutMs), exitCode: 7 }
  if (/blocked automation/.test(msg)) return { message: SERVICE_DENIED_MESSAGE, exitCode: 7 }
  return { message: msg, exitCode }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw new TermbusError(`service request: ${name} must be text`)
  return v
}

export async function handleRequest(deps: ServerDeps, req: ServiceRequest): Promise<ServiceResponse> {
  if (req.v !== PROTOCOL_VERSION) {
    return { v: PROTOCOL_VERSION, ok: false, error: { message: `termbus service speaks protocol ${PROTOCOL_VERSION}, got ${req.v} — update termbus on both Macs`, exitCode: 1 } }
  }
  const timeoutMs = Math.min(Math.max(Number(req.timeoutMs) || 20_000, 1000), 10 * 60_000)
  const a = req.args ?? {}
  const b = () => deps.backend(timeoutMs)
  try {
    let result: unknown
    switch (req.op) {
      case 'ping':
        result = { version: deps.version, pid: process.pid, protocol: PROTOCOL_VERSION }
        break
      case 'listPanes':
        result = await b().listPanes()
        break
      case 'listPanesIfRunning':
        result = (await b().listPanesIfRunning?.()) ?? null
        break
      case 'readScreen':
        result = await b().readScreen(str(a.paneId, 'paneId'))
        break
      case 'sendText':
        await b().sendText(str(a.paneId, 'paneId'), str(a.text, 'text'), a.submit === true)
        result = null
        break
      case 'setPaneName':
        await b().setPaneName?.(str(a.paneId, 'paneId'), str(a.name, 'name'))
        result = null
        break
      case 'createWindow':
        result = await b().createWindow!((a.opts ?? {}) as never)
        break
      case 'createTab':
        result = await b().createTab!(str(a.nearPaneId, 'nearPaneId'), (a.opts ?? {}) as never)
        break
      case 'splitPane':
        result = await b().splitPane!(str(a.paneId, 'paneId'), (a.opts ?? {}) as never)
        break
      case 'paneGeometry': {
        const g = await b().paneGeometry?.()
        result = g ? [...g.entries()] : null
        break
      }
      case 'tabTitles':
        result = (await b().tabTitles?.()) ?? null
        break
      case 'setTabTitles':
        result = await b().setTabTitles!((a.titles ?? []) as never)
        break
      case 'automation':
        result = await deps.automation(Math.min(Number(a.waitMs) || 5000, 5 * 60_000))
        break
      case 'restart':
        deps.restart()
        result = { restarting: true }
        break
      case 'paneProcesses':
        result = (await b().paneProcesses?.(str(a.tty, 'tty'))) ?? null
        break
      case 'closePane':
        if (!b().closePane) throw new TermbusError('this terminal cannot close panes')
        await b().closePane!(str(a.paneId, 'paneId'))
        result = null
        break
      case 'showPane':
        if (!deps.showPane) throw new TermbusError('showing a pane in a window is a Windows host feature')
        await deps.showPane(str(a.paneId, 'paneId'))
        result = null
        break
      case 'runDetached': {
        if (!deps.runDetached) throw new TermbusError('runDetached is a Windows host feature')
        const argv = Array.isArray(a.argv) && a.argv.every((x) => typeof x === 'string') ? (a.argv as string[]) : null
        if (!argv) throw new TermbusError('service request: argv must be a list of text')
        result = { pid: await deps.runDetached(argv) }
        break
      }
      case 'sshExec': {
        if (!deps.sshExec) throw new TermbusError('sshExec is a Windows host feature')
        const args = Array.isArray(a.args) && a.args.every((x) => typeof x === 'string') ? (a.args as string[]) : null
        if (!args) throw new TermbusError('service request: args must be a list of text')
        result = await deps.sshExec(str(a.file, 'file'), args, typeof a.input === 'string' ? a.input : undefined, Math.min(Number(a.timeoutMs) || 15_000, 15 * 60_000))
        break
      }
      default:
        throw new TermbusError(`termbus service: unknown request "${String(req.op)}" — update termbus on both Macs`)
    }
    return { v: PROTOCOL_VERSION, ok: true, result }
  } catch (e) {
    return { v: PROTOCOL_VERSION, ok: false, error: serviceError(e, timeoutMs) }
  }
}

/** Listen on the socket (0700 folder, 0600 socket). Returns the server; close() removes the socket. */
export function startServiceServer(path: string, deps: ServerDeps): Promise<Server> {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const st = statSync(dir)
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`${dir} is not owned by this user — not serving requests there`)
  rmSync(path, { force: true }) // a socket left by a service that died
  const server = createServer((sock) => {
    let buf = ''
    sock.on('data', async (d) => {
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0 || buf === '') return
      const line = buf.slice(0, nl)
      buf = ''
      let res: ServiceResponse
      try {
        res = await handleRequest(deps, JSON.parse(line) as ServiceRequest)
      } catch {
        res = { v: PROTOCOL_VERSION, ok: false, error: { message: 'termbus service: unreadable request', exitCode: 1 } }
      }
      if (!sock.destroyed) sock.end(`${JSON.stringify(res)}\n`)
    })
    sock.on('error', () => {})
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      chmodSync(path, 0o600)
      server.off('error', reject)
      server.on('close', () => rmSync(path, { force: true }))
      resolve(server)
    })
  })
}
