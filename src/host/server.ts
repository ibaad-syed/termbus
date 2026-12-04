import { spawn } from 'node:child_process'
import { createServer, type Server, type Socket } from 'node:net'
import { TermbusError } from '../core/errors.js'
import { handleRequest, type ServerDeps } from '../service/server.js'
import { PROTOCOL_VERSION, type ServiceRequest, type ServiceResponse } from '../service/protocol.js'
import { openViewer, type PtyHost } from './pty-host.js'

/**
 * The Windows host's named pipe. Requests are the termbus service's (one JSON
 * line each way, src/service/protocol.ts), served by the same handler, so
 * every termbus command on the PC — local, or reached over SSH from a Mac —
 * drives the host's panes the way a Mac's commands drive iTerm2.
 *
 * One more request, `attach`, turns the connection into a live view of a
 * pane: after the reply line, the host sends the pane's output as it comes
 * and the viewer sends JSON lines ({"i":"<keys>"} or {"cols":…,"rows":…}).
 *
 * The pipe is the user's own: Windows gives a pipe's creator full access and
 * other accounts read access only, and a request needs write access.
 */

/** Only these commands may be started by `runDetached` (the spawn watcher). */
const DETACHABLE = new Set(['spawn-watch'])

export function hostServerDeps(host: PtyHost, version: string, cli: string, exit: () => void): ServerDeps {
  return {
    backend: () => host,
    // Windows has no Automation permission: the host is always allowed to drive its own panes
    automation: async () => ({ status: 'ok' }),
    version,
    restart: () => setTimeout(exit, 100),
    showPane: async (paneId) => {
      const pane = (await host.listPanes()).find((p) => p.id === paneId)
      if (!pane) throw new TermbusError('pane disappeared (session not found) — run `termbus list` again', 2)
      openViewer(cli, paneId, `termbus ${pane.label} ${pane.title}`.slice(0, 80))
    },
    runDetached: async (argv) => {
      if (!DETACHABLE.has(argv[0] ?? '')) throw new TermbusError(`the host starts only ${[...DETACHABLE].join(', ')} in the background`)
      const child = spawn(process.execPath, [cli, ...argv], { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      child.unref()
      return child.pid ?? 0
    },
    // Windows' ssh.exe, started from a command that itself came in over SSH (sshd's
    // session), prints the remote output and then never exits; from the person's
    // session it works. So those commands hand their ssh/scp calls to the host.
    sshExec: async (file, args, input, timeoutMs) => {
      if (file !== 'ssh' && file !== 'scp') throw new TermbusError('the host runs only ssh and scp for other commands')
      const { defaultRunner } = await import('../core/remote.js')
      return defaultRunner(file, args, { timeoutMs, input })
    },
  }
}

function attachConnection(host: PtyHost, sock: Socket, args: Record<string, unknown>, rest: string): void {
  const paneId = typeof args.paneId === 'string' ? args.paneId : ''
  const cols = Number(args.cols)
  const rows = Number(args.rows)
  let view: ReturnType<PtyHost['attach']>
  try {
    sock.write(`${JSON.stringify({ v: PROTOCOL_VERSION, ok: true, result: null })}\n`)
    view = host.attach(paneId, (d) => sock.write(d), cols && rows ? { cols, rows } : undefined)
  } catch (e) {
    const err = { message: e instanceof Error ? e.message : String(e), exitCode: e instanceof TermbusError ? e.exitCode : 1 }
    sock.end(`${JSON.stringify({ v: PROTOCOL_VERSION, ok: false, error: err })}\n`)
    return
  }
  let buf = rest
  const take = () => {
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      try {
        const m = JSON.parse(line) as { i?: string; cols?: number; rows?: number }
        if (typeof m.i === 'string') view.write(m.i)
        if (typeof m.cols === 'number' && typeof m.rows === 'number') view.resize(m.cols, m.rows)
      } catch {
        // not a viewer message: ignore
      }
    }
  }
  take()
  sock.on('data', (d) => {
    buf += d.toString('utf8')
    take()
  })
  sock.on('close', () => view.detach())
}

export function startHostServer(path: string, host: PtyHost, deps: ServerDeps): Promise<Server> {
  const server = createServer((sock) => {
    let buf = ''
    let handled = false
    sock.on('error', () => {})
    sock.on('data', async (d) => {
      if (handled) return
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      handled = true
      const line = buf.slice(0, nl)
      const rest = buf.slice(nl + 1)
      buf = ''
      let req: ServiceRequest
      try {
        req = JSON.parse(line) as ServiceRequest
      } catch {
        sock.end(`${JSON.stringify({ v: PROTOCOL_VERSION, ok: false, error: { message: 'termbus host: unreadable request', exitCode: 1 } })}\n`)
        return
      }
      if ((req.op as string) === 'attach') {
        sock.removeAllListeners('data')
        attachConnection(host, sock, req.args ?? {}, rest)
        return
      }
      const res: ServiceResponse = await handleRequest(deps, req)
      if (!sock.destroyed) sock.end(`${JSON.stringify(res)}\n`)
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EADDRINUSE' ? new TermbusError('a termbus host is already running for this user', 1) : e),
    )
    server.listen(path, () => resolve(server))
  })
}
