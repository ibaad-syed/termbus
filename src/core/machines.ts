import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { TermbusError } from './errors.js'
import { withFileLock } from './filelock.js'

/**
 * Seats: one macOS user on one Mac. A seat id is `<user>@<localhostname>`
 * (two users on one Mac are two seats); a seat name is the short word people
 * type (`mini`, `laptop`). ~/.termbus/machines.json names this seat and the
 * other seats it can reach over SSH. Without that file termbus is a one-seat
 * tool, exactly as before seats existed: nothing here is consulted.
 */

export interface MachineEntry {
  /** anything `ssh` accepts: host alias, user@host, user@100.x.y.z */
  ssh: string
  /** the remote user's home directory (for path mapping) */
  home: string
  /** the remote seat id, as it reports it */
  seat?: string
  /** absolute [node, cli.js] on the remote, learned at `machine add` */
  bin?: string[]
  /** the remote termbus version when last seen */
  version?: string
  /** the name that seat calls itself, when it differs from ours for it */
  selfName?: string
  /** a Windows PC (commands go through cmd.exe there, not zsh); absent = a Mac */
  os?: 'windows'
  addedAt?: number
}

export interface Registry {
  v: 1
  self: { name: string; seat: string }
  machines: Record<string, MachineEntry>
}

export function machinesFile(env: Record<string, string | undefined> = process.env): string {
  return env.TERMBUS_MACHINES_FILE ?? join(homedir(), '.termbus', 'machines.json')
}

/** `Aarons-Mac-mini.local` → `aarons-mac-mini`. */
export function normalizeHost(host: string): string {
  return host.replace(/\.local\.?$/i, '').toLowerCase().replace(/[^a-z0-9.-]+/g, '-')
}

export function deriveSeatId(user: string = safeUser(), host: string = hostname()): string {
  return `${user.toLowerCase()}@${normalizeHost(host)}`
}

function safeUser(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? 'user'
  }
}

/** A default seat name from the host name: `Ibrahims-MacBook-Pro` → `macbook-pro`. */
export function defaultSelfName(host: string = hostname()): string {
  const h = normalizeHost(host).replace(/\./g, '-')
  const m = h.match(/(macbook-pro|macbook-air|macbook|mac-mini|mac-studio|mac-pro|imac)/)
  const name = (m ? m[1] : h).replace(/^mac-/, '').slice(0, 24).replace(/-+$/, '')
  return validSeatName(name) ? name : 'mac'
}

const RESERVED = new Set(['self', 'hq', 'conductor', 'external', 'all', 'here', 'local', 'bot'])

export function validSeatName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,23}$/.test(name) && !RESERVED.has(name)
}

export function assertSeatName(name: string): void {
  if (!validSeatName(name)) {
    throw new TermbusError(
      `invalid seat name "${name}" — lower-case letters, digits and -, starting with a letter, up to 24 (not ${[...RESERVED].join('/')})`,
    )
  }
}

/** null when the file is missing: a one-seat install, behaving exactly as before seats. */
export function loadRegistry(path = machinesFile()): Registry | null {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  try {
    const j = JSON.parse(raw) as Partial<Registry>
    const machines: Record<string, MachineEntry> = {}
    for (const [name, m] of Object.entries(j.machines ?? {})) {
      if (validSeatName(name) && m && typeof m.ssh === 'string' && m.ssh && typeof m.home === 'string') {
        machines[name] = {
          ssh: m.ssh,
          home: m.home,
          ...(typeof m.seat === 'string' ? { seat: m.seat } : {}),
          ...(Array.isArray(m.bin) && m.bin.length === 2 && m.bin.every((x) => typeof x === 'string') ? { bin: m.bin } : {}),
          ...(typeof m.version === 'string' ? { version: m.version } : {}),
          ...(typeof m.selfName === 'string' && validSeatName(m.selfName) ? { selfName: m.selfName } : {}),
          ...(m.os === 'windows' ? { os: 'windows' as const } : {}),
          ...(typeof m.addedAt === 'number' ? { addedAt: m.addedAt } : {}),
        }
      }
    }
    // a registry written before this seat was named (or hand-made) gets its
    // seat filled in memory; it is saved the next time the registry changes
    const selfName = j.self && validSeatName(j.self.name) ? j.self.name : defaultSelfName()
    const selfSeat = j.self && typeof j.self.seat === 'string' && j.self.seat ? j.self.seat : deriveSeatId()
    return { v: 1, self: { name: selfName, seat: selfSeat }, machines }
  } catch {
    throw new TermbusError(`${path} is not valid JSON — fix or remove it (it lists the other Macs termbus can reach)`)
  }
}

export function saveRegistry(reg: Registry, path = machinesFile()): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`)
  renameSync(tmp, path)
}

export function emptyRegistry(name = defaultSelfName(), seat = deriveSeatId()): Registry {
  return { v: 1, self: { name, seat }, machines: {} }
}

export function updateRegistry(fn: (reg: Registry) => Registry, path = machinesFile()): Registry {
  return withFileLock(path, 'the machine list is being edited elsewhere — try again', () => {
    const next = fn(loadRegistry(path) ?? emptyRegistry())
    saveRegistry(next, path)
    return next
  })
}

/** Other seats, by name. Empty for a one-seat install. */
export function otherSeats(reg: Registry | null): string[] {
  return reg ? Object.keys(reg.machines).sort() : []
}

/** Find a seat by name or seat id. */
export function findSeat(reg: Registry, nameOrSeat: string): string | null {
  const k = nameOrSeat.toLowerCase()
  if (reg.machines[k]) return k
  for (const [name, m] of Object.entries(reg.machines)) if (m.seat?.toLowerCase() === k) return name
  // the name a seat gives itself (what its envelopes say: from=server:w1.t1.p1)
  for (const [name, m] of Object.entries(reg.machines)) if (m.selfName === k) return name
  return null
}

const isSelf = (reg: Registry, k: string) => k === reg.self.name || k === reg.self.seat.toLowerCase()

/**
 * `mini:w1.t2.p1` → { machine: 'mini', target: 'w1.t2.p1' }. A prefix is a
 * seat only when it names a registered seat (or this one, which is stripped);
 * anything else — a title with a colon in it — is an ordinary local target,
 * as before seats existed. machine null = this seat.
 */
export function splitSeatTarget(reg: Registry | null, target: string): { machine: string | null; target: string } {
  const t = target.trim()
  const i = t.indexOf(':')
  if (!reg || i <= 0) return { machine: null, target: t }
  const prefix = t.slice(0, i).toLowerCase()
  const rest = t.slice(i + 1)
  if (!rest) return { machine: null, target: t }
  if (isSelf(reg, prefix)) return { machine: null, target: rest }
  const m = findSeat(reg, prefix)
  return m ? { machine: m, target: rest } : { machine: null, target: t }
}

/**
 * Split a group spec by seat. `@all@mini` / `@api@mini` address a remote seat's
 * group; `mini:w1.t1.p1` a remote pane; everything else stays local. Returns
 * each seat's share as a spec that seat understands on its own. A spec with
 * no remote part comes back unchanged under null.
 */
export function splitGroupSeats(reg: Registry | null, spec: string): Map<string | null, string> {
  const out = new Map<string | null, string[]>()
  const add = (m: string | null, part: string) => out.set(m, [...(out.get(m) ?? []), part])
  if (!reg) return new Map([[null, spec]])
  for (const raw of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const g = raw.match(/^(@[^@]+)@([^@]+)$/)
    if (g) {
      const k = g[2].toLowerCase()
      if (k === '*') {
        // every seat: this one and each registered one
        add(null, g[1])
        for (const m of Object.keys(reg.machines).sort()) add(m, g[1])
      } else if (isSelf(reg, k)) add(null, g[1])
      else {
        const m = findSeat(reg, k)
        if (!m) throw new TermbusError(`no machine "${g[2]}" — see \`termbus machine list\``)
        add(m, g[1])
      }
      continue
    }
    const { machine, target } = splitSeatTarget(reg, raw)
    add(machine, target)
  }
  if (out.size === 1 && out.has(null)) return new Map([[null, spec]])
  return new Map([...out].map(([m, parts]) => [m, parts.join(',')]))
}

/** The address another seat uses for a pane here: `laptop:w1.t6.p1`. */
export function seatLabel(reg: Registry | null, label: string): string {
  return reg ? `${reg.self.name}:${label}` : label
}

/**
 * `--sender` as forwarded by another seat: `<seat-name>:<label>`. It can never
 * claim the reserved HQ senders (they have no seat prefix).
 */
export function validForwardedSender(s: string): boolean {
  const m = s.match(/^([a-z][a-z0-9-]{0,23}):(w\d+\.t\d+\.p\d+|external)$/)
  return !!m && validSeatName(m[1])
}
