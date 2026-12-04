import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TermbusError } from '../core/errors.js'
import {
  assertSeatName,
  defaultSelfName,
  deriveSeatId,
  emptyRegistry,
  loadRegistry,
  normalizeHost,
  updateRegistry,
  type MachineEntry,
  type Registry,
} from '../core/machines.js'
import { controlDir, runTermbus, sshOptions, type RunResult, type Runner } from '../core/remote.js'
import { shellQuote } from '../restore/resume-command.js'
import { describeServiceInstallUpdate, RESTART_SERVICES_BY_SIGNAL, serviceInstallUpdateScript } from '../core/launchd.js'
import { ALLOW_HOWTO, describeAutomation, type AutomationResult } from './automation.js'
import { ALLOW_SERVICE_HOWTO } from '../service/server.js'

/** How long `machine add` waits for a person to click Allow on macOS's Automation prompt. */
export const AUTOMATION_WAIT_S = 90
/** A first look: an allowed service answers at once; only a waiting one needs the person. */
export const QUICK_CHECK_S = 5

/** Is the termbus service up on `name` (it may be restarting after an install)? Polls ~20 s. */
async function waitForService(deps: SetupDeps, ctx: { reg: Registry; run: Runner; controlDir: string }, name: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const r = await runTermbus(ctx, name, ['machine', 'service', '--json'], { timeoutMs: 15_000 }).catch(() => null)
    try {
      if (r && (JSON.parse(r.stdout) as { running?: boolean }).running) return true
    } catch {
      // older termbus there: no service to ask
      return false
    }
    await (deps.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms))))(2000)
  }
  return false
}

function parseAutomation(r: RunResult): AutomationResult {
  try {
    return JSON.parse(r.stdout) as AutomationResult
  } catch {
    return { status: 'error', detail: r.stderr.trim().split('\n')[0] || `exit ${r.code}` }
  }
}

/**
 * `termbus machine add`: everything needed so two seats can reach each
 * other, checked in order and explained in plain words when the person must
 * act. All external effects go through `deps`, so the steps are testable
 * without a network. Passwords are never handled here: when a key must be
 * installed, the human types the password into ssh-copy-id in their own
 * terminal; an agent running this is told to hand that step to the human.
 */

export interface SetupDeps {
  run: Runner
  /** yes/no question; false when nobody can answer (agent, no TTY) unless --yes */
  confirm: (question: string) => Promise<boolean>
  /** free-text question with a default */
  prompt: (question: string, fallback: string) => Promise<string>
  out: (line: string) => void
  /** a person at a terminal (not an agent, stdin is a TTY) */
  interactive: boolean
  home: string
  user: string
  host: string
  registryFile: string
  /** this install's version and [node, cli.js] */
  version: string
  bin: [string, string]
  packageRoot: string
  /** is something listening on 127.0.0.1:22 (Remote Login on this Mac) */
  probeSsh: () => Promise<boolean>
  /** waits between polls (tests: none) */
  sleep?: (ms: number) => Promise<void>
}

export interface AddOptions {
  selfName?: string
  back?: string
  fromLocal?: boolean
  noTailscale?: boolean
}

/** `0.10.0` > `0.9.3`; non-numeric parts compare as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0)
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return Math.sign(d)
  }
  return 0
}

const TAILSCALE_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/** Tailscale status: installed? signed in? this Mac's tailnet name. */
export async function tailscaleStatus(run: Runner): Promise<{ installed: boolean; running: boolean; dnsName: string | null }> {
  for (const bin of ['tailscale', TAILSCALE_APP]) {
    const r = await run(bin, ['status', '--json'], { timeoutMs: 5000 })
    if (r.code === 127 || /ENOENT/.test(r.stderr)) continue
    try {
      const j = JSON.parse(r.stdout) as { BackendState?: string; Self?: { DNSName?: string } }
      const dns = j.Self?.DNSName?.replace(/\.$/, '') || null
      return { installed: true, running: j.BackendState === 'Running', dnsName: dns }
    } catch {
      return { installed: true, running: false, dnsName: null }
    }
  }
  return { installed: false, running: false, dnsName: null }
}

export { factsScript, parseFacts, type RemoteFacts } from '../core/remote.js'
import { factsScript, looksLikeWindowsShell, parseFacts, windowsFactsScript } from '../core/remote.js'

function sshArgs(deps: SetupDeps, target: string, command: string): string[] {
  // setup is the one place a never-seen host key is accepted (a changed one never is)
  return [...sshOptions(controlDir(deps.home), { acceptNew: true }), target, command]
}

/**
 * When ssh just saved a host key ("Permanently added 'host' (ED25519) to the
 * list of known hosts"), its fingerprint, to show the person: `host ED25519 SHA256:…`.
 */
export async function hostKeyFingerprint(run: Runner, stderr: string): Promise<string | null> {
  const m = stderr.match(/Permanently added '([^']+)' \(([^)]+)\)/)
  if (!m) return null
  const host = m[1].split(',')[0]
  const r = await run('ssh-keygen', ['-l', '-F', host], { timeoutMs: 5000 })
  const fp = r.stdout.match(/SHA256:\S+/)?.[0]
  return `${host} ${m[2]}${fp ? ` ${fp}` : ''}`
}

/** `user@host` / `host` / `[host]:port` → what `ssh-keygen -R` takes. */
export function knownHostsName(target: string): string {
  return target.replace(/^[^@]*@/, '')
}

async function ssh(deps: SetupDeps, target: string, command: string, timeoutMs = 30_000): Promise<RunResult> {
  mkdirSync(controlDir(deps.home), { recursive: true, mode: 0o700 })
  return deps.run('ssh', sshArgs(deps, target, command), { timeoutMs })
}

/** Why a key login failed, in words a person can act on. */
export function explainSshFailure(
  target: string,
  stderr: string,
): { kind: 'hostkey' | 'auth' | 'refused' | 'unreachable' | 'other'; message: string } {
  if (/IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(stderr)) {
    return {
      kind: 'hostkey',
      message:
        `${target}'s SSH host key is NOT the one this Mac saved before. Either that Mac was reinstalled (or its SSH keys reset), ` +
        `or someone is intercepting the connection. termbus will not accept a changed key. If you are sure it is the same Mac, ` +
        `remove the old key with \`ssh-keygen -R ${knownHostsName(target)}\` and run this again`,
    }
  }
  if (/Permission denied|publickey|Too many authentication failures/i.test(stderr)) {
    return { kind: 'auth', message: `this Mac's key is not yet authorized on ${target}` }
  }
  if (/Connection refused/i.test(stderr)) {
    return {
      kind: 'refused',
      message: `${target} refuses SSH — on that Mac, turn on System Settings → General → Sharing → Remote Login (an admin password is needed there), then run this again`,
    }
  }
  if (/Could not resolve|timed out|No route|Network is unreachable|Host is down/i.test(stderr)) {
    return {
      kind: 'unreachable',
      message: `cannot reach ${target} — is that Mac awake, and on the same network or tailnet? (check the address with \`ssh ${target}\`)`,
    }
  }
  return { kind: 'other', message: `ssh to ${target} failed: ${stderr.trim().split('\n').slice(-1)[0] ?? ''}` }
}

const pubKeyPath = (home: string) => join(home, '.ssh', 'id_ed25519.pub')

export async function addMachine(deps: SetupDeps, name: string, target: string, opts: AddOptions = {}): Promise<Registry> {
  name = name.toLowerCase()
  assertSeatName(name)
  const existing = loadRegistry(deps.registryFile)
  const selfSeat = existing?.self.seat ?? deriveSeatId(deps.user, deps.host)
  let selfName = opts.selfName ?? existing?.self.name
  if (!selfName) {
    selfName = deps.interactive ? (await deps.prompt('A short name for THIS Mac', defaultSelfName(deps.host))).trim().toLowerCase() : defaultSelfName(deps.host)
  }
  assertSeatName(selfName)
  if (selfName === name) throw new TermbusError(`"${name}" is this Mac's own name — pick another for ${target}`)
  deps.out(`this Mac: ${selfName} (${selfSeat})`)

  // 1. Tailscale: optional, but the easy way to reach a Mac anywhere
  let tailnetName: string | null = null
  if (!opts.noTailscale) {
    const ts = await tailscaleStatus(deps.run)
    if (!ts.installed) {
      deps.out('Tailscale is not installed. It is the easy way for your Macs to reach each other from anywhere (any SSH address works too).')
      if (await deps.confirm('Install it now with `brew install --cask tailscale`?')) {
        const r = await deps.run('brew', ['install', '--cask', 'tailscale'], { inherit: true, timeoutMs: 15 * 60_000 })
        if (r.code !== 0) deps.out('  brew install failed — install Tailscale from https://tailscale.com/download/mac')
        else {
          await deps.run('open', ['-a', 'Tailscale'], { timeoutMs: 10_000 })
          deps.out('  opened Tailscale: sign in there (and on the other Mac, with the same account)')
        }
      } else deps.out('  skipped (install later with `brew install --cask tailscale`)')
    } else if (!ts.running) {
      await deps.run('open', ['-a', 'Tailscale'], { timeoutMs: 10_000 })
      deps.out('Tailscale is installed but not connected — opened it: sign in there, then run this again if the other Mac is only reachable through it')
    } else {
      tailnetName = ts.dnsName
      deps.out(`Tailscale: connected${ts.dnsName ? ` as ${ts.dnsName}` : ''}`)
    }
  }

  // 2. Remote Login here, so the other Mac can reach back
  const sshHere = await deps.probeSsh()
  if (!sshHere) {
    await deps.run('open', ['x-apple.systempreferences:com.apple.Sharing-Settings.extension'], { timeoutMs: 10_000 })
    deps.out(
      'Remote Login is off on this Mac, so the other Mac cannot reach back. Opened System Settings → General → Sharing: ' +
        'turn on "Remote Login" (an admin password is needed). Everything from this Mac to the other works meanwhile.',
    )
  } else deps.out('Remote Login: on')

  // 3. a key for this seat
  if (!existsSync(pubKeyPath(deps.home))) {
    mkdirSync(join(deps.home, '.ssh'), { recursive: true, mode: 0o700 })
    const k = await deps.run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(deps.home, '.ssh', 'id_ed25519'), '-C', `termbus ${selfSeat}`], { timeoutMs: 30_000 })
    if (k.code !== 0) throw new TermbusError(`ssh-keygen failed: ${k.stderr.trim()}`)
    deps.out('made an SSH key for this Mac (~/.ssh/id_ed25519)')
  }

  // 4. key login; the human installs the key when needed
  let probe = await ssh(deps, target, 'true', 15_000)
  // a Windows PC: key login worked, and cmd.exe does not know `true`
  if (probe.code !== 0 && looksLikeWindowsShell(probe.stderr)) {
    return addWindowsSeat(deps, { name, target, selfName, selfSeat, sshHere, back: opts.back ?? `${deps.user}@${tailnetName ?? `${normalizeHost(deps.host)}.local`}`, fromLocal: opts.fromLocal === true, probeStderr: probe.stderr })
  }
  if (probe.code !== 0) {
    const why = explainSshFailure(target, probe.stderr)
    if (why.kind !== 'auth') throw new TermbusError(why.message)
    const copy = `ssh-copy-id -i ~/.ssh/id_ed25519.pub ${target}`
    if (!deps.interactive) {
      throw new TermbusError(
        `${why.message}. A person must do this once, in their own terminal (the password of that Mac's user goes to ssh, never to an agent):\n` +
          `  ${copy}\n` +
          `(in Claude Code, type it with a leading "! "), then run \`termbus machine add ${name} ${target}\` again.`,
      )
    }
    deps.out(`${why.message}. Installing it: type the password of the user on ${target} when ssh asks (it goes to ssh, not termbus).`)
    const r = await deps.run('ssh-copy-id', ['-i', pubKeyPath(deps.home), target], { inherit: true, timeoutMs: 5 * 60_000 })
    if (r.code !== 0) throw new TermbusError(`ssh-copy-id did not finish — run \`${copy}\` yourself, then this again`)
    probe = await ssh(deps, target, 'true', 15_000)
    if (probe.code !== 0) throw new TermbusError(explainSshFailure(target, probe.stderr).message)
  }
  deps.out(`key login to ${target}: ok`)
  const fp = await hostKeyFingerprint(deps.run, probe.stderr)
  if (fp) deps.out(`first contact: accepted ${target}'s host key ${fp} (on that Mac, \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` shows the same if in doubt)`)

  // 5. what is on the other side; install or update termbus there
  let facts = parseFacts((await ssh(deps, target, factsScript())).stdout)
  if (!facts.home) throw new TermbusError(`could not read the home folder on ${target} — is it a Mac with zsh?`)
  // a newer version without seats (another branch, a fork) needs this one too
  const seatless = async () =>
    facts.node && facts.cli ? (await ssh(deps, target, [facts.node, facts.cli, 'seat', '--json'].map(shellQuote).join(' '))).code !== 0 : true
  const needsInstall =
    !facts.termbus || !facts.version || compareVersions(facts.version, deps.version) < 0 || (await seatless())
  if (needsInstall) {
    const what = !facts.version
      ? `termbus is not installed on ${target}`
      : compareVersions(facts.version, deps.version) < 0
        ? `termbus ${facts.version} there is older than ${deps.version}`
        : `termbus ${facts.version} there has no multi-Mac support`
    if (!facts.node) throw new TermbusError(`${what}, and Node.js is not installed there — install Node ≥ 20 on that Mac (e.g. \`brew install node\`), then run this again`)
    if (await deps.confirm(`${what}. Install termbus ${deps.version} there${opts.fromLocal ? ' (this copy)' : ''}?`)) {
      await installRemote(deps, target, opts.fromLocal === true)
      facts = parseFacts((await ssh(deps, target, factsScript())).stdout)
      if (!facts.termbus) throw new TermbusError(`termbus still is not on ${target}'s PATH after installing — check \`npm prefix -g\` there`)
      deps.out(`termbus ${facts.version} on ${name}`)
    } else if (!facts.termbus) {
      throw new TermbusError(`termbus is needed on ${target}: \`npm install -g termbus\` there, then run this again`)
    } else deps.out(`  kept termbus ${facts.version} on ${name} — seat commands need ${deps.version}; some may fail`)
  }
  const remoteSeat = deriveSeatId(facts.user, facts.host)
  const entry: MachineEntry = {
    ssh: target,
    home: facts.home,
    seat: remoteSeat,
    ...(facts.node && facts.cli ? { bin: [facts.node, facts.cli] } : {}),
    version: facts.version,
    addedAt: Date.now(),
  }
  const reg = updateRegistry(
    (r) => ({ v: 1, self: { name: selfName!, seat: selfSeat }, machines: { ...r.machines, [name]: entry } }),
    deps.registryFile,
  )
  deps.out(`registered ${name} = ${facts.user}@${normalizeHost(facts.host)} (${target})`)
  const ctx = { reg, run: deps.run, controlDir: controlDir(deps.home) }
  const skill = await runTermbus(ctx, name, ['install-skill'], { timeoutMs: 30_000 })
  deps.out(skill.code === 0 ? `skill installed on ${name}` : `  could not install the skill on ${name}: ${skill.stderr.trim()}`)

  // 6. the way back: their key on this Mac, and they register this seat
  const back = opts.back ?? `${deps.user}@${tailnetName ?? `${normalizeHost(deps.host)}.local`}`
  const theirKey = (
    await ssh(
      deps,
      target,
      `test -f ~/.ssh/id_ed25519.pub || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C ${shellQuote(`termbus ${remoteSeat}`)}; cat ~/.ssh/id_ed25519.pub`,
    )
  ).stdout.trim()
  await authorizeTheirKey(deps, name, remoteSeat, theirKey)
  const link = await runTermbus(ctx, name, [
    'machine', 'link',
    '--self-name', name,
    '--peer-name', selfName,
    '--peer-ssh', back,
    '--peer-seat', selfSeat,
    '--peer-home', deps.home,
    '--peer-bin', deps.bin.join(','),
  ])
  if (link.code !== 0) deps.out(`  ${name} could not register this Mac: ${link.stderr.trim().split('\n')[0]}`)
  else {
    try {
      const j = JSON.parse(link.stdout) as { self?: { name?: string } }
      if (j.self?.name && j.self.name !== name) {
        updateRegistry((r) => ({ ...r, machines: { ...r.machines, [name]: { ...r.machines[name], selfName: j.self!.name } } }), deps.registryFile)
        deps.out(`  ${name} calls itself "${j.self.name}"; both names reach it from here`)
      }
    } catch {
      // older reply shape: nothing to learn
    }
    deps.out(`${name} knows this Mac as ${selfName} (${back})`)
  }

  // 7. iTerm2 on the other Mac. Commands reached over SSH hand their iTerm2
  // calls to the termbus service there (the program macOS lets drive iTerm2),
  // so the only question is whether that service is running and allowed.
  const svc = await waitForService(deps, ctx, name)
  if (!svc) deps.out(`termbus service not running on ${name} — start it there with \`termbus snapshot --install\` (in a terminal on that Mac)`)
  const check = async (waitS: number): Promise<AutomationResult> =>
    parseAutomation(
      await runTermbus(ctx, name, ['machine', 'automation', '--json', '--wait', String(waitS)], { timeoutMs: (waitS + 15) * 1000 }).catch(
        (e: unknown) => ({ code: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }),
      ),
    )
  let auto = await check(QUICK_CHECK_S)
  if (auto.status === 'waiting') {
    deps.out(
      auto.via === 'service'
        ? `On ${name}'s screen, click Allow on '"node" wants to control iTerm2' (once — that is the termbus service, not SSH). If it was dismissed: ${ALLOW_SERVICE_HOWTO}. Waiting up to ${AUTOMATION_WAIT_S}s…`
        : `On ${name}'s screen, click Allow on "sshd-keygen-wrapper wants to control iTerm2" (once). If it was dismissed: ${ALLOW_HOWTO}. Waiting up to ${AUTOMATION_WAIT_S}s…`,
    )
    auto = await check(AUTOMATION_WAIT_S)
  }
  deps.out(describeAutomation(name, auto))

  // 8. both directions (the way back accepts this Mac's host key on first contact)
  deps.out(`check ${selfName} → ${name}: ok`)
  const pingBack = async (waitS: number) =>
    runTermbus(
      ctx,
      name,
      ['machine', 'ping', selfName, '--json', '--accept-new', ...(sshHere ? ['--automation-wait', String(waitS)] : [])],
      { timeoutMs: (sshHere ? waitS + 60 : 40) * 1000 },
    ).catch((e: unknown) => ({ code: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }))
  type Ping = { ok: boolean; error?: string; hostKey?: string; automation?: AutomationResult }
  const read = (r: RunResult): Ping | null => {
    try {
      return JSON.parse(r.stdout) as Ping
    } catch {
      return null
    }
  }
  let ping = await pingBack(QUICK_CHECK_S)
  let j = read(ping)
  if (j?.ok && j.automation?.status === 'waiting') {
    if (j.hostKey) deps.out(`${name} accepted this Mac's host key on first contact: ${j.hostKey}`)
    deps.out(
      j.automation.via === 'service'
        ? `On THIS Mac's screen, click Allow on '"node" wants to control iTerm2' (once — the termbus service here, for ${name} reaching back). Waiting up to ${AUTOMATION_WAIT_S}s…`
        : `On THIS Mac's screen, click Allow on "sshd-keygen-wrapper wants to control iTerm2" (it is ${name} reaching back). Waiting up to ${AUTOMATION_WAIT_S}s…`,
    )
    const first = j.hostKey
    ping = await pingBack(AUTOMATION_WAIT_S)
    j = read(ping)
    if (j && first) j.hostKey = undefined // already said
  }
  let backOk = false
  if (j) {
    backOk = j.ok
    if (j.hostKey) deps.out(`${name} accepted this Mac's host key on first contact: ${j.hostKey}`)
    const err = j.error && /Host key verification failed|IDENTIFICATION HAS CHANGED/.test(j.error)
      ? `${j.error} — ${name} has a DIFFERENT host key saved for this Mac (reinstalled Mac, or someone in between?). If you are sure, on ${name} run \`ssh-keygen -R ${knownHostsName(back)}\`, then this again`
      : j.error
    deps.out(`check ${name} → ${selfName}: ${j.ok ? 'ok' : `FAILED — ${err}`}`)
    if (j.automation) deps.out(describeAutomation(selfName, j.automation))
  } else {
    deps.out(`check ${name} → ${selfName}: FAILED — ${ping.stderr.trim().split('\n')[0] || `exit ${ping.code}`}`)
  }
  if (!backOk && !sshHere) deps.out('  (turn on Remote Login on this Mac, then run `termbus machine add` again to finish the way back)')
  return loadRegistry(deps.registryFile) ?? emptyRegistry()
}

/** Their key in this Mac's authorized_keys (asked first), so agents there can reach this Mac. */
async function authorizeTheirKey(deps: SetupDeps, name: string, remoteSeat: string, theirKey: string): Promise<void> {
  if (!/^ssh-ed25519 \S+/.test(theirKey)) return
  const authFile = join(deps.home, '.ssh', 'authorized_keys')
  const known = existsSync(authFile) && readFileSync(authFile, 'utf8').includes(theirKey.split(/\s+/)[1])
  if (known) deps.out(`${name}'s key is already authorized here`)
  else if (await deps.confirm(`Let ${remoteSeat} log in to this Mac as ${deps.user} with its key (so agents there can reach this Mac)?`)) {
    mkdirSync(join(deps.home, '.ssh'), { recursive: true, mode: 0o700 })
    appendFileSync(authFile, `${theirKey.split(/\s+/).slice(0, 2).join(' ')} termbus ${remoteSeat}\n`)
    chmodSync(authFile, 0o600)
    deps.out(`authorized ${name}'s key in ~/.ssh/authorized_keys (comment: termbus ${remoteSeat})`)
  } else deps.out(`  not authorized: ${name} will not reach this Mac until you add its key (${theirKey.slice(0, 40)}…)`)
}

/** npm install -g on the other seat: this version from npm, or this exact copy (`--from-local`). */
async function installRemote(deps: SetupDeps, target: string, fromLocal: boolean): Promise<void> {
  let spec = `termbus@${deps.version}`
  if (fromLocal) {
    const dir = mkdtempSync(join(tmpdir(), 'termbus-pack-'))
    try {
      const p = await deps.run('npm', ['pack', '--pack-destination', dir], { cwd: deps.packageRoot, timeoutMs: 120_000 })
      const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
      if (p.code !== 0 || !tgz) throw new TermbusError(`npm pack failed: ${p.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
      const up = await deps.run(
        'scp',
        ['-q', ...sshOptions(controlDir(deps.home)), join(dir, tgz), `${target}:.termbus-${tgz}`],
        { timeoutMs: 120_000 },
      )
      if (up.code !== 0) throw new TermbusError(`copying ${tgz} failed: ${up.stderr.trim()}`)
      spec = `$HOME/.termbus-${tgz}`
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  deps.out(`installing ${fromLocal ? 'this termbus' : spec} on ${target}…`)
  const r = await ssh(deps, target, `/bin/zsh -ilc ${shellQuote(`npm install -g ${spec}`)} </dev/null`, 10 * 60_000)
  if (r.code !== 0) throw new TermbusError(`npm install on ${target} failed: ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
  // the background service there may run another Node's termbus (an nvm version
  // that is not on PATH): update that install too, with its own npm, keeping its node
  const svc = await ssh(deps, target, `/bin/zsh -ilc ${shellQuote(serviceInstallUpdateScript(`"${spec}"`))} </dev/null`, 10 * 60_000)
  const line = describeServiceInstallUpdate(svc.stdout, target)
  if (line) deps.out(line)
  // its background services should run the new code. Not `launchctl kickstart`
  // from this SSH session: signal them and let launchd start them itself, so
  // macOS keeps seeing the service it allowed to control iTerm2
  await ssh(deps, target, RESTART_SERVICES_BY_SIGNAL, 30_000)
}

/** PowerShell for one ssh call to a Windows seat (sshd's shell there is cmd.exe). */
function windowsPs(script: string): string {
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le').toString('base64')}`
}

/**
 * `machine add` for a Windows PC: termbus there (npm), the termbus host that
 * owns its panes (Task Scheduler, in the signed-in person's session), and the
 * way back. Same order and words as for a Mac; no iTerm2 or Automation.
 */
async function addWindowsSeat(
  deps: SetupDeps,
  a: { name: string; target: string; selfName: string; selfSeat: string; sshHere: boolean; back: string; fromLocal: boolean; probeStderr: string },
): Promise<Registry> {
  const { name, target, selfName, selfSeat } = a
  deps.out(`key login to ${target}: ok (a Windows PC)`)
  const fp = await hostKeyFingerprint(deps.run, a.probeStderr)
  if (fp) deps.out(`first contact: accepted ${target}'s host key ${fp}`)

  let facts = parseFacts((await ssh(deps, target, windowsFactsScript(), 60_000)).stdout)
  if (!facts.home) throw new TermbusError(`could not read the home folder on ${target} (PowerShell did not answer)`)
  if (!facts.cli || !facts.version || compareVersions(facts.version, deps.version) < 0) {
    const what = !facts.version ? `termbus is not installed on ${target}` : `termbus ${facts.version} there is older than ${deps.version}`
    if (!facts.node) throw new TermbusError(`${what}, and Node.js is not installed there — install Node ≥ 20 on that PC (nodejs.org, or \`winget install OpenJS.NodeJS.LTS\`), then run this again`)
    if (await deps.confirm(`${what}. Install termbus ${deps.version} there${a.fromLocal ? ' (this copy)' : ''}?`)) {
      await installRemoteWindows(deps, target, a.fromLocal)
      facts = parseFacts((await ssh(deps, target, windowsFactsScript(), 60_000)).stdout)
      if (!facts.cli) throw new TermbusError(`termbus is still not in npm's global folder on ${target} after installing — check \`npm root -g\` there`)
      deps.out(`termbus ${facts.version} on ${name}`)
    } else if (!facts.cli) {
      throw new TermbusError(`termbus is needed on ${target}: \`npm install -g termbus\` there, then run this again`)
    } else deps.out(`  kept termbus ${facts.version} on ${name} — seat commands need ${deps.version}; some may fail`)
  }
  const remoteSeat = deriveSeatId(facts.user, facts.host)
  const entry: MachineEntry = { ssh: target, home: facts.home, seat: remoteSeat, bin: [facts.node, facts.cli], version: facts.version, os: 'windows', addedAt: Date.now() }
  const reg = updateRegistry((r) => ({ v: 1, self: { name: selfName, seat: selfSeat }, machines: { ...r.machines, [name]: entry } }), deps.registryFile)
  deps.out(`registered ${name} = ${facts.user}@${normalizeHost(facts.host)} (${target}, Windows)`)
  const ctx = { reg, run: deps.run, controlDir: controlDir(deps.home) }
  const skill = await runTermbus(ctx, name, ['install-skill'], { timeoutMs: 30_000 })
  deps.out(skill.code === 0 ? `skill installed on ${name}` : `  could not install the skill on ${name}: ${skill.stderr.trim()}`)

  // the host owns the PC's panes; it runs in the signed-in person's session
  const status = async () => {
    const r = await runTermbus(ctx, name, ['host', 'status', '--json'], { timeoutMs: 20_000 }).catch(() => null)
    try {
      return r ? (JSON.parse(r.stdout) as { running: boolean; version: string | null }) : null
    } catch {
      return null
    }
  }
  const st = await status()
  if (st?.running && st.version === facts.version) deps.out(`termbus host on ${name}: running`)
  else if (await deps.confirm(`${st?.running ? `The termbus host on ${name} runs ${st.version}; restart it on ${facts.version} (its panes close)` : `Start the termbus host on ${name} (it owns the panes; starts at every sign-in)`}?`)) {
    const r = await runTermbus(ctx, name, ['host', 'install'], { timeoutMs: 5 * 60_000 })
    deps.out(r.code === 0 ? r.stdout.trim().split('\n').slice(-1)[0] ?? `termbus host on ${name}: running` : `  the host did not start on ${name}: ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
  } else deps.out(`  no host on ${name}: start it there with \`termbus host install\``)

  // the way back: their key on this Mac, and they register this seat
  const keyFile = '$env:USERPROFILE\\.ssh\\id_ed25519'
  const theirKey = (
    await ssh(
      deps,
      target,
      windowsPs(
        `if (!(Test-Path "${keyFile}.pub")) { New-Item -ItemType Directory -Force "$env:USERPROFILE\\.ssh" | Out-Null; ssh-keygen -q -t ed25519 -N '""' -f "${keyFile}" -C 'termbus ${remoteSeat}' | Out-Null }\nGet-Content "${keyFile}.pub"`,
      ),
    )
  ).stdout.trim()
  await authorizeTheirKey(deps, name, remoteSeat, theirKey)
  const link = await runTermbus(ctx, name, ['machine', 'link', '--self-name', name, '--peer-name', selfName, '--peer-ssh', a.back, '--peer-seat', selfSeat, '--peer-home', deps.home, '--peer-bin', deps.bin.join(',')])
  if (link.code !== 0) deps.out(`  ${name} could not register this Mac: ${link.stderr.trim().split('\n')[0]}`)
  else deps.out(`${name} knows this Mac as ${selfName} (${a.back})`)

  deps.out(`check ${selfName} → ${name}: ok`)
  const ping = await runTermbus(ctx, name, ['machine', 'ping', selfName, '--json', '--accept-new'], { timeoutMs: 60_000 }).catch((e: unknown) => ({
    code: 1,
    stdout: '',
    stderr: e instanceof Error ? e.message : String(e),
  }))
  let j: { ok: boolean; error?: string; hostKey?: string } | null = null
  try {
    j = JSON.parse(ping.stdout) as { ok: boolean; error?: string; hostKey?: string }
  } catch {
    // no JSON: reported below
  }
  if (j?.hostKey) deps.out(`${name} accepted this Mac's host key on first contact: ${j.hostKey}`)
  deps.out(`check ${name} → ${selfName}: ${j?.ok ? 'ok' : `FAILED — ${j?.error ?? (ping.stderr.trim().split('\n')[0] || `exit ${ping.code}`)}`}`)
  if (!j?.ok && !a.sshHere) deps.out('  (turn on Remote Login on this Mac, then run `termbus machine add` again to finish the way back)')
  return loadRegistry(deps.registryFile) ?? emptyRegistry()
}

/** npm install -g on a Windows seat: this version from npm, or this exact copy (`--from-local`). */
async function installRemoteWindows(deps: SetupDeps, target: string, fromLocal: boolean): Promise<void> {
  let spec = `termbus@${deps.version}`
  if (fromLocal) {
    const dir = mkdtempSync(join(tmpdir(), 'termbus-pack-'))
    try {
      const p = await deps.run('npm', ['pack', '--pack-destination', dir], { cwd: deps.packageRoot, timeoutMs: 120_000 })
      const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
      if (p.code !== 0 || !tgz) throw new TermbusError(`npm pack failed: ${p.stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
      const up = await deps.run('scp', ['-q', ...sshOptions(controlDir(deps.home)), join(dir, tgz), `${target}:.termbus-${tgz}`], { timeoutMs: 120_000 })
      if (up.code !== 0) throw new TermbusError(`copying ${tgz} failed: ${up.stderr.trim()}`)
      spec = `$env:USERPROFILE\\.termbus-${tgz}`
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  deps.out(`installing ${fromLocal ? 'this termbus' : spec} on ${target}…`)
  const r = await ssh(deps, target, windowsPs(`npm.cmd install -g "${spec}" 2>&1 | Out-String | Write-Output\nexit $LASTEXITCODE`), 10 * 60_000)
  if (r.code !== 0) throw new TermbusError(`npm install on ${target} failed: ${(r.stdout || r.stderr).trim().split('\n').slice(-1)[0] ?? ''}`)
}
