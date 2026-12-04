import { spawnSync } from 'node:child_process'
import { TermbusError } from '../core/errors.js'
import type { Backend, CreatePaneOptions, Pane } from '../core/types.js'
import { callService, ServiceUnavailableError, type ServiceOp } from '../service/protocol.js'

/**
 * The backend of every termbus command on Windows: the panes belong to the
 * termbus host (src/host), running in the person's desktop session; each
 * call goes to it over its named pipe. When the host is not answering, the
 * scheduled task that runs it is started once and the call tried again.
 */

export const HOST_TASK = 'termbus-host'

export const HOST_DOWN_MESSAGE =
  'the termbus host is not running on this PC (it owns the panes) — set it up with `termbus host install` ' +
  '(it starts at sign-in; someone must be signed in to Windows), or check it with `termbus host status`'

export function selfPaneIdFromEnv(env: Record<string, string | undefined>): string | null {
  return env.TERMBUS_PANE_ID || null
}

/** Ask Task Scheduler to start the host (no-op when it runs; fails when nobody is signed in). */
export function kickHostTask(): boolean {
  const r = spawnSync('schtasks.exe', ['/Run', '/TN', HOST_TASK], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  return r.status === 0
}

export class WindowsHostBackend implements Backend {
  readonly name = 'conpty-host'
  private kicked = false

  constructor(
    private readonly pipePath: string,
    private readonly selfPaneId: string | null,
    private readonly timeoutMs = 20_000,
    private readonly kick: () => boolean = kickHostTask,
  ) {}

  private async call<T>(op: ServiceOp, args: Record<string, unknown> = {}): Promise<T> {
    try {
      return (await callService(this.pipePath, op, args, { timeoutMs: this.timeoutMs })) as T
    } catch (e) {
      if (!(e instanceof ServiceUnavailableError)) throw e
      if (this.kicked || !this.kick()) throw new TermbusError(HOST_DOWN_MESSAGE, 7)
      this.kicked = true
      // the task starts node in the person's session: give it a few seconds to listen
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 500))
        try {
          return (await callService(this.pipePath, op, args, { timeoutMs: this.timeoutMs })) as T
        } catch (e2) {
          if (!(e2 instanceof ServiceUnavailableError)) throw e2
        }
      }
      throw new TermbusError(HOST_DOWN_MESSAGE, 7)
    }
  }

  private markSelf = (panes: Pane[]): Pane[] => panes.map((p) => ({ ...p, isSelf: this.selfPaneId !== null && p.id === this.selfPaneId }))

  async listPanes(): Promise<Pane[]> {
    return this.markSelf(await this.call<Pane[]>('listPanes'))
  }

  async listPanesIfRunning(): Promise<Pane[] | null> {
    return this.listPanes()
  }

  readScreen(paneId: string): Promise<string> {
    return this.call('readScreen', { paneId })
  }

  async sendText(paneId: string, text: string, submit: boolean): Promise<void> {
    await this.call('sendText', { paneId, text, submit })
  }

  async setPaneName(paneId: string, name: string): Promise<void> {
    await this.call('setPaneName', { paneId, name })
  }

  createWindow(opts: CreatePaneOptions = {}): Promise<string> {
    return this.call('createWindow', { opts })
  }

  createTab(nearPaneId: string, opts: CreatePaneOptions = {}): Promise<string> {
    return this.call('createTab', { nearPaneId, opts })
  }

  splitPane(paneId: string, opts: CreatePaneOptions & { stacked?: boolean } = {}): Promise<string> {
    return this.call('splitPane', { paneId, opts })
  }

  async tabTitles(): Promise<Array<{ windowIndex: number; tabIndex: number; title: string }> | null> {
    return this.call('tabTitles')
  }

  setTabTitles(titles: Array<{ paneId: string; title: string }>): Promise<string[]> {
    return this.call('setTabTitles', { titles })
  }

  paneProcesses(tty: string): Promise<string | null> {
    return this.call('paneProcesses', { tty })
  }

  async closePane(paneId: string): Promise<void> {
    await this.call('closePane', { paneId })
  }

  async showPane(paneId: string): Promise<void> {
    await this.call('showPane', { paneId })
  }

  runDetached(argv: string[]): Promise<{ pid: number }> {
    return this.call('runDetached', { argv })
  }

  async restart(): Promise<void> {
    await this.call('restart')
  }

  ping(): Promise<{ version: string; pid: number; protocol: number }> {
    return this.call('ping')
  }
}
