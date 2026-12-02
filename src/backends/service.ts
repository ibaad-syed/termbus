import { TermbusError } from '../core/errors.js'
import type { Backend, CreatePaneOptions, Pane } from '../core/types.js'
import { callService, ServiceUnavailableError, type ServiceOp } from '../service/protocol.js'

/**
 * The backend of a termbus command that arrived over SSH: every iTerm2 call
 * goes to this Mac's termbus service (the process macOS already allows to
 * control iTerm2). When the service cannot be reached, it falls back to
 * running osascript directly (with its deadline) — which only works if
 * `sshd-keygen-wrapper` was allowed too — and says how to start the service.
 */

export const SERVICE_DOWN_NOTE =
  'termbus service not running on this Mac; start it there with `termbus snapshot --install` (in a terminal on that Mac)'

type GeometryMap = Awaited<ReturnType<NonNullable<Backend['paneGeometry']>>>

export class ServiceBackend implements Backend {
  readonly name = 'applescript-via-service'
  private down = false

  constructor(
    private readonly socketPath: string,
    private readonly fallback: Backend,
    private readonly selfSessionId: string | null,
    /** each iTerm2 call's deadline inside the service */
    private readonly timeoutMs: number,
  ) {}

  /** The service, or the direct way when it is not there. */
  private async via<T>(op: ServiceOp, args: Record<string, unknown>, direct: () => Promise<T>, decode: (r: unknown) => T = (r) => r as T): Promise<T> {
    if (!this.down) {
      try {
        return decode(await callService(this.socketPath, op, args, { timeoutMs: this.timeoutMs }))
      } catch (e) {
        if (!(e instanceof ServiceUnavailableError)) throw e
        this.down = true
      }
    }
    try {
      return await direct()
    } catch (e) {
      if (e instanceof TermbusError) throw new TermbusError(`${SERVICE_DOWN_NOTE}. Then: ${e.message}`, e.exitCode)
      throw e
    }
  }

  private markSelf = (panes: Pane[]): Pane[] => panes.map((p) => ({ ...p, isSelf: this.selfSessionId !== null && p.id === this.selfSessionId }))

  listPanes(): Promise<Pane[]> {
    return this.via('listPanes', {}, () => this.fallback.listPanes(), (r) => this.markSelf(r as Pane[]))
  }

  listPanesIfRunning(): Promise<Pane[] | null> {
    return this.via(
      'listPanesIfRunning',
      {},
      async () => (this.fallback.listPanesIfRunning ? this.fallback.listPanesIfRunning() : this.fallback.listPanes()),
      (r) => (r === null ? null : this.markSelf(r as Pane[])),
    )
  }

  readScreen(paneId: string): Promise<string> {
    return this.via('readScreen', { paneId }, () => this.fallback.readScreen(paneId))
  }

  sendText(paneId: string, text: string, submit: boolean): Promise<void> {
    return this.via('sendText', { paneId, text, submit }, () => this.fallback.sendText(paneId, text, submit), () => undefined)
  }

  setPaneName(paneId: string, name: string): Promise<void> {
    return this.via('setPaneName', { paneId, name }, async () => this.fallback.setPaneName?.(paneId, name), () => undefined)
  }

  createWindow(opts: CreatePaneOptions = {}): Promise<string> {
    return this.via('createWindow', { opts }, () => this.fallback.createWindow!(opts))
  }

  createTab(nearPaneId: string, opts: CreatePaneOptions = {}): Promise<string> {
    return this.via('createTab', { nearPaneId, opts }, () => this.fallback.createTab!(nearPaneId, opts))
  }

  splitPane(paneId: string, opts: CreatePaneOptions & { stacked?: boolean } = {}): Promise<string> {
    return this.via('splitPane', { paneId, opts }, () => this.fallback.splitPane!(paneId, opts))
  }

  paneGeometry(): Promise<GeometryMap> {
    return this.via(
      'paneGeometry',
      {},
      async () => (this.fallback.paneGeometry ? this.fallback.paneGeometry() : null),
      (r) => (r === null ? null : new Map(r as Array<[string, NonNullable<GeometryMap> extends Map<string, infer V> ? V : never]>)),
    )
  }

  tabTitles(): Promise<Array<{ windowIndex: number; tabIndex: number; title: string }> | null> {
    return this.via('tabTitles', {}, async () => (this.fallback.tabTitles ? this.fallback.tabTitles() : null))
  }

  setTabTitles(titles: Array<{ paneId: string; title: string }>): Promise<string[]> {
    return this.via('setTabTitles', { titles }, async () => (this.fallback.setTabTitles ? this.fallback.setTabTitles(titles) : titles.map((t) => t.paneId)))
  }
}

/** A command that came in over SSH (a person's ssh shell, or another seat's termbus). */
export function reachedOverSsh(env: Record<string, string | undefined> = process.env): boolean {
  if (env.TERMBUS_DIRECT === '1') return false
  return !!env.SSH_CONNECTION || !!env.TERMBUS_OSA_TIMEOUT_MS
}
