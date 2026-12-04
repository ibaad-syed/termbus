import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeArgv64, encodeArgv64 } from '../src/core/argv64.js'
import { loadRegistry } from '../src/core/machines.js'
import { classifyPs } from '../src/core/occupant.js'
import { looksLikeWindowsShell, parseFacts, remoteTermbusCommand, sshOptions, windowsTermbusCommand } from '../src/core/remote.js'
import { extractShellOutput, wrapPowerShellCommand, wrapShellCommand } from '../src/core/sentinel.js'
import { insideRoots, windowsAgentLine } from '../src/core/spawn-task.js'
import { claudeProjectKey } from '../src/core/trust.js'
import { launcherScript, plainPowerShellErrors } from '../src/commands/host.js'
import type { HeadlessTerminal, HostDeps, IPty } from '../src/host/deps.js'
import { composerVisible, PtyHost, screenText, shellArgvFor } from '../src/host/pty-host.js'
import { psCommand, psRowsForPane, splitCommandLine, type WinProcess } from '../src/host/winprocs.js'
import { hostPipePath, serviceSocketPath } from '../src/service/protocol.js'
import { handleRequest, type ServerDeps } from '../src/service/server.js'

describe('Windows process tree → ps rows', () => {
  // a Claude pane as seen live: PowerShell → cmd (the .cmd wrapper) → claude.exe, which runs
  // Git Bash for a tool call; ConPTY's console host hangs off the shell too
  const table: WinProcess[] = [
    { pid: 900, ppid: 4, name: 'node.exe', commandLine: '"D:\\Program Files\\nodejs\\node.exe" cli.js host run' },
    { pid: 5000, ppid: 900, name: 'powershell.exe', commandLine: 'powershell.exe -NoLogo -NoExit -EncodedCommand AAAA' },
    { pid: 5010, ppid: 5000, name: 'conhost.exe', commandLine: '\\??\\C:\\Windows\\system32\\conhost.exe 0x4' },
    { pid: 7000, ppid: 5000, name: 'cmd.exe', commandLine: 'C:\\Windows\\system32\\cmd.exe /c ""D:\\aaron\\bin\\aaron-claude.cmd" --session-id X"' },
    { pid: 300, ppid: 7000, name: 'claude.exe', commandLine: '"C:\\Users\\me\\.local\\bin\\claude.exe" --session-id X' },
    { pid: 100, ppid: 300, name: 'bash.exe', commandLine: '"C:\\Program Files\\Git\\bin\\bash.exe" -c "git status"' },
    { pid: 50, ppid: 100, name: 'git.exe', commandLine: 'git status' },
  ]

  it('names processes like ps does (base name, no .exe, lower case)', () => {
    expect(psCommand(table[4])).toBe('claude --session-id X')
    expect(psCommand({ pid: 1, ppid: 0, name: 'Codex.EXE', commandLine: null })).toBe('codex')
    expect(splitCommandLine('"C:\\a b\\x.exe" -y')).toEqual({ program: 'C:\\a b\\x.exe', rest: '-y' })
  })

  it("finds Claude in front, not the git its tool call runs (lower pid), and skips console hosts", () => {
    const rows = psRowsForPane(table, 5000)!
    expect(rows).not.toContain('conhost')
    expect(rows).toContain('50 100 S git status')
    expect(classifyPs(rows)).toEqual({ kind: 'claude', command: 'claude --session-id X' })
  })

  it('an idle PowerShell is a shell; a program it runs is a command; a gone pane is null', () => {
    expect(classifyPs(psRowsForPane(table.slice(0, 2), 5000)!)).toEqual({ kind: 'shell', command: null })
    const ping: WinProcess = { pid: 8000, ppid: 5000, name: 'PING.EXE', commandLine: 'ping -t localhost' }
    expect(classifyPs(psRowsForPane([...table.slice(0, 2), ping], 5000)!)).toEqual({ kind: 'command', command: 'ping -t localhost' })
    expect(psRowsForPane(table, 4242)).toBeNull()
  })
})

describe('calling a Windows seat from a Mac', () => {
  it('passes any text through cmd.exe as one base64url word', () => {
    const argv = ['send', 'w1.t1.p1', 'a & b | c %PATH% "q" ^ < > \'s\' ✓']
    const line = windowsTermbusCommand({ bin: ['D:\\Program Files\\nodejs\\node.exe', 'C:\\npm\\termbus\\dist\\cli.js'] }, argv, { TERMBUS_OSA_TIMEOUT_MS: '11000' })
    expect(line).toMatch(/^"D:\\Program Files\\nodejs\\node\.exe" "C:\\npm\\termbus\\dist\\cli\.js" --argv64 [A-Za-z0-9_-]+$/)
    const env: Record<string, string | undefined> = {}
    expect(decodeArgv64(line.split(' ').slice(-2), env)).toEqual(argv)
    expect(env.TERMBUS_OSA_TIMEOUT_MS).toBe('11000')
  })

  it('sets only TERMBUS_* variables from the payload; plain argv is untouched', () => {
    const env: Record<string, string | undefined> = {}
    decodeArgv64(encodeArgv64(['list'], { PATH: 'x', TERMBUS_X: 'y' }), env)
    expect(env).toEqual({ TERMBUS_X: 'y' })
    expect(decodeArgv64(['list', '--json'])).toEqual(['list', '--json'])
  })

  it('a Mac entry keeps its zsh command line; a Windows entry gets the cmd.exe one', () => {
    expect(remoteTermbusCommand({ bin: ['/n', '/c.js'] }, ['list'])).toBe('/n /c.js list')
    expect(remoteTermbusCommand({ bin: ['C:\\n.exe', 'C:\\c.js'], os: 'windows' }, ['list'])).toMatch(/^"C:\\n\.exe" "C:\\c\.js" --argv64 /)
  })

  it('tells a Windows PC by its answer to `true`, and reads facts with CRLF', () => {
    expect(looksLikeWindowsShell("'true' is not recognized as an internal or external command,\r\noperable program or batch file.")).toBe(true)
    expect(looksLikeWindowsShell('zsh: command not found: true')).toBe(false)
    const f = parseFacts('__TB__user=syedi\r\n__TB__home=C:\\Users\\syedi\r\n__TB__os=windows\r\n')
    expect(f).toMatchObject({ user: 'syedi', home: 'C:\\Users\\syedi', os: 'windows' })
  })

  it('keeps os: windows in the registry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-win-'))
    const file = join(dir, 'machines.json')
    writeFileSync(file, JSON.stringify({ v: 1, self: { name: 'mini', seat: 'a@mini' }, machines: { pc: { ssh: 'me@pc', home: 'C:\\Users\\me', os: 'windows' }, mac: { ssh: 'me@mac', home: '/Users/me' } } }))
    const reg = loadRegistry(file)!
    expect(reg.machines.pc.os).toBe('windows')
    expect(reg.machines.mac.os).toBeUndefined()
  })

  it('Windows ssh has no connection sharing', () => {
    expect(sshOptions('/d', { platform: 'win32' }).join(' ')).not.toMatch(/Control/)
    expect(sshOptions('/d', { platform: 'darwin' }).join(' ')).toMatch(/ControlMaster=auto/)
  })

  it('the host listens on a per-user named pipe', () => {
    expect(serviceSocketPath({ USERNAME: 'Syedi' }, 'C:\\Users\\syedi', 'win32')).toBe('\\\\.\\pipe\\termbus-syedi')
    expect(hostPipePath({ USERNAME: 'a b' })).toBe('\\\\.\\pipe\\termbus-a-b')
    expect(serviceSocketPath({}, '/Users/me', 'darwin')).toBe('/Users/me/.termbus/run/agent.sock')
  })
})

describe('PowerShell panes', () => {
  it('wraps an ask in PowerShell on Windows and reads its exit code back', () => {
    expect(wrapShellCommand('ls', 'n1', 'darwin')).toContain('printf')
    expect(wrapShellCommand('ls', 'n1', 'win32')).toBe(wrapPowerShellCommand('ls', 'n1'))
    const wrapped = wrapPowerShellCommand('cmd /c exit 7', 'n1')
    // the echoed command line must not read as a marker line
    const screen = `PS D:\\> ${wrapped}\n\n__termbus_n1_begin__\nout line\n\n__termbus_n1_7__\nPS D:\\>`
    expect(extractShellOutput(screen, 'n1')).toEqual({ output: 'out line', exitCode: 7 })
  })

  it('starts agents as a PowerShell line with quoted words, never the task', () => {
    expect(windowsAgentLine("D:\\it's\\claude.cmd", ['--model', 'opus'], 'ID')).toBe("& 'D:\\it''s\\claude.cmd' '--model' 'opus' '--session-id' 'ID'")
    expect(() => windowsAgentLine('claude', ['--add-dir', 'a&b'], null)).toThrow(/characters/)
    expect(shellArgvFor(['powershell.exe', '-NoLogo'], undefined)).toEqual(['powershell.exe', '-NoLogo'])
    const argv = shellArgvFor(['powershell.exe'], 'Get-Date')
    expect(Buffer.from(argv[3], 'base64').toString('utf16le')).toBe('Get-Date')
  })

  it('keys Claude trust with forward slashes on Windows; spawn roots compare without case there', () => {
    expect(claudeProjectKey('D:\\aaron\\repo', 'win32')).toBe('D:/aaron/repo')
    expect(claudeProjectKey('/Users/me/repo', 'darwin')).toBe('/Users/me/repo')
    expect(insideRoots('D:\\Aaron\\x', ['C:\\Users\\me', 'd:\\aaron'], 'win32')).toBe(true)
    expect(insideRoots('/Users/Me/x', ['/Users/me'], 'darwin')).toBe(false)
  })

  it('host tooling: launcher restarts unless another host runs; PowerShell errors read plainly', () => {
    const l = launcherScript('C:\\node.exe', 'C:\\cli.js', 'C:\\h')
    expect(l).toContain('"C:\\node.exe" "C:\\cli.js" host run >> "C:\\h\\host.log" 2>&1')
    expect(l).toContain('if %errorlevel%==3 exit /b 0')
    expect(plainPowerShellErrors('#< CLIXML\r\n<Objs><S S="Error">Boom &amp; more_x000D__x000A_</S></Objs>')).toBe('Boom & more')
  })
})

// ---- the host itself, with a fake ConPTY and screen

class FakePty implements IPty {
  static last: FakePty
  written: string[] = []
  size = { cols: 0, rows: 0 }
  private dataCb: (d: string) => void = () => {}
  private exitCb: (e: { exitCode: number }) => void = () => {}
  constructor(
    public pid: number,
    public argv: string[],
  ) {
    FakePty.last = this
  }
  onData(cb: (d: string) => void) {
    this.dataCb = cb
    return { dispose() {} }
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCb = cb
    return { dispose() {} }
  }
  write(d: string) {
    this.written.push(d)
  }
  resize(cols: number, rows: number) {
    this.size = { cols, rows }
  }
  kill() {
    this.exitCb({ exitCode: 0 })
  }
  emit(d: string) {
    this.dataCb(d)
  }
}

class FakeTerm implements HeadlessTerminal {
  lines: string[] = []
  constructor(public o: { cols: number; rows: number }) {}
  get cols() {
    return this.o.cols
  }
  get rows() {
    return this.o.rows
  }
  get buffer() {
    const lines = this.lines
    return { active: { baseY: 0, length: lines.length, getLine: (y: number) => (y < lines.length ? { translateToString: () => lines[y].trimEnd() } : undefined) } }
  }
  write(d: string, cb?: () => void) {
    if (d) this.lines.push(...d.split('\n'))
    cb?.()
  }
  resize(cols: number, rows: number) {
    this.o = { cols, rows }
  }
  onTitleChange() {
    return { dispose() {} }
  }
  loadAddon() {}
  dispose() {}
}

function fakeDeps(): HostDeps {
  let pid = 1000
  return {
    pty: { spawn: (file, args) => new FakePty(++pid, [file, ...args]) },
    Terminal: FakeTerm as unknown as HostDeps['Terminal'],
    SerializeAddon: class {
      serialize() {
        return 'SCREEN'
      }
    },
  }
}

describe('PtyHost', () => {
  afterEach(() => vi.useRealTimers())

  it('lays panes out as windows, tabs and splits, labelled by position', async () => {
    const host = new PtyHost(fakeDeps(), { cwd: tmpdir(), env: {} })
    const a = await host.createWindow()
    const b = await host.createTab(a)
    const c = await host.splitPane(b)
    await host.createWindow()
    expect((await host.listPanes()).map((p) => p.label)).toEqual(['w1.t1.p1', 'w1.t2.p1', 'w1.t2.p2', 'w2.t1.p1'])
    await host.closePane(a) // its tab and window go; the rest move up, as in iTerm2
    const panes = await host.listPanes()
    expect(panes.map((p) => [p.id, p.label])).toEqual([[b, 'w1.t1.p1'], [c, 'w1.t1.p2'], [panes[2].id, 'w2.t1.p1']])
    expect(panes[0].tty).toBe('conpty2')
  })

  it('types text, then Enter on its own; reads the screen', async () => {
    const host = new PtyHost(fakeDeps(), { cwd: tmpdir(), env: {} })
    const id = await host.createWindow()
    const pty = FakePty.last
    pty.emit('PS D:\\> \n')
    await host.sendText(id, 'Get-Date', true)
    expect(pty.written).toEqual(['Get-Date', '\r'])
    expect(await host.readScreen(id)).toBe('PS D:\\>')
    await expect(host.readScreen('nope')).rejects.toThrow(/pane disappeared/)
  })

  it('runs a pane in its folder with TERMBUS_PANE_ID set, and refuses a missing folder', async () => {
    let seen: { cwd?: string; env?: Record<string, string> } = {}
    const deps = fakeDeps()
    const spawn = deps.pty.spawn
    deps.pty.spawn = (f, a, o) => ((seen = o), spawn(f, a, o))
    const host = new PtyHost(deps, { cwd: tmpdir(), env: { A: '1' } })
    const id = await host.createWindow({ cwd: tmpdir(), env: { B: '2' } })
    expect(seen.cwd).toBe(tmpdir())
    expect(seen.env).toMatchObject({ A: '1', B: '2', TERMBUS_PANE_ID: id })
    await expect(host.createWindow({ cwd: join(tmpdir(), 'no-such-folder-xyz') })).rejects.toThrow(/no such folder/)
  })

  it("types the spawn task into the agent once its composer is up, wrapped as one paste", async () => {
    vi.useFakeTimers()
    const host = new PtyHost(fakeDeps(), { cwd: tmpdir(), env: {} })
    await host.createWindow({ command: "& 'claude'", firstMessage: { kind: 'claude', text: '[termbus-msg v=1] do it' } })
    const pty = FakePty.last
    pty.emit('Welcome to Claude Code')
    await vi.advanceTimersByTimeAsync(5000)
    expect(pty.written).toEqual([]) // no composer yet
    pty.emit('─────\n> \n─────\n  ? for shortcuts')
    await vi.advanceTimersByTimeAsync(3000)
    expect(pty.written).toEqual(['\u001b[200~[termbus-msg v=1] do it\u001b[201~', '\r'])
  })

  it("reads a pane's processes from the table, by its tty", async () => {
    const host = new PtyHost(fakeDeps(), {
      cwd: tmpdir(),
      env: {},
      processTable: async () => [
        { pid: 1001, ppid: 1, name: 'powershell.exe', commandLine: 'powershell.exe' },
        { pid: 1002, ppid: 1001, name: 'claude.exe', commandLine: 'claude.exe' },
      ],
    })
    await host.createWindow()
    expect(await host.paneProcesses('conpty1')).toBe('1001 1 S+ powershell\n1002 1001 S+ claude')
    expect(await host.paneProcesses('conpty9')).toBeNull()
  })

  it('a viewer gets the screen, then live output; it resizes the pane and gives the size back when it leaves', async () => {
    const host = new PtyHost(fakeDeps(), { cwd: tmpdir(), env: {} })
    const id = await host.createWindow()
    const pty = FakePty.last
    const got: string[] = []
    const v = host.attach(id, (d) => got.push(d), { cols: 90, rows: 30 })
    pty.emit('hello')
    v.write('x')
    expect(got).toEqual(['\u001b[2J\u001b[HSCREEN', 'hello'])
    expect(pty.written).toEqual(['x'])
    expect(pty.size).toEqual({ cols: 90, rows: 30 })
    v.detach()
    expect(pty.size).toEqual({ cols: 120, rows: 40 })
  })

  it('serves the host requests through the service handler', async () => {
    const host = new PtyHost(fakeDeps(), { cwd: tmpdir(), env: {}, processTable: async () => [] })
    const ran: string[][] = []
    const deps: ServerDeps = {
      backend: () => host,
      automation: async () => ({ status: 'ok' }),
      version: 'x',
      restart: () => {},
      runDetached: async (argv) => (ran.push(argv), 7),
    }
    const made = await handleRequest(deps, { v: 1, op: 'createWindow', args: { opts: {} } })
    expect(made.ok).toBe(true)
    expect(await handleRequest(deps, { v: 1, op: 'paneProcesses', args: { tty: 'conpty1' } })).toMatchObject({ ok: true, result: null })
    expect(await handleRequest(deps, { v: 1, op: 'runDetached', args: { argv: ['spawn-watch', '--pane', 'P'] } })).toMatchObject({ ok: true, result: { pid: 7 } })
    expect(await handleRequest(deps, { v: 1, op: 'showPane', args: { paneId: 'P' } })).toMatchObject({ ok: false })
    const id = (made as { result: string }).result
    expect(await handleRequest(deps, { v: 1, op: 'closePane', args: { paneId: id } })).toMatchObject({ ok: true })
    expect(await host.listPanes()).toEqual([])
  })
})

describe('screen helpers', () => {
  it('drops trailing blank rows; knows a composer from a splash', () => {
    const t = new FakeTerm({ cols: 10, rows: 5 })
    t.lines = ['a', '', 'b', '', '']
    expect(screenText(t)).toBe('a\n\nb')
    expect(composerVisible('Welcome\n> \n')).toBe(true)
    expect(composerVisible(' > √   Dark mode\n   Light mode')).toBe(false)
  })
})
