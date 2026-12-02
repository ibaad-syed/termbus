import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildEnvelope, envelopeId, type Sender } from './envelope.js'
import { TermbusError } from './errors.js'
import { withFileLock } from './filelock.js'
import type { Runner } from './remote.js'

/**
 * Endpoints: programs agents can message that are not iTerm2 panes (a Slack
 * bot, a script). Each is registered on the Mac where it runs, in
 * ~/.termbus/endpoints.json, and addressed as `bot:<name>` (another Mac's:
 * `<machine>:bot:<name>`). A message runs the endpoint's command there with
 * the text on stdin and who sent it in TERMBUS_* variables; exit 0 = taken.
 *
 * This is local configuration the user writes: never created because a
 * message (an envelope) asked for it.
 */

export interface Endpoint {
  name: string
  /** the seat it runs on (this one) */
  seat?: string
  exec: string[]
  description?: string
}

export interface EndpointFile {
  v: 1
  endpoints: Endpoint[]
}

export const ENDPOINT_PREFIX = 'bot:'
export const ENDPOINT_TIMEOUT_MS = 30_000

export function endpointsFile(env: Record<string, string | undefined> = process.env): string {
  return env.TERMBUS_ENDPOINTS_FILE ?? join(homedir(), '.termbus', 'endpoints.json')
}

export function loadEndpoints(path = endpointsFile()): Endpoint[] {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Partial<EndpointFile>
    return (j.endpoints ?? []).filter(
      (e): e is Endpoint => !!e && validEndpointName(e.name) && Array.isArray(e.exec) && e.exec.length > 0 && e.exec.every((x) => typeof x === 'string'),
    )
  } catch {
    return []
  }
}

function save(path: string, endpoints: Endpoint[]): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ v: 1, endpoints } satisfies EndpointFile, null, 2)}\n`)
  renameSync(tmp, path)
}

export function updateEndpoints(fn: (e: Endpoint[]) => Endpoint[], path = endpointsFile()): Endpoint[] {
  return withFileLock(path, 'endpoints are being edited elsewhere — try again', () => {
    const next = fn(loadEndpoints(path))
    save(path, next)
    return next
  })
}

export function validEndpointName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(name)
}

const RESERVED = new Set(['all', 'self', 'hq', 'conductor', 'external', 'here', 'bot', 'endpoint'])

/**
 * Names that would read as something else: a pane label, a group (`all`, a
 * department), a seat, or a reserved sender. Returns why, or null.
 */
export function endpointNameClash(name: string, o: { departments: string[]; seats: string[] }): string | null {
  if (!validEndpointName(name)) return `invalid endpoint name "${name}" — lower-case letters, digits, - or _, starting with a letter, up to 32`
  if (/^w\d+(\.t\d+(\.p\d+)?)?$/.test(name) || /^ttys?\d+$/.test(name)) return `"${name}" looks like a pane label`
  if (RESERVED.has(name)) return `"${name}" is reserved`
  if (o.departments.some((d) => d.toLowerCase() === name)) return `"${name}" is a department (@${name})`
  if (o.seats.includes(name)) return `"${name}" is a machine name`
  return null
}

export function isEndpointTarget(t: string): boolean {
  return t.trim().toLowerCase().startsWith(ENDPOINT_PREFIX)
}

export function endpointName(t: string): string {
  return t.trim().slice(ENDPOINT_PREFIX.length).toLowerCase()
}

export function findEndpoint(target: string, path = endpointsFile()): Endpoint {
  const name = endpointName(target)
  const e = loadEndpoints(path).find((x) => x.name === name)
  if (!e) throw new TermbusError(`no endpoint "${ENDPOINT_PREFIX}${name}" on this Mac — see \`termbus endpoint list\``, 2)
  return e
}

/**
 * A command line as a shell would split it, without running a shell:
 * whitespace separates words; '…' is literal; "…" and bare words take
 * backslash escapes. No variables, globs or operators.
 */
export function shellWords(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote === "'") {
      if (c === "'") quote = null
      else cur += c
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '\\' && i + 1 < line.length && '"\\$`'.includes(line[i + 1])) cur += line[++i]
      else cur += c
      continue
    }
    if (/\s/.test(c)) {
      if (inWord) out.push(cur)
      cur = ''
      inWord = false
      continue
    }
    inWord = true
    if (c === "'" || c === '"') quote = c
    else if (c === '\\' && i + 1 < line.length) cur += line[++i]
    else cur += c
  }
  if (quote) throw new TermbusError(`unclosed ${quote} in --exec`)
  if (inWord) out.push(cur)
  return out
}

/** Deliver one message to an endpoint on this Mac. Returns its stdout. */
export async function sendToEndpoint(
  run: Runner,
  e: Endpoint,
  text: string,
  sender: Sender,
  o: { group?: string | null; timeoutMs?: number } = {},
): Promise<string> {
  const id = envelopeId()
  const env: Record<string, string> = {
    TERMBUS_FROM: sender.label,
    TERMBUS_KIND: sender.kind,
    TERMBUS_ID: id,
    TERMBUS_ENVELOPE: buildEnvelope(sender, id),
    TERMBUS_ENDPOINT: e.name,
    ...(o.group ? { TERMBUS_GROUP: o.group } : {}),
  }
  const timeoutMs = o.timeoutMs ?? ENDPOINT_TIMEOUT_MS
  const [file, ...args] = e.exec
  const r = await run(file, args, { input: text, env, timeoutMs })
  const target = `${ENDPOINT_PREFIX}${e.name}`
  if (r.timedOut) throw new TermbusError(`${target} did not finish within ${Math.round(timeoutMs / 1000)}s — it was stopped; check the program itself, do NOT re-send blindly`, 3)
  if (r.code !== 0) {
    const last = r.stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? ''
    throw new TermbusError(`${target} failed (exit ${r.code})${last ? `: ${last}` : ''}`, r.code === 127 ? 2 : 1)
  }
  return r.stdout
}

/** A row for `list`, shaped like a pane. */
export function endpointRow(e: Endpoint) {
  return {
    id: `${ENDPOINT_PREFIX}${e.name}`,
    label: `${ENDPOINT_PREFIX}${e.name}`,
    title: e.description ?? e.exec.join(' '),
    tty: '-',
    isSelf: false,
    windowIndex: 0,
    tabIndex: 0,
    paneIndex: 0,
    occupant: 'endpoint',
    marked: false,
    occupantCommand: e.exec.join(' '),
    state: null,
    busy: false,
    department: null as string | null,
    endpoint: true,
  }
}
