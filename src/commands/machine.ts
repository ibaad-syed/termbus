import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isAgentKind } from '../core/agents.js'
import { detectSenderKind } from '../core/envelope.js'
import { TermbusError } from '../core/errors.js'
import {
  assertSeatName,
  deriveSeatId,
  loadRegistry,
  machinesFile,
  otherSeats,
  updateRegistry,
  type Registry,
} from '../core/machines.js'
import { controlDir, runTermbus, sshOptions } from '../core/remote.js'
import { activeRunner, remoteContext } from '../core/seats.js'
import { addMachine, hostKeyFingerprint, type SetupDeps } from '../machine/setup.js'
import { automationCheck, automationThroughService, describeAutomation, type AutomationResult } from '../machine/automation.js'
import { packageRoot } from './install-skill.js'

const USAGE = `usage: termbus machine <command>
  add <name> <ssh-target> [--self-name N] [--back <ssh-target>] [--from-local] [--no-tailscale] [--yes]
                            connect another Mac (or another user on this one): keys, termbus there, both ways
  list [--json]             your seats, online or offline
  remove <name>             forget a seat (its key stays authorized; termbus says where)
  name <name>               rename this seat
Targets on another seat: <name>:<label> (mini:w1.t2.p1); groups: @all@mini, @api@mini, @all@*.`

function version(): string {
  return (JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version
}

function cliBin(): [string, string] {
  return [process.execPath, fileURLToPath(new URL('../cli.js', import.meta.url))]
}

/** This seat, as another seat asks for it (`seat --json`). */
export function seatInfo(reg: Registry | null = loadRegistry()) {
  const seat = reg?.self.seat ?? deriveSeatId()
  return { seat, name: reg?.self.name ?? null, user: userInfo().username, home: homedir(), version: version(), bin: cliBin() }
}

export async function cmdSeat(argv: string[]): Promise<void> {
  const info = seatInfo()
  if (argv.includes('--json')) console.log(JSON.stringify(info))
  else console.log(`${info.name ?? '(no name yet)'}  ${info.seat}  termbus ${info.version}`)
}

function probeSsh(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port: 22, timeout: 1500 })
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('timeout', () => (s.destroy(), resolve(false)))
    s.once('error', () => resolve(false))
  })
}

async function setupDeps(yes: boolean): Promise<SetupDeps> {
  const kind = await detectSenderKind()
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !isAgentKind(kind)
  const ask = async (q: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(q)
    } finally {
      rl.close()
    }
  }
  return {
    run: activeRunner(),
    confirm: async (q) => {
      if (yes) return true
      if (!interactive) {
        console.log(`${q} — skipped (no one to ask; pass --yes to agree)`)
        return false
      }
      return /^y(es)?$/i.test((await ask(`${q} [y/N] `)).trim())
    },
    prompt: async (q, fallback) => (interactive ? (await ask(`${q} [${fallback}]: `)).trim() || fallback : fallback),
    out: (l) => console.log(l),
    interactive,
    home: homedir(),
    user: userInfo().username,
    host: hostname(),
    registryFile: machinesFile(),
    version: version(),
    bin: cliBin(),
    packageRoot: packageRoot(),
    probeSsh,
  }
}

export async function cmdMachine(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'self-name': { type: 'string' },
      back: { type: 'string' },
      'from-local': { type: 'boolean' },
      'no-tailscale': { type: 'boolean' },
      // internal: `machine link`, sent by the seat that ran `machine add`
      'peer-name': { type: 'string' },
      'peer-ssh': { type: 'string' },
      'peer-seat': { type: 'string' },
      'peer-home': { type: 'string' },
      'peer-bin': { type: 'string' },
      // internal: `machine ping` / `machine automation`, run by `machine add`
      'accept-new': { type: 'boolean' },
      'automation-wait': { type: 'string' },
      wait: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
  const [sub, a, b] = positionals
  if (!sub || values.help || sub === 'help') {
    console.log(USAGE)
    return
  }
  switch (sub) {
    case 'add': {
      if (!a || !b) throw new TermbusError(USAGE)
      const reg = await addMachine(await setupDeps(!!values.yes), a, b, {
        selfName: values['self-name'],
        back: values.back,
        fromLocal: values['from-local'],
        noTailscale: values['no-tailscale'],
      })
      console.log(`done — try: termbus list   (this Mac is "${reg.self.name}"; other seats: ${otherSeats(reg).join(', ')})`)
      return
    }
    case 'list':
    case 'ls':
      return listMachines(!!values.json)
    case 'remove':
    case 'rm': {
      if (!a) throw new TermbusError(USAGE)
      const reg = loadRegistry()
      const entry = reg?.machines[a]
      if (!reg || !entry) throw new TermbusError(`no machine "${a}"`)
      updateRegistry((r) => {
        const machines = { ...r.machines }
        delete machines[a]
        return { ...r, machines }
      })
      await activeRunner()('ssh', [...sshOptions(controlDir()), '-O', 'exit', entry.ssh], { timeoutMs: 5000 })
      console.log(`forgot ${a}. Its key, if you authorized it, stays in ~/.ssh/authorized_keys (the line ending "termbus ${entry.seat ?? a}"); on ${a}, run: termbus machine remove ${reg.self.name}`)
      return
    }
    case 'name': {
      if (!a) throw new TermbusError(USAGE)
      assertSeatName(a)
      const reg = updateRegistry((r) => ({ ...r, self: { ...r.self, name: a } }))
      console.log(`this seat is now "${reg.self.name}" (${reg.self.seat}). Other seats still call it by the name they were given.`)
      return
    }
    case 'link': {
      // the other seat ran `machine add`: name ourselves (if not yet) and register it
      const peer = values['peer-name'] ?? ''
      assertSeatName(peer)
      const ssh = values['peer-ssh'] ?? ''
      const home = values['peer-home'] ?? ''
      if (!ssh || !home.startsWith('/')) throw new TermbusError('machine link needs --peer-ssh and --peer-home')
      const bin = values['peer-bin']?.split(',')
      // a seat that already has a name keeps it (and says so); a new one takes the name it was given
      const fresh = loadRegistry() === null
      const askedName = values['self-name']
      if (askedName) assertSeatName(askedName)
      const reg = updateRegistry((r) => {
        return {
          v: 1,
          self: { name: fresh && askedName ? askedName : r.self.name, seat: r.self.seat },
          machines: {
            ...r.machines,
            [peer]: {
              ...r.machines[peer],
              ssh,
              home,
              ...(values['peer-seat'] ? { seat: values['peer-seat'] } : {}),
              ...(bin?.length === 2 && bin.every((x) => x.startsWith('/')) ? { bin } : {}),
              addedAt: Date.now(),
            },
          },
        }
      })
      console.log(JSON.stringify({ self: reg.self }))
      return
    }
    case 'ping': {
      // can this seat reach <a>? (the way back, checked by `machine add`, which
      // passes --accept-new: first contact takes the host key, never a changed one)
      const reg = loadRegistry()
      if (!reg || !a || !reg.machines[a]) {
        console.log(JSON.stringify({ ok: false, error: `${a ?? '?'} is not registered here` }))
        return
      }
      console.log(JSON.stringify(await pingSeat(reg, a, { acceptNew: !!values['accept-new'], automationWaitS: Number(values['automation-wait']) || 0 })))
      return
    }
    case 'service': {
      // is this Mac's termbus service answering (it serves the iTerm2 calls of other Macs)?
      const { callService, serviceSocketPath } = await import('../service/protocol.js')
      const r = (await callService(serviceSocketPath(), 'ping', {}, { connectMs: 1000, replyMs: 5000 }).catch(() => null)) as { version?: string; pid?: number } | null
      const cli = version()
      console.log(JSON.stringify(r ? { running: true, version: r.version, pid: r.pid, cli, ...(r.version !== cli ? { mismatch: true } : {}) } : { running: false, cli }))
      return
    }
    case 'automation': {
      // can termbus, reached over SSH, drive iTerm2 here? (waits for the person to click Allow)
      const waitMs = (Number(values.wait) || 0) * 1000 || 5000
      const { serviceSocketPath } = await import('../service/protocol.js')
      // through this Mac's termbus service first: that is what macOS lets drive iTerm2
      const r = await automationThroughService(serviceSocketPath(), waitMs, () => automationCheck(activeRunner(), waitMs))
      console.log(values.json ? JSON.stringify(r) : describeAutomation(seatInfo().name ?? 'this Mac', r))
      return
    }
    default:
      throw new TermbusError(`unknown machine command "${sub}"\n${USAGE}`)
  }
}

/** Keep the stored version of a seat current whenever it answers (machines.json said 0.6.1 long after an update). */
export function rememberVersion(name: string, v: string, file?: string): void {
  try {
    const reg = loadRegistry(file)
    if (!reg?.machines[name] || !v || reg.machines[name].version === v) return
    updateRegistry((r) => (r.machines[name] ? { ...r, machines: { ...r.machines, [name]: { ...r.machines[name], version: v } } } : r), file)
  } catch {
    // a busy or broken registry must not fail a ping
  }
}

async function listMachines(json: boolean): Promise<void> {
  const reg = loadRegistry()
  if (!reg) {
    if (json) console.log('[]')
    else console.log('just this Mac — connect another with `termbus machine add <name> <ssh-target>`')
    return
  }
  const ctx = remoteContext(reg)
  const rows = await Promise.all(
    otherSeats(reg).map(async (name) => {
      const m = reg.machines[name]
      try {
        const r = await runTermbus(ctx, name, ['seat', '--json'], { timeoutMs: 8000 })
        if (r.code !== 0) return { name, ssh: m.ssh, seat: m.seat ?? null, status: 'error', detail: r.stderr.trim().split('\n')[0] ?? '' }
        const info = JSON.parse(r.stdout) as { seat: string; version: string }
        rememberVersion(name, info.version)
        return { name, ssh: m.ssh, seat: info.seat, status: 'online', version: info.version }
      } catch (e) {
        return { name, ssh: m.ssh, seat: m.seat ?? null, status: 'offline', detail: e instanceof Error ? e.message.split('\n')[0] : String(e) }
      }
    }),
  )
  const self = { name: reg.self.name, ssh: '(this Mac)', seat: reg.self.seat, status: 'here', version: version() }
  const { serviceVersionMismatch } = await import('../service/version.js')
  const mismatch = await serviceVersionMismatch(self.version).catch(() => null)
  if (mismatch) console.error(`termbus: ${mismatch}`)
  if (json) {
    console.log(JSON.stringify([self, ...rows], null, 2))
    return
  }
  const w = Math.max(6, ...[self, ...rows].map((r) => r.name.length))
  console.log(`${'NAME'.padEnd(w)} STATUS   VERSION  SEAT                               SSH`)
  for (const r of [self, ...rows]) {
    const v = 'version' in r && r.version ? r.version : '-'
    console.log(`${r.name.padEnd(w)} ${r.status.padEnd(8)} ${String(v).padEnd(8)} ${String(r.seat ?? '?').padEnd(34)} ${r.ssh}`)
  }
}

export interface PingResult {
  ok: boolean
  seat?: string
  version?: string
  error?: string
  /** set when this call accepted the host key on first contact */
  hostKey?: string
  automation?: AutomationResult
}

/** Reach `name` from here: its seat, optionally accepting a new host key and checking its iTerm2 automation. */
export async function pingSeat(reg: Registry, name: string, o: { acceptNew?: boolean; automationWaitS?: number } = {}): Promise<PingResult> {
  const ctx = remoteContext(reg)
  try {
    const r = await runTermbus(ctx, name, ['seat', '--json'], { timeoutMs: 15_000, acceptNew: o.acceptNew })
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0] || `exit ${r.code}`)
    const info = JSON.parse(r.stdout) as { seat: string; version: string }
    rememberVersion(name, info.version)
    const out: PingResult = { ok: true, seat: info.seat, version: info.version }
    const fp = await hostKeyFingerprint(ctx.run!, r.stderr)
    if (fp) out.hostKey = fp
    if (o.automationWaitS) {
      const a = await runTermbus(ctx, name, ['machine', 'automation', '--json', '--wait', String(o.automationWaitS)], {
        timeoutMs: (o.automationWaitS + 15) * 1000,
      })
      try {
        out.automation = JSON.parse(a.stdout) as AutomationResult
      } catch {
        out.automation = { status: 'error', detail: a.stderr.trim().split('\n')[0] || `exit ${a.code}` }
      }
    }
    return out
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.split('\n')[0] : String(e) }
  }
}
