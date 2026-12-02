import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { shellQuote } from '../restore/resume-command.js'
import { TermbusError } from './errors.js'
import type { MachineEntry, Registry } from './machines.js'

/**
 * Everything termbus does on another seat goes through `ssh <target> <cmd>`:
 * no daemon, nothing listening. One injectable runner carries every external
 * process (ssh, rsync, git, …) so tests never touch the network.
 */

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

export interface RunOptions {
  timeoutMs?: number
  input?: string
  /** hand the terminal to the child (ssh-copy-id typing a password) */
  inherit?: boolean
  cwd?: string
  /** added to this process's environment */
  env?: Record<string, string>
}

export type Runner = (file: string, args: string[], opts?: RunOptions) => Promise<RunResult>

export const defaultRunner: Runner = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      stdio: opts.inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill('SIGTERM')
        }, opts.timeoutMs)
      : null
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: stderr + String(e.message), timedOut })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut })
    })
    if (!opts.inherit) {
      if (opts.input !== undefined) child.stdin?.end(opts.input)
      else child.stdin?.end()
    }
  })

export class MachineOfflineError extends TermbusError {
  constructor(public readonly machine: string, detail: string) {
    super(
      /Host key verification failed|IDENTIFICATION HAS CHANGED/.test(detail)
        ? `machine "${machine}" was not reached: its SSH host key is unknown here or has changed (${detail}) — ` +
            `\`termbus machine add\` accepts it on first contact; a CHANGED key means a reinstalled Mac or someone in between (see \`ssh-keygen -R <host>\`)`
        : `machine "${machine}" is offline or unreachable${detail ? ` (${detail})` : ''} — \`termbus machine list\` shows which are up`,
      6,
    )
  }
}

export class MachineTimeoutError extends TermbusError {
  constructor(machine: string, ms: number) {
    super(`no answer from machine "${machine}" within ${Math.round(ms / 1000)}s — do NOT re-send; check it with \`termbus check ${machine}:<label>\``, 3)
  }
}

/**
 * Where the shared SSH connections' sockets live. A Unix socket path must
 * stay under 104 bytes and ssh appends a 40-character hash, so a long home
 * falls back to a short private folder in /tmp.
 */
export function controlDir(home = homedir()): string {
  const dir = join(home, '.termbus', 'ssh')
  return dir.length + 41 < 100 ? dir : `/tmp/termbus-ssh-${process.getuid?.() ?? 'u'}`
}

/**
 * Fast and never hanging: 3 s to connect, keepalives to notice a Mac that
 * went to sleep mid-call, and one shared connection per seat for 60 s so a
 * `list` across seats costs one handshake.
 */
export function sshOptions(dir = controlDir(), o: { acceptNew?: boolean } = {}): string[] {
  return [
    '-o', 'BatchMode=yes',
    // only `machine add` takes a host key it has never seen (and never a changed one)
    ...(o.acceptNew ? ['-o', 'StrictHostKeyChecking=accept-new'] : []),
    '-o', 'ConnectTimeout=3',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${dir}/%C`,
    '-o', 'ControlPersist=60',
  ]
}

/** The remote command line for `termbus <argv>` on that seat. */
export function remoteTermbusCommand(entry: Pick<MachineEntry, 'bin'>, argv: string[]): string {
  if (entry.bin) return [...entry.bin, ...argv].map(shellQuote).join(' ')
  // no known binary: a login shell finds Homebrew's or npm's termbus
  return `/bin/zsh -lc ${shellQuote(['termbus', ...argv].map(shellQuote).join(' '))}`
}

export interface RemoteContext {
  reg: Registry
  run?: Runner
  /** where the SSH control sockets live (tests: a tmp dir) */
  controlDir?: string
}

function firstLine(s: string): string {
  const lines = s.trim().split('\n').filter((l) => !/^Warning: Permanently added/.test(l))
  // a changed host key prints a banner first; the verdict is the line that matters
  return lines.find((l) => /Host key verification failed/.test(l)) ?? lines.find((l) => !/^@+$/.test(l.trim())) ?? ''
}

/**
 * How long one osascript may take on the other Mac before it is killed there:
 * macOS can hold it for minutes behind the one-time "wants to control iTerm2"
 * prompt, and a killed SSH client would leave it hanging. Short calls get a
 * budget inside their own deadline; long ones (ask) 20 s per call.
 */
export function remoteOsaBudgetMs(timeoutMs: number): number {
  return timeoutMs <= 30_000 ? Math.max(2000, timeoutMs - 4000) : 20_000
}

/** Run a raw shell command line on a seat. Throws when the seat is offline. */
export async function sshRun(
  ctx: RemoteContext,
  machine: string,
  command: string,
  opts: { timeoutMs?: number; input?: string; acceptNew?: boolean } = {},
): Promise<RunResult> {
  const entry = ctx.reg.machines[machine]
  if (!entry) throw new TermbusError(`no machine "${machine}" — see \`termbus machine list\``)
  const dir = ctx.controlDir ?? controlDir()
  const run = ctx.run ?? defaultRunner
  // real ssh needs the folder; a stubbed runner (tests) never touches the disk
  if (run === defaultRunner) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const timeoutMs = opts.timeoutMs ?? 15_000
  const res = await run('ssh', [...sshOptions(dir, { acceptNew: opts.acceptNew }), entry.ssh, command], { timeoutMs, input: opts.input })
  if (res.timedOut) throw new MachineTimeoutError(machine, timeoutMs)
  if (res.code === 255) throw new MachineOfflineError(machine, firstLine(res.stderr))
  return res
}

/**
 * `termbus <argv>` on a seat. A stored binary that is gone (node upgraded,
 * termbus reinstalled) exits 126/127; then the login-shell form is tried once.
 */
export async function runTermbus(
  ctx: RemoteContext,
  machine: string,
  argv: string[],
  opts: { timeoutMs?: number; input?: string; acceptNew?: boolean } = {},
): Promise<RunResult> {
  const entry = ctx.reg.machines[machine]
  if (!entry) throw new TermbusError(`no machine "${machine}" — see \`termbus machine list\``)
  const env = `TERMBUS_OSA_TIMEOUT_MS=${remoteOsaBudgetMs(opts.timeoutMs ?? 15_000)} `
  let res = await sshRun(ctx, machine, env + remoteTermbusCommand(entry, argv), opts)
  if (entry.bin && (res.code === 126 || res.code === 127)) {
    res = await sshRun(ctx, machine, env + remoteTermbusCommand({}, argv), opts)
  }
  if (res.code === 127 && /termbus: (command )?not found|command not found: termbus/.test(res.stderr)) {
    throw new TermbusError(`termbus is not installed on "${machine}" — run \`termbus machine add ${machine} ${entry.ssh}\` again to install it`)
  }
  return res
}

/** Pass a remote command's output and exit code through as our own. */
export function relay(res: RunResult, out: { stdout: (s: string) => void; stderr: (s: string) => void } = defaultOut): void {
  if (res.stdout) out.stdout(res.stdout)
  if (res.stderr) out.stderr(res.stderr)
  if (res.code !== 0) process.exitCode = res.code
}

const defaultOut = {
  stdout: (s: string) => process.stdout.write(s),
  stderr: (s: string) => process.stderr.write(s),
}

/** Parse a remote `--json` reply, or explain what came back instead. */
export function parseRemoteJson<T>(machine: string, res: RunResult): T {
  try {
    return JSON.parse(res.stdout) as T
  } catch {
    const why = firstLine(res.stderr) || firstLine(res.stdout) || `exit ${res.code}`
    throw new TermbusError(`machine "${machine}" answered with something other than JSON: ${why}`, res.code || 1)
  }
}
