import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { defaultClock } from '../core/ask.js'
import { composerText, ensureDeliverable, isAgentKind, paneState, resolveMode, type DeliveryMode } from '../core/delivery.js'
import { buildEnvelope, detectSenderKind, envelopeId, type Sender } from '../core/envelope.js'
import { seatLabel, splitGroupSeats, type Registry } from '../core/machines.js'
import { ENDPOINT_PREFIX, endpointName, findEndpoint, isEndpointTarget, sendToEndpoint } from '../core/endpoints.js'
import { parseRemoteJson, runTermbus } from '../core/remote.js'
import { activeRunner, explainOldRemote, forwardArgv, forwardedSender, modeArgs, remoteContext, seatRegistry, SENDER_OPTIONS, senderArgs } from '../core/seats.js'
import { TermbusError } from '../core/errors.js'
import { occupantForPane } from '../core/occupant.js'
import { loadOrg, resolveGroupTargets } from '../core/org.js'
import type { Occupant, Pane } from '../core/types.js'

const USAGE =
  'usage: termbus broadcast <@department|@all|target,target,…> <text> [--wait] [--force] [--timeout S] [--plain]\n' +
  'Sends one message to many agent panes. Busy agents get it in their input queue\n' +
  '(default; --wait delivers when each is idle, --force interrupts). Shell panes are\n' +
  'never typed into. Recipients see who sent it and that it went to a group.'

/** The line prepended so recipients know the message went to a group. */
export function groupPrefix(group: string | null, count: number): string {
  if (group?.toLowerCase() === '@all') return '(to all agents) '
  if (group) return `(to ${group}) `
  return count > 1 ? `(to ${count} agents) ` : ''
}

export interface DeliveryReport {
  pane: Pick<Pane, 'label' | 'title'> & Partial<Pane>
  result: 'sent' | 'queued' | 'skipped'
  reason?: string
}

/**
 * Shared by `broadcast` and `send` with a group target. `mode` is the busy
 * policy for each recipient; non-agent panes are always skipped (text would
 * run as a shell command).
 */
export async function deliverToMany(
  spec: string,
  text: string,
  mode: DeliveryMode,
  opts: { timeoutMs: number; plain?: boolean; sender?: Sender | null },
): Promise<{ reports: DeliveryReport[]; missing: string[]; group: string | null }> {
  const backend = detectBackend()
  const panes = await backend.listPanes()
  const occ = new Map<string, Occupant>()
  await Promise.all(panes.map(async (p) => occ.set(p.id, await occupantForPane(p))))
  const isAgent = (p: Pane) => isAgentKind(occ.get(p.id)?.kind ?? 'unknown')
  // endpoints (`bot:<name>`) are only ever named: listed, or a department member — never part of @all
  const parts = spec.split(',').map((x) => x.trim()).filter(Boolean)
  const named = parts.filter(isEndpointTarget).map((x) => `${ENDPOINT_PREFIX}${endpointName(x)}`)
  const paneSpec = parts.filter((x) => !isEndpointTarget(x)).join(',')
  const resolved = paneSpec ? resolveGroupTargets(panes, loadOrg(), paneSpec, isAgent) : { panes: [] as Pane[], group: null, missing: [] as string[] }
  const { panes: targets, group } = resolved
  const endpointIds = [...new Set([...named, ...resolved.missing.filter(isEndpointTarget)])]
  const missing = resolved.missing.filter((m) => !isEndpointTarget(m))
  if (targets.length === 0 && missing.length === 0 && endpointIds.length === 0) throw new TermbusError(`no agents matched "${spec}"`)
  const sender: Sender = opts.sender ?? { label: panes.find((p) => p.isSelf)?.label ?? 'external', kind: await detectSenderKind() }
  const prefix = groupPrefix(group, targets.length)
  const reports: DeliveryReport[] = []
  for (const pane of targets) {
    if (!isAgent(pane)) {
      reports.push({ pane, result: 'skipped', reason: 'not an agent pane' })
      continue
    }
    try {
      const { outcome } = await ensureDeliverable(
        { backend, clock: defaultClock, probeOccupant: () => occupantForPane(pane) },
        pane,
        occ.get(pane.id)!,
        mode,
        { timeoutMs: opts.timeoutMs, pollMs: 1000 },
      )
      // re-check right before typing: waiting for idle can take minutes, and
      // an agent that exited leaves a shell that would run the text
      const current = await occupantForPane(pane)
      if (!isAgentKind(current.kind)) {
        reports.push({ pane, result: 'skipped', reason: 'the agent exited' })
        continue
      }
      const body = `${prefix}${text.replace(/[\u0000-\u001f\u007f]+/g, ' ')}`
      const payload = opts.plain ? body : `${buildEnvelope(sender, envelopeId())} ${body}`
      await backend.sendText(pane.id, composerText(current.kind, payload), false)
      // Enter separately, and only if it's still an agent with no dialog up
      await defaultClock.sleep(200)
      const now = await occupantForPane(pane)
      if (!isAgentKind(now.kind) || paneState(now, await backend.readScreen(pane.id)) === 'awaiting-input') {
        reports.push({ pane, result: 'skipped', reason: 'a prompt appeared — the text is in its input box, not submitted' })
        continue
      }
      await backend.sendText(pane.id, '\r', false)
      reports.push({ pane, result: outcome === 'queued' ? 'queued' : 'sent' })
    } catch (e) {
      reports.push({ pane, result: 'skipped', reason: e instanceof Error ? e.message.split('\n')[0] : String(e) })
    }
  }
  if (endpointIds.length > 0) {
    // an endpoint hears who sent it with this seat's name in front (it may answer from anywhere)
    const reg = seatRegistry()
    const eSender: Sender = opts.sender ?? { ...sender, label: reg && !sender.label.includes(':') ? seatLabel(reg, sender.label) : sender.label }
    for (const id of endpointIds) {
      let title = ''
      try {
        const e = findEndpoint(id)
        title = e.description ?? ''
        await sendToEndpoint(activeRunner(), e, text, eSender, { group })
        reports.push({ pane: { label: id, title }, result: 'sent' })
      } catch (err) {
        reports.push({ pane: { label: id, title }, result: 'skipped', reason: err instanceof Error ? err.message.split('\n')[0] : String(err) })
      }
    }
  }
  return { reports, missing, group }
}

export function printReports(r: { reports: DeliveryReport[]; missing: string[] }, json = false): void {
  if (json) {
    // what another seat reads back when it forwarded the message here
    const reports = r.reports.map((x) => ({ label: x.pane.label, title: x.pane.title, result: x.result, ...(x.reason ? { reason: x.reason } : {}) }))
    console.log(JSON.stringify({ reports, missing: r.missing }))
    return
  }
  for (const x of r.reports) {
    const what = x.result === 'queued' ? 'queued (busy)' : x.result
    console.log(`  ${what.padEnd(13)} ${x.pane.label.padEnd(10)} ${x.pane.title}${x.reason ? `  — ${x.reason}` : ''}`)
  }
  if (r.missing.length) console.log(`  ${r.missing.length} member pane(s) are not open right now`)
  const n = (k: DeliveryReport['result']) => r.reports.filter((x) => x.result === k).length
  console.log(`delivered to ${n('sent') + n('queued')} (${n('queued')} queued), skipped ${n('skipped')}`)
}

export async function cmdBroadcast(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      wait: { type: 'boolean' },
      force: { type: 'boolean' },
      queue: { type: 'boolean' },
      timeout: { type: 'string' },
      plain: { type: 'boolean' },
      json: { type: 'boolean' },
      ...SENDER_OPTIONS,
    },
    allowPositionals: true,
  })
  const [spec, ...parts] = positionals
  const text = parts.join(' ')
  if (!spec || !text) throw new TermbusError(USAGE)
  // broadcast never refuses busy agents by default: it queues
  const mode: DeliveryMode = values.wait || values.force ? resolveMode(values) : 'queue'
  const timeoutMs = (values.timeout ? Number(values.timeout) : 300) * 1000
  const reg = seatRegistry()
  const seatParts = reg ? splitGroupSeats(reg, spec) : null
  const r =
    reg && seatParts && [...seatParts.keys()].some((m) => m !== null)
      ? await deliverAcrossSeats(reg, seatParts, 'broadcast', text, mode, { timeoutMs, plain: values.plain })
      : await deliverToMany(spec, text, mode, { timeoutMs, plain: values.plain, sender: forwardedSender(values) })
  printReports(r, values.json)
  if (!r.reports.some((x) => x.result !== 'skipped')) process.exitCode = 1
}

/**
 * A group spec that names other seats (`@all@mini`, `mini:w1.t1.p1,w1.t2.p1`):
 * this seat's share is delivered here, each other seat's share in one
 * forwarded command there. Recipients everywhere see this pane as the sender
 * (`from=laptop:w1.t6.p1`). An offline seat is reported, never waited on.
 */
export async function deliverAcrossSeats(
  reg: Registry,
  parts: Map<string | null, string>,
  cmd: 'send' | 'broadcast',
  text: string,
  mode: DeliveryMode,
  opts: { timeoutMs: number; plain?: boolean },
): Promise<{ reports: DeliveryReport[]; missing: string[]; group: string | null }> {
  const panes = await detectBackend().listPanes().catch(() => [] as Pane[])
  const selfLabel = panes.find((p) => p.isSelf)?.label
  const kind = await detectSenderKind()
  const ctx = remoteContext(reg)
  const results = await Promise.all(
    [...parts].map(async ([machine, spec]) => {
      if (machine === null) {
        try {
          return await deliverToMany(spec, text, mode, {
            ...opts,
            sender: { label: `${reg.self.name}:${selfLabel ?? 'external'}`, kind },
          })
        } catch (e) {
          return { reports: [{ pane: { label: spec, title: '' }, result: 'skipped' as const, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) }], missing: [], group: null }
        }
      }
      const flags = [
        ...(cmd === 'broadcast' && mode === 'queue' ? [] : modeArgs(mode)),
        ...(opts.plain ? ['--plain'] : []),
        '--timeout', String(Math.round(opts.timeoutMs / 1000)),
        '--json',
        ...senderArgs(reg, selfLabel, kind),
      ]
      try {
        const res = explainOldRemote(
          machine,
          await runTermbus(ctx, machine, forwardArgv(cmd, flags, [spec, text]), { timeoutMs: (mode === 'wait' ? opts.timeoutMs : 0) + 60_000 }),
        )
        const j = parseRemoteJson<{ reports: Array<{ label: string; title: string; result: DeliveryReport['result']; reason?: string }>; missing: string[] }>(machine, res)
        return {
          reports: j.reports.map((x) => ({ pane: { label: `${machine}:${x.label}`, title: x.title }, result: x.result, ...(x.reason ? { reason: x.reason } : {}) })),
          missing: j.missing.map((m) => `${machine}:${m}`),
          group: null,
        }
      } catch (e) {
        return { reports: [{ pane: { label: `${machine}:${spec}`, title: '' }, result: 'skipped' as const, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) }], missing: [], group: null }
      }
    }),
  )
  return { reports: results.flatMap((r) => r.reports), missing: results.flatMap((r) => r.missing), group: null }
}
