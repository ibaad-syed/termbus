import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { composerText } from '../core/delivery.js'
import { TermbusError } from '../core/errors.js'
import { agentScreenState } from '../core/idle.js'
import type { Backend, CreatePaneOptions, Pane } from '../core/types.js'
import type { HeadlessTerminal, HostDeps, IPty } from './deps.js'
import { parseProcessTable, PROCESS_TABLE_PS, psRowsForPane, type WinProcess } from './winprocs.js'

const execFileP = promisify(execFile)

/**
 * The Windows host: the panes termbus reads and types into on a PC. Windows
 * Terminal has no API to read a pane or write to one, so the host owns its
 * panes: each is a ConPTY (node-pty) running PowerShell or an agent, mirrored
 * into a headless xterm screen that `check` reads. Panes are arranged as
 * windows → tabs → panes, labelled by position like iTerm2's (w1.t2.p1). A
 * person can watch (and type into) any pane in a Windows Terminal window
 * (`termbus host show`); closing that window leaves the pane running.
 *
 * It runs in the signed-in person's desktop session (Task Scheduler, at
 * logon), so what panes start (Electron apps, a dev server's browser) has a
 * screen. Commands reach it over a named pipe (src/host/server.ts).
 */

export const DEFAULT_COLS = 120
export const DEFAULT_ROWS = 40
const SCROLLBACK = 2000
const PROCESS_TABLE_TTL_MS = 1500

interface HostPane {
  id: string
  serial: number
  pty: IPty
  term: HeadlessTerminal
  title: string
  /** set by setPaneName; wins over the program's own title */
  name: string | null
  /** callbacks of attached viewers */
  viewers: Set<(data: string) => void>
  serializer: { serialize(o?: { scrollback?: number }): string } | null
  /** the size before the first viewer resized it; put back when the last one leaves */
  sizeBefore: { cols: number; rows: number } | null
  exited: boolean
}

interface HostTab {
  title: string | null
  panes: HostPane[]
}

interface HostWindow {
  tabs: HostTab[]
}

export interface PtyHostOptions {
  /** the shell a plain pane runs (default: powershell.exe -NoLogo) */
  shell?: string[]
  /** where a plain pane starts (default: the user's home) */
  cwd?: string
  env?: Record<string, string | undefined>
  /** the process table (tests inject one) */
  processTable?: () => Promise<WinProcess[]>
}

const b64 = (s: string) => Buffer.from(s, 'utf16le').toString('base64')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** PowerShell's single-quoted literal. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/** The argv a pane runs for `command` (a PowerShell line): the shell, staying open after it (`-NoExit`). */
export function shellArgvFor(shell: string[], command: string | undefined): string[] {
  if (!command) return shell
  return [...shell, '-NoExit', '-EncodedCommand', b64(command)]
}

export class PtyHost implements Backend {
  readonly name = 'conpty-host'
  private windows: HostWindow[] = []
  private serial = 0
  private table: { at: number; rows: Promise<WinProcess[]> } | null = null
  private readonly shell: string[]
  private readonly cwd: string
  private readonly env: Record<string, string>

  constructor(
    private readonly deps: HostDeps,
    private readonly o: PtyHostOptions = {},
  ) {
    const env = o.env ?? process.env
    this.shell = o.shell ?? ['powershell.exe', '-NoLogo']
    this.cwd = o.cwd ?? env.USERPROFILE ?? process.cwd()
    this.env = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'))
  }

  // ---- layout

  private allPanes(): Array<{ pane: HostPane; w: number; t: number; p: number }> {
    const out: Array<{ pane: HostPane; w: number; t: number; p: number }> = []
    this.windows.forEach((win, wi) => win.tabs.forEach((tab, ti) => tab.panes.forEach((pane, pi) => out.push({ pane, w: wi + 1, t: ti + 1, p: pi + 1 }))))
    return out
  }

  private find(paneId: string): { pane: HostPane; win: HostWindow; tab: HostTab } {
    for (const win of this.windows) for (const tab of win.tabs) for (const pane of tab.panes) if (pane.id === paneId) return { pane, win, tab }
    throw new TermbusError('pane disappeared (session not found) — run `termbus list` again', 2)
  }

  private findByTty(tty: string): HostPane | null {
    const t = tty.replace(/^\/dev\//, '')
    return this.allPanes().find(({ pane }) => `conpty${pane.serial}` === t)?.pane ?? null
  }

  async listPanes(): Promise<Pane[]> {
    return this.allPanes().map(({ pane, w, t, p }) => ({
      id: pane.id,
      label: `w${w}.t${t}.p${p}`,
      title: pane.name ?? pane.title,
      tty: `conpty${pane.serial}`,
      isSelf: false,
      windowIndex: w,
      tabIndex: t,
      paneIndex: p,
    }))
  }

  async listPanesIfRunning(): Promise<Pane[] | null> {
    return this.listPanes()
  }

  // ---- screen and input

  async readScreen(paneId: string): Promise<string> {
    const { pane } = this.find(paneId)
    await new Promise<void>((r) => pane.term.write('', r)) // let queued output land first
    return screenText(pane.term)
  }

  async sendText(paneId: string, text: string, submit: boolean): Promise<void> {
    const { pane } = this.find(paneId)
    if (text) pane.pty.write(text)
    if (submit) {
      // as on iTerm2: Enter as its own write, so an agent TUI does not read it as part of a paste
      await sleep(200)
      this.find(paneId).pane.pty.write('\r')
    }
  }

  async setPaneName(paneId: string, name: string): Promise<void> {
    this.find(paneId).pane.name = name.slice(0, 120) || null
  }

  // ---- creating panes

  async createWindow(opts: CreatePaneOptions = {}): Promise<string> {
    const tab: HostTab = { title: null, panes: [] }
    this.windows.push({ tabs: [tab] })
    return this.open(tab, opts)
  }

  async createTab(nearPaneId: string, opts: CreatePaneOptions = {}): Promise<string> {
    const { win } = this.find(nearPaneId)
    const tab: HostTab = { title: null, panes: [] }
    win.tabs.push(tab)
    return this.open(tab, opts)
  }

  async splitPane(paneId: string, opts: CreatePaneOptions & { stacked?: boolean } = {}): Promise<string> {
    const { tab } = this.find(paneId)
    return this.open(tab, opts)
  }

  async tabTitles(): Promise<Array<{ windowIndex: number; tabIndex: number; title: string }>> {
    const out: Array<{ windowIndex: number; tabIndex: number; title: string }> = []
    this.windows.forEach((w, wi) => w.tabs.forEach((t, ti) => t.title && out.push({ windowIndex: wi + 1, tabIndex: ti + 1, title: t.title })))
    return out
  }

  async setTabTitles(titles: Array<{ paneId: string; title: string }>): Promise<string[]> {
    const missed: string[] = []
    for (const { paneId, title } of titles) {
      try {
        this.find(paneId).tab.title = title.slice(0, 120)
      } catch {
        missed.push(paneId)
      }
    }
    return missed
  }

  async closePane(paneId: string): Promise<void> {
    const { pane } = this.find(paneId)
    pane.pty.kill()
    this.remove(pane)
  }

  private open(tab: HostTab, opts: CreatePaneOptions): string {
    const argv = opts.argv ?? shellArgvFor(this.shell, opts.command)
    const cwd = opts.cwd ?? this.cwd
    if (!existsSync(cwd)) throw new TermbusError(`no such folder on this PC: ${cwd}`, 2)
    const id = randomUUID().toUpperCase()
    const serial = ++this.serial
    const env = { ...this.env, ...(opts.env ?? {}), TERMBUS_PANE_ID: id, TERM_PROGRAM: 'termbus' }
    const pty = this.deps.pty.spawn(argv[0], argv.slice(1), { name: 'xterm-256color', cols: DEFAULT_COLS, rows: DEFAULT_ROWS, cwd, env, useConpty: true })
    const term = new this.deps.Terminal({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
    const pane: HostPane = { id, serial, pty, term, title: programTitle(argv), name: null, viewers: new Set(), serializer: null, sizeBefore: null, exited: false }
    term.onTitleChange((t) => {
      // PowerShell titles itself with its full path: keep the program's name
      const title = t.trim().replace(/^[A-Za-z]:\\(?:[^\\]+\\)*([^\\]+?)(\.exe)?$/i, '$1')
      if (title) pane.title = title
    })
    pty.onData((d) => {
      term.write(d)
      for (const v of pane.viewers) v(d)
    })
    pty.onExit(() => {
      pane.exited = true
      this.remove(pane)
    })
    tab.panes.push(pane)
    if (opts.firstMessage) void this.typeWhenReady(pane, opts.firstMessage.kind, opts.firstMessage.text)
    return id
  }

  /** A pane whose program ended goes away, as iTerm2 closes it; empty tabs and windows too. */
  private remove(pane: HostPane): void {
    for (const v of pane.viewers) v('\r\n[termbus: the pane has closed]\r\n')
    pane.viewers.clear()
    for (const win of this.windows) for (const tab of win.tabs) tab.panes = tab.panes.filter((p) => p !== pane)
    for (const win of this.windows) win.tabs = win.tabs.filter((t) => t.panes.length > 0)
    this.windows = this.windows.filter((w) => w.tabs.length > 0)
    setTimeout(() => pane.term.dispose(), 1000)
  }

  /**
   * The spawn task, typed into the agent once its composer is up: on Windows
   * the agent may start through a .cmd wrapper, and cmd.exe would read `&`,
   * `|`, `%` in a task given as an argument. Typed text is never parsed by a
   * shell. Waits out a trust dialog (a person answers it) for up to 15 min.
   */
  private async typeWhenReady(pane: HostPane, kind: string, text: string): Promise<void> {
    const start = Date.now()
    let prev = ''
    let stable = 0
    while (Date.now() - start < 15 * 60_000 && !pane.exited) {
      await sleep(500)
      const screen = screenText(pane.term)
      const ready = Date.now() - start > 3000 && screen.trim() !== '' && agentScreenState(kind, screen) === 'idle' && composerVisible(screen)
      stable = ready && screen === prev ? stable + 1 : 0
      prev = screen
      if (stable >= 2) {
        pane.pty.write(composerText(kind, text))
        await sleep(400)
        if (!pane.exited) pane.pty.write('\r')
        return
      }
    }
  }

  // ---- processes

  private processTable(): Promise<WinProcess[]> {
    if (this.o.processTable) return this.o.processTable()
    if (this.table && Date.now() - this.table.at < PROCESS_TABLE_TTL_MS) return this.table.rows
    const rows = execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_PS], {
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      timeout: 20_000,
    }).then(({ stdout }) => parseProcessTable(stdout))
    this.table = { at: Date.now(), rows }
    rows.catch(() => {
      this.table = null
    })
    return rows
  }

  async paneProcesses(tty: string): Promise<string | null> {
    const pane = this.findByTty(tty)
    if (!pane) return null
    return psRowsForPane(await this.processTable(), pane.pty.pid)
  }

  // ---- viewers

  /** Follow a pane: the screen as it is now (with colours), then its output as it comes; returns detach. */
  attach(paneId: string, onData: (d: string) => void, size?: { cols: number; rows: number }): { write(d: string): void; resize(cols: number, rows: number): void; detach(): void } {
    const { pane } = this.find(paneId)
    const resize = (cols: number, rows: number) => {
      if (!(cols > 10 && rows > 5 && cols < 1000 && rows < 500)) return
      if (cols === pane.term.cols && rows === pane.term.rows) return
      pane.pty.resize(cols, rows)
      pane.term.resize(cols, rows)
    }
    if (pane.viewers.size === 0) pane.sizeBefore = { cols: pane.term.cols, rows: pane.term.rows }
    if (size) resize(size.cols, size.rows)
    if (!pane.serializer) {
      pane.serializer = new this.deps.SerializeAddon()
      pane.term.loadAddon(pane.serializer)
    }
    onData(`\x1b[2J\x1b[H${pane.serializer.serialize({ scrollback: 0 })}`)
    pane.viewers.add(onData)
    return {
      write: (d) => {
        if (!pane.exited) pane.pty.write(d)
      },
      resize,
      detach: () => {
        pane.viewers.delete(onData)
        // `check` reads the pane at its usual size again once nobody watches
        if (pane.viewers.size === 0 && pane.sizeBefore && !pane.exited) resize(pane.sizeBefore.cols, pane.sizeBefore.rows)
      },
    }
  }

  /** Close every pane (host shutdown). */
  closeAll(): void {
    for (const { pane } of this.allPanes()) pane.pty.kill()
  }
}

/** The visible screen as text: one line per row, right-trimmed, trailing blank rows dropped. */
export function screenText(term: Pick<HeadlessTerminal, 'rows' | 'buffer'>): string {
  const buf = term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < term.rows; i++) lines.push(buf.getLine(buf.baseY + i)?.translateToString(true) ?? '')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/** Is an agent's input box on screen (not a splash or a picker)? */
export function composerVisible(screen: string): boolean {
  const tail = screen.split('\n').slice(-12).join('\n')
  // an empty prompt line, or the composer's footer hints (a picker's "> 1. Yes" / "> √ Dark mode" is neither)
  return /^\s*[>❯›]\s*$/m.test(tail) || /\? for shortcuts|context left|bypass permissions|accept edits|auto mode on/i.test(tail)
}

function programTitle(argv: string[]): string {
  const base = (argv[0]?.split(/[\\/]/).pop() ?? 'pane').replace(/\.(exe|cmd|bat)$/i, '')
  return base || 'pane'
}

/** `wt.exe` in the person's session, or null when Windows Terminal is not installed. */
export function windowsTerminalPath(env: Record<string, string | undefined> = process.env): string | null {
  const p = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe') : null
  return p && existsSync(p) ? p : null
}

/** Open a window on this PC's screen that shows a pane (`termbus host attach`). */
export function openViewer(cli: string, paneId: string, title: string): void {
  const node = process.execPath
  const wt = windowsTerminalPath()
  const child = wt
    ? spawn(wt, ['-w', 'new', 'new-tab', '--title', title, node, cli, 'host', 'attach', paneId], { detached: true, stdio: 'ignore' })
    : spawn('cmd.exe', ['/c', 'start', '""', node, cli, 'host', 'attach', paneId], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => {})
  child.unref()
}
