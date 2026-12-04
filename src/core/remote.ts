import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { shellQuote } from '../restore/resume-command.js'
import { encodeArgv64 } from './argv64.js'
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
  viaWindowsHost(file, opts) ? hostRunner(file, args, opts) : spawnRunner(file, args, opts)

/**
 * Windows: ssh.exe started inside an sshd session hangs after the remote
 * command ends (it works from the person's own session). A command that came
 * in over SSH therefore runs its ssh/scp through the termbus host.
 */
function viaWindowsHost(file: string, opts: RunOptions, env: Record<string, string | undefined> = process.env): boolean {
  return process.platform === 'win32' && !!env.SSH_CONNECTION && (file === 'ssh' || file === 'scp') && !opts.inherit && !opts.cwd && !opts.env
}

async function hostRunner(file: string, args: string[], opts: RunOptions): Promise<RunResult> {
  const { callService, serviceSocketPath } = await import('../service/protocol.js')
  const timeoutMs = opts.timeoutMs ?? 60_000
  try {
    return (await callService(serviceSocketPath(), 'sshExec', { file, args, input: opts.input, timeoutMs }, { timeoutMs, replyMs: timeoutMs + 10_000 })) as RunResult
  } catch (e) {
    return { code: 255, stdout: '', stderr: `termbus host could not run ${file}: ${e instanceof Error ? e.message : String(e)}` }
  }
}

const spawnRunner: Runner = (file, args, opts = {}) =>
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
export function sshOptions(dir = controlDir(), o: { acceptNew?: boolean; platform?: string } = {}): string[] {
  // Windows' OpenSSH client has no connection sharing (ControlMaster): one handshake per call there
  if ((o.platform ?? process.platform) === 'win32') {
    return ['-o', 'BatchMode=yes', ...(o.acceptNew ? ['-o', 'StrictHostKeyChecking=accept-new'] : []), '-o', 'ConnectTimeout=3', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2']
  }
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
export function remoteTermbusCommand(entry: Pick<MachineEntry, 'bin' | 'os'>, argv: string[], env: Record<string, string> = {}): string {
  if (entry.os === 'windows') return windowsTermbusCommand(entry, argv, env)
  if (entry.bin) return [...entry.bin, ...argv].map(shellQuote).join(' ')
  // no known binary: a login shell finds Homebrew's or npm's termbus
  return `/bin/zsh -lc ${shellQuote(['termbus', ...argv].map(shellQuote).join(' '))}`
}

/**
 * On a Windows seat sshd runs the command through cmd.exe: the two paths
 * quoted, and everything else as one base64url word (`--argv64`, decoded by
 * the CLI), which cmd.exe passes through as it is — no `&`, `|`, `%` or quote
 * in a message can reach it. Without a recorded binary, `termbus` on PATH.
 */
export function windowsTermbusCommand(entry: Pick<MachineEntry, 'bin'>, argv: string[], env: Record<string, string> = {}): string {
  const head = entry.bin ? entry.bin.map((p) => `"${p}"`).join(' ') : 'termbus'
  return `${head} ${encodeArgv64(argv, env).join(' ')}`
}

/** What a remote login shell knows: user, home, host, node, termbus. */
export interface RemoteFacts {
  user: string
  home: string
  host: string
  node: string
  termbus: string
  cli: string
  version: string
  /** 'windows' for a Windows PC; '' for a Mac */
  os: string
}

/** One SSH call: an interactive login zsh so nvm/Homebrew paths are there; markers survive rc-file chatter. */
export function factsScript(): string {
  const inner = [
    'echo "__TB__user=$(whoami)"',
    'echo "__TB__home=$HOME"',
    'echo "__TB__host=$(hostname)"',
    'echo "__TB__node=$(command -v node)"',
    'echo "__TB__termbus=$(command -v termbus)"',
    `echo "__TB__cli=$(node -e 'try{console.log(require("fs").realpathSync(process.argv[1]))}catch{}' "$(command -v termbus)" 2>/dev/null)"`,
    'echo "__TB__version=$(termbus --version 2>/dev/null)"',
  ].join('; ')
  return `/bin/zsh -ilc ${shellQuote(inner)} </dev/null 2>/dev/null`
}

/**
 * The same facts from a Windows seat, in PowerShell (sshd's shell there is
 * cmd.exe; an encoded command passes through it untouched). `cli` is the
 * global npm install's dist/cli.js.
 */
export function windowsFactsScript(): string {
  const ps = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$node = (Get-Command node -ErrorAction SilentlyContinue).Source',
    '$tb = (Get-Command termbus -ErrorAction SilentlyContinue).Source',
    '$cli = $null',
    "if ($node) { $root = (& npm.cmd root -g 2>$null | Select-Object -First 1); if ($root) { $c = Join-Path $root 'termbus\\dist\\cli.js'; if (Test-Path $c) { $cli = $c } } }",
    '$ver = $null',
    'if ($cli) { $ver = (& $node $cli --version 2>$null | Select-Object -First 1) }',
    '"__TB__user=$env:USERNAME"',
    '"__TB__home=$env:USERPROFILE"',
    '"__TB__host=$env:COMPUTERNAME"',
    '"__TB__node=$node"',
    '"__TB__termbus=$tb"',
    '"__TB__cli=$cli"',
    '"__TB__version=$ver"',
    '"__TB__os=windows"',
  ].join('\n')
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`
}

/** cmd.exe's answer to a command it does not know (`true`): the seat is a Windows PC. */
export function looksLikeWindowsShell(stderr: string): boolean {
  return /is not recognized as an internal or external command/i.test(stderr)
}

export function parseFacts(stdout: string): RemoteFacts {
  const get = (k: string) => stdout.replace(/\r/g, '').match(new RegExp(`^__TB__${k}=(.*)$`, 'm'))?.[1]?.trim() ?? ''
  return { user: get('user'), home: get('home'), host: get('host'), node: get('node'), termbus: get('termbus'), cli: get('cli'), version: get('version'), os: get('os') }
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
  if (entry.os === 'windows') return runTermbusWindows(ctx, machine, entry, argv, opts)
  const env = `TERMBUS_OSA_TIMEOUT_MS=${remoteOsaBudgetMs(opts.timeoutMs ?? 15_000)} `
  // the binary recorded at `machine add`: a non-login SSH session has no nvm/Homebrew PATH
  let res = await sshRun(ctx, machine, env + remoteTermbusCommand(entry, argv), opts)
  if (entry.bin && (res.code === 126 || res.code === 127)) {
    res = await sshRun(ctx, machine, env + remoteTermbusCommand({}, argv), opts)
  }
  if (res.code === 126 || res.code === 127) {
    // none recorded, or it moved (node upgraded): find it the way a person's shell would, remember it, retry
    const bin = await relearnBin(ctx, machine)
    if (bin) {
      entry.bin = bin
      res = await sshRun(ctx, machine, env + remoteTermbusCommand(entry, argv), opts)
    } else {
      throw new TermbusError(`termbus is not installed on "${machine}" (not found even in an interactive shell there) — run \`termbus machine add ${machine} ${entry.ssh}\` again to install it`)
    }
  }
  return res
}

/** cmd.exe: a missing program is exit 9009 ("not recognized"), a missing path exit 1 with "cannot find the path". */
const windowsNotFound = (r: RunResult) => r.code === 9009 || (r.code === 1 && /cannot find the path specified|is not recognized as an internal/i.test(r.stderr) && !r.stdout)

async function runTermbusWindows(
  ctx: RemoteContext,
  machine: string,
  entry: MachineEntry,
  argv: string[],
  opts: { timeoutMs?: number; input?: string; acceptNew?: boolean },
): Promise<RunResult> {
  // the host's calls get the same per-call budget a Mac's osascript gets
  const env = { TERMBUS_OSA_TIMEOUT_MS: String(remoteOsaBudgetMs(opts.timeoutMs ?? 15_000)) }
  let res = await sshRun(ctx, machine, windowsTermbusCommand(entry, argv, env), opts)
  if (entry.bin && windowsNotFound(res)) res = await sshRun(ctx, machine, windowsTermbusCommand({}, argv, env), opts)
  if (windowsNotFound(res)) {
    const bin = await relearnBin(ctx, machine)
    if (!bin) throw new TermbusError(`termbus is not installed on "${machine}" — run \`termbus machine add ${machine} ${entry.ssh}\` again to install it`)
    entry.bin = bin
    res = await sshRun(ctx, machine, windowsTermbusCommand(entry, argv, env), opts)
  }
  return res
}

/** The [node, cli.js] an interactive login shell on that Mac finds, saved to machines.json. */
async function relearnBin(ctx: RemoteContext, machine: string): Promise<string[] | null> {
  const windows = ctx.reg.machines[machine]?.os === 'windows'
  const r = await sshRun(ctx, machine, windows ? windowsFactsScript() : factsScript(), { timeoutMs: 30_000 }).catch(() => null)
  if (!r) return null
  const f = parseFacts(r.stdout)
  if (!f.node || !f.cli) return null
  const bin = [f.node, f.cli]
  try {
    const { updateRegistry } = await import('./machines.js')
    updateRegistry((reg) => (reg.machines[machine] ? { ...reg, machines: { ...reg.machines, [machine]: { ...reg.machines[machine], bin, ...(f.version ? { version: f.version } : {}) } } } : reg))
  } catch {
    // a registry we cannot write (tests, read-only): the retry still uses it
  }
  return bin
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
