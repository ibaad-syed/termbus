import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { HOST_TASK, WindowsHostBackend } from '../backends/winhost.js'
import { TermbusError } from '../core/errors.js'
import { splitSeatTarget } from '../core/machines.js'
import { relay, runTermbus } from '../core/remote.js'
import { resolveTarget } from '../core/resolve.js'
import { remoteContext, seatRegistry } from '../core/seats.js'
import { hostDir, installHostDeps, loadHostDeps } from '../host/deps.js'
import { PtyHost } from '../host/pty-host.js'
import { hostServerDeps, startHostServer } from '../host/server.js'
import { PROTOCOL_VERSION, serviceSocketPath } from '../service/protocol.js'
import { packageRoot } from './install-skill.js'

const USAGE = `usage: termbus host <command>      (Windows: the termbus host owns this PC's panes)
  install            install its packages, start it at sign-in (Task Scheduler) and now
  uninstall          stop it and remove the scheduled task (its panes close)
  status [--json]    is it running, which version, how many panes
  restart            restart it (its panes close)
  show <target>      show a pane in a Windows Terminal window on this PC's screen (also mini→windows:w1.t1.p1)
  close <target>     close a pane (ends its program)
  run                run the host in this terminal (what the scheduled task runs)`

/** The launcher the scheduled task runs: restarts the host when it exits, unless another one is running (exit 3). */
export function launcherScript(node: string, cli: string, dir: string): string {
  const join = win32.join
  const log = join(dir, 'host.log')
  return [
    '@echo off',
    'rem termbus host launcher (written by `termbus host install`)',
    ':loop',
    `"${node}" "${cli}" host run >> "${log}" 2>&1`,
    'if %errorlevel%==3 exit /b 0',
    `if exist "${join(dir, 'stop')}" exit /b 0`,
    'ping -n 3 127.0.0.1 >nul',
    'goto loop',
    '',
  ].join('\r\n')
}

/** PowerShell that registers the task: at sign-in, in the person's own session (so started apps have a screen). */
export function registerTaskScript(launcher: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$a = New-ScheduledTaskAction -Execute "$env:WINDIR\\System32\\conhost.exe" -Argument ('--headless cmd.exe /c "' + ${q(launcher)} + '"')`,
    '$t = New-ScheduledTaskTrigger -AtLogOn -User $me',
    '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
    '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable',
    `Register-ScheduledTask -TaskName ${q(HOST_TASK)} -Description 'termbus host: the panes termbus reads and types into' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${q(HOST_TASK)}`,
  ].join('\n')
}

function powershell(script: string): { code: number; out: string } {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  })
  return { code: r.status ?? 1, out: plainPowerShellErrors(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim()) }
}

/** PowerShell writes errors as CLIXML when its stderr is a pipe: keep the words. */
export function plainPowerShellErrors(out: string): string {
  if (!out.includes('#< CLIXML')) return out
  const errors = [...out.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => m[1].replace(/_x000D__x000A_/g, '\n')).join('')
  return `${out.slice(0, out.indexOf('#< CLIXML')).trim()}\n${errors.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')}`.trim()
}

function version(): string {
  return (JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version
}

const cliPath = () => fileURLToPath(new URL('../cli.js', import.meta.url))

function requireWindows(what: string): void {
  if (process.platform !== 'win32') throw new TermbusError(`termbus host ${what} runs on Windows (on a Mac, iTerm2 holds the panes)`, 2)
}

async function ping(): Promise<{ version: string; pid: number; protocol: number } | null> {
  const b = new WindowsHostBackend(serviceSocketPath(), null, 5000, () => false)
  return b.ping().catch(() => null)
}

function taskState(): string | null {
  const r = spawnSync('schtasks.exe', ['/Query', '/TN', HOST_TASK, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) return null
  // "\termbus-host","N/A","Running"
  return r.stdout.trim().split('\n')[0]?.split('","').pop()?.replace(/"\s*$/, '') ?? null
}

async function waitForHost(ms: number): Promise<{ version: string; pid: number } | null> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const p = await ping()
    if (p) return p
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
}

async function install(): Promise<void> {
  requireWindows('install')
  const dir = hostDir()
  installHostDeps(dir, (l) => console.log(l))
  rmSync(join(dir, 'stop'), { force: true })
  const launcher = join(dir, 'run-host.cmd')
  writeFileSync(launcher, launcherScript(process.execPath, cliPath(), dir))
  const running = await ping()
  if (running && running.version !== version()) {
    // an older host keeps its panes until restarted: restart it so the new code runs
    await new WindowsHostBackend(serviceSocketPath(), null, 5000, () => false).restart().catch(() => null)
  }
  const r = powershell(registerTaskScript(launcher))
  if (r.code !== 0) throw new TermbusError(`could not register the scheduled task: ${r.out.split('\n').slice(-3).join(' ')}`)
  const up = await waitForHost(20_000)
  if (!up) {
    throw new TermbusError(
      `registered the "${HOST_TASK}" task, but the host did not answer — is someone signed in to Windows? (it runs in their session) See ${join(dir, 'host.log')}`,
    )
  }
  console.log(`termbus host ${up.version} running (pid ${up.pid}); it starts again at every sign-in (task "${HOST_TASK}")`)
}

async function uninstall(): Promise<void> {
  requireWindows('uninstall')
  const dir = hostDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'stop'), 'the launcher exits instead of restarting the host\n')
  const p = await ping()
  powershell(`Stop-ScheduledTask -TaskName '${HOST_TASK}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${HOST_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`)
  if (p) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true })
  console.log(`termbus host stopped and its task removed (packages stay in ${dir}; delete the folder to remove them)`)
}

async function status(json: boolean): Promise<void> {
  const p = process.platform === 'win32' ? await ping() : null
  const panes = p ? (await detectBackend().listPanes().catch(() => [])).length : 0
  const task = process.platform === 'win32' ? taskState() : null
  const out = { running: !!p, version: p?.version ?? null, pid: p?.pid ?? null, cli: version(), panes, task, pipe: serviceSocketPath() }
  if (json) {
    console.log(JSON.stringify(out))
    return
  }
  console.log(
    p
      ? `termbus host ${p.version} running (pid ${p.pid}), ${panes} pane${panes === 1 ? '' : 's'}; task "${HOST_TASK}": ${task ?? 'not registered'}`
      : `termbus host not running; task "${HOST_TASK}": ${task ?? 'not registered (run `termbus host install`)'}`,
  )
}

async function run(): Promise<void> {
  requireWindows('run')
  const dir = hostDir()
  const log = join(dir, 'host.log')
  try {
    if (statSync(log).size > 5 * 1024 * 1024) writeFileSync(log, '')
  } catch {
    // no log yet
  }
  const deps = loadHostDeps(dir)
  const host = new PtyHost(deps)
  const exit = (code: number) => {
    host.closeAll()
    setTimeout(() => process.exit(code), 300)
  }
  const pipe = serviceSocketPath()
  try {
    await startHostServer(pipe, host, hostServerDeps(host, version(), cliPath(), () => exit(0)))
  } catch (e) {
    console.error(`${new Date().toISOString()} termbus host: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(3)
  }
  console.log(`${new Date().toISOString()} termbus host ${version()} listening on ${pipe} (pid ${process.pid})`)
  process.on('SIGINT', () => exit(0))
  process.on('SIGTERM', () => exit(0))
}

/** The viewer inside a Windows Terminal window: the pane's screen, live; keys go to the pane. */
async function attach(paneId: string): Promise<void> {
  requireWindows('attach')
  const sock = connect(serviceSocketPath())
  await new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve())
    sock.once('error', reject)
  })
  const size = () => ({ cols: process.stdout.columns || 120, rows: process.stdout.rows || 40 })
  sock.write(`${JSON.stringify({ v: PROTOCOL_VERSION, op: 'attach', args: { paneId, ...size() } })}\n`)
  let head = ''
  let started = false
  sock.on('data', (d) => {
    if (started) {
      process.stdout.write(d)
      return
    }
    head += d.toString('utf8')
    const nl = head.indexOf('\n')
    if (nl < 0) return
    const reply = JSON.parse(head.slice(0, nl)) as { ok: boolean; error?: { message: string } }
    if (!reply.ok) {
      console.error(`termbus: ${reply.error?.message ?? 'attach refused'}`)
      process.exit(1)
    }
    started = true
    process.stdout.write(head.slice(nl + 1))
  })
  sock.on('close', () => process.exit(0))
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.on('data', (d) => sock.write(`${JSON.stringify({ i: d.toString('utf8') })}\n`))
  process.stdout.on('resize', () => sock.write(`${JSON.stringify(size())}\n`))
}

async function paneCommand(what: 'show' | 'close', target: string | undefined): Promise<void> {
  if (!target) throw new TermbusError(`usage: termbus host ${what} <target>`, 2)
  const reg = seatRegistry()
  const seat = splitSeatTarget(reg, target)
  if (reg && seat.machine) {
    relay(await runTermbus(remoteContext(reg), seat.machine, ['host', what, seat.target]))
    return
  }
  requireWindows(what)
  const backend = detectBackend() as WindowsHostBackend
  const pane = resolveTarget(await backend.listPanes(), seat.target)
  if (what === 'show') {
    await backend.showPane(pane.id)
    console.log(`showing ${pane.label} in a window on this PC's screen (closing the window leaves the pane running)`)
  } else {
    if (pane.isSelf) throw new TermbusError('refusing to close the pane this command runs in', 2)
    await backend.closePane(pane.id)
    console.log(`closed ${pane.label}`)
  }
}

export async function cmdHost(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  })
  const [sub, a] = positionals
  if (!sub || values.help) {
    console.log(USAGE)
    return
  }
  switch (sub) {
    case 'install':
      return install()
    case 'uninstall':
      return uninstall()
    case 'status':
      return status(!!values.json)
    case 'restart': {
      requireWindows('restart')
      await new WindowsHostBackend(serviceSocketPath(), null, 5000).restart()
      await new Promise((r) => setTimeout(r, 3000))
      const up = await waitForHost(15_000)
      console.log(up ? `termbus host ${up.version} running again (pid ${up.pid})` : 'the host did not come back — `termbus host status`')
      return
    }
    case 'run':
      return run()
    case 'attach':
      if (!a) throw new TermbusError('usage: termbus host attach <pane id>', 2)
      return attach(a)
    case 'show':
    case 'close':
      return paneCommand(sub, a)
    default:
      throw new TermbusError(`unknown host command "${sub}"\n${USAGE}`, 2)
  }
}
