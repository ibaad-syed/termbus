import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { defaultClock } from '../core/ask.js'
import { composerText, ensureDeliverable, isAgentKind, resolveMode } from '../core/delivery.js'
import { buildEnvelope, detectSenderKind, envelopeId } from '../core/envelope.js'
import { TermbusError } from '../core/errors.js'
import { occupantForPane } from '../core/occupant.js'
import { decodeRawEscapes } from '../core/raw.js'
import { isGroupSpec } from '../core/org.js'
import { resolveTarget } from '../core/resolve.js'
import { seatLabel, splitGroupSeats, splitSeatTarget } from '../core/machines.js'
import { ENDPOINT_PREFIX, ENDPOINT_TIMEOUT_MS, findEndpoint, isEndpointTarget, sendToEndpoint } from '../core/endpoints.js'
import { relay, runTermbus } from '../core/remote.js'
import { activeRunner, explainOldRemote, forwardArgv, forwardedSender, modeArgs, remoteContext, seatRegistry, SENDER_OPTIONS, senderArgs } from '../core/seats.js'
import { deliverAcrossSeats, deliverToMany, printReports } from './broadcast.js'

const USAGE =
  'usage: termbus send <target> <text> [--raw] [--no-submit] [--queue] [--wait] [--timeout S] [--force] [--plain]\n' +
  '<target> may also be a group: @<department>, @all, or a comma list (a,b,c)'

export async function cmdSend(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      raw: { type: 'boolean' },
      force: { type: 'boolean' },
      queue: { type: 'boolean' },
      wait: { type: 'boolean' },
      timeout: { type: 'string' },
      'no-submit': { type: 'boolean' },
      plain: { type: 'boolean' },
      json: { type: 'boolean' },
      ...SENDER_OPTIONS,
    },
    allowPositionals: true,
  })
  const [target, ...textParts] = positionals
  const text = textParts.join(' ')
  if (!target || !text) throw new TermbusError(USAGE)
  const forwarded = forwardedSender(values)
  const reg = seatRegistry()
  if (reg && (target.startsWith('@') || target.includes(','))) {
    const parts = splitGroupSeats(reg, target)
    if ([...parts.keys()].some((m) => m !== null)) {
      if (values.raw || values['no-submit']) throw new TermbusError('--raw/--no-submit work with a single target only')
      const r = await deliverAcrossSeats(reg, parts, 'send', text, resolveMode(values), {
        timeoutMs: (values.timeout ? Number(values.timeout) : 300) * 1000,
        plain: values.plain,
      })
      printReports(r)
      if (!r.reports.some((x) => x.result !== 'skipped')) process.exitCode = 1
      return
    }
  }
  const seat = splitSeatTarget(reg, target)
  if (reg && seat.machine) {
    const panes = await detectBackend().listPanes().catch(() => [])
    const flags = [
      ...modeArgs(resolveMode(values)),
      ...(values.raw ? ['--raw'] : []),
      ...(values['no-submit'] ? ['--no-submit'] : []),
      ...(values.plain ? ['--plain'] : []),
      ...(values.timeout ? ['--timeout', values.timeout] : []),
      ...senderArgs(reg, panes.find((p) => p.isSelf)?.label, await detectSenderKind()),
    ]
    const waitMs = values.wait ? (values.timeout ? Number(values.timeout) : 300) * 1000 : 0
    // an endpoint there may take its full 30 s
    const res = await runTermbus(remoteContext(reg), seat.machine, forwardArgv('send', flags, [seat.target, text]), {
      timeoutMs: (isEndpointTarget(seat.target) ? ENDPOINT_TIMEOUT_MS : waitMs) + 30_000,
    })
    relay(explainOldRemote(seat.machine, res))
    return
  }
  // an endpoint on this Mac (`bot:<name>`): its command runs here, the message on stdin
  if (!values.json && isEndpointTarget(seat.target) && !seat.target.includes(',')) {
    if (values.raw || values['no-submit']) throw new TermbusError('--raw/--no-submit are for panes; an endpoint gets the message on stdin')
    const e = findEndpoint(seat.target)
    const sender = forwarded ?? {
      label: seatLabel(reg, (await detectBackend().listPanes().catch(() => [])).find((p) => p.isSelf)?.label ?? 'external'),
      kind: await detectSenderKind(),
    }
    const out = await sendToEndpoint(activeRunner(), e, text, sender)
    if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)
    else console.log(`sent to ${ENDPOINT_PREFIX}${e.name}`)
    return
  }
  // --json (what another seat asks for) reports per recipient, like a group send
  if (values.json || isGroupSpec(target, target.startsWith('@') ? undefined : await detectBackend().listPanes())) {
    // "@api", "@all", "a,b,c": one message to many agents (see `broadcast`)
    if (values.raw || values['no-submit']) throw new TermbusError('--raw/--no-submit work with a single target only')
    const r = await deliverToMany(target, text, resolveMode(values), {
      timeoutMs: (values.timeout ? Number(values.timeout) : 300) * 1000,
      plain: values.plain,
      sender: forwarded,
    })
    printReports(r, values.json)
    if (!r.reports.some((x) => x.result !== 'skipped')) process.exitCode = 1
    return
  }
  // --raw is deliberate TUI keystroke driving (answering dialogs, menus) —
  // gating it on busy/awaiting-input would block its main use case.
  const mode = values.raw && !values.queue && !values.wait ? 'force' : resolveMode(values)
  const timeoutMs = (values.timeout ? Number(values.timeout) : 300) * 1000
  const backend = detectBackend()
  const panes = await backend.listPanes()
  const pane = resolveTarget(panes, seat.target)
  if (pane.isSelf) throw new TermbusError('refusing to send to self (would type into this pane)')

  const occ = await occupantForPane(pane)
  const { outcome, waitedMs } = await ensureDeliverable(
    { backend, clock: defaultClock, probeOccupant: () => occupantForPane(pane) },
    pane,
    occ,
    mode,
    { timeoutMs, pollMs: 1000 },
  )

  let payload = values.raw ? decodeRawEscapes(text) : text
  const submit = values.raw ? false : !values['no-submit']
  // Sender envelope: only for submitted prompts to agent panes. Raw keystrokes,
  // incremental --no-submit composition, shell targets, and --plain stay
  // byte-for-byte untouched.
  if (isAgentKind(occ.kind) && submit && !values.raw && !values.plain) {
    const sender = forwarded ?? { label: panes.find((p) => p.isSelf)?.label ?? 'external', kind: await detectSenderKind() }
    payload = `${buildEnvelope(sender, envelopeId())} ${payload}`
  }
  // One bracketed paste, so a long message reaches the composer whole. Short
  // --plain payloads (slash commands) are still typed as they are.
  if (!values.raw && (!values.plain || payload.length > 200)) payload = composerText(occ.kind, payload)
  await backend.sendText(pane.id, payload, submit)

  if (outcome === 'queued') {
    console.log(
      `queued to ${pane.label} (${pane.title}) — pane is busy; the message is in its input queue and will be handled mid-turn or when current work finishes`,
    )
  } else if (waitedMs > 0) {
    console.log(`sent to ${pane.label} (${pane.title}) after waiting ${Math.round(waitedMs / 1000)}s for idle`)
  } else {
    console.log(`sent to ${pane.label} (${pane.title})`)
  }
}
