import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { askAgent, askShell, defaultClock, type AskDeps, type PermissionPolicy } from '../core/ask.js'
import { isAgentKind, resolveMode, waitForIdle, type DeliveryMode } from '../core/delivery.js'
import { buildEnvelope, detectSenderKind, envelopeId, type Sender } from '../core/envelope.js'
import { TermbusError } from '../core/errors.js'
import { occupantForPane } from '../core/occupant.js'
import { resolveTarget } from '../core/resolve.js'
import type { AskResult, Backend, Pane } from '../core/types.js'
import { splitSeatTarget, type Registry } from '../core/machines.js'
import { isEndpointTarget } from '../core/endpoints.js'
import { relay, runTermbus, type RunResult } from '../core/remote.js'
import { explainOldRemote, forwardArgv, forwardedSender, modeArgs, remoteContext, seatRegistry, SENDER_OPTIONS, senderArgs } from '../core/seats.js'

function makeDeps(backend: Backend): AskDeps {
  return {
    backend,
    clock: defaultClock,
    fileExists: async (p) => existsSync(p),
    readFile: (p) => readFile(p, 'utf8'),
  }
}

function nonce(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12)
}

async function askPane(
  deps: AskDeps,
  panes: Pane[],
  target: string,
  prompt: string,
  opts: {
    timeoutMs: number
    mailbox: boolean
    mode: DeliveryMode
    onPermission: PermissionPolicy
    sender: Sender | null // null = --plain, no attribution envelope
  },
): Promise<AskResult> {
  const pane = resolveTarget(panes, target)
  if (pane.isSelf) throw new TermbusError('refusing to ask self (this pane) — would deadlock')
  let occ = await occupantForPane(pane)
  if (occ.kind === 'command' && opts.mode === 'wait') {
    // a foreground command owns the pane — wait for it to finish, then re-probe
    await waitForIdle(
      { ...deps, probeOccupant: () => occupantForPane(pane) },
      pane,
      occ,
      { timeoutMs: opts.timeoutMs, pollMs: 1000 },
    )
    occ = await occupantForPane(pane)
  }
  if (occ.kind === 'shell') {
    return askShell(deps, pane, prompt, nonce(), { timeoutMs: opts.timeoutMs, pollMs: 1000 })
  }
  if (isAgentKind(occ.kind)) {
    // envelope goes in front; askAgent appends the mailbox transport trailer
    if (opts.sender) prompt = `${buildEnvelope(opts.sender, envelopeId())} ${prompt}`
    return askAgent(deps, pane, occ.kind, prompt, nonce(), {
      timeoutMs: opts.timeoutMs,
      pollMs: 1000,
      minWaitMs: 3000,
      mailbox: opts.mailbox,
      mode: opts.mode,
      onPermission: opts.onPermission,
    })
  }
  throw new TermbusError(
    `pane ${pane.label} is running "${occ.command ?? 'unknown'}" — ask supports shell and agent panes (claude/codex/devin, agents.json types, or panes set with termbus mark) (add --wait if a command is still running); use \`termbus send --raw\` for other TUIs`,
  )
}

export async function cmdAsk(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      timeout: { type: 'string' },
      mailbox: { type: 'boolean' },
      force: { type: 'boolean' },
      queue: { type: 'boolean' },
      wait: { type: 'boolean' },
      'on-permission': { type: 'string' },
      plain: { type: 'boolean' },
      batch: { type: 'string' },
      ...SENDER_OPTIONS,
    },
    allowPositionals: true,
  })
  const timeoutMs = (values.timeout ? Number(values.timeout) : 60) * 1000
  const onPermission = (values['on-permission'] ?? 'return') as PermissionPolicy
  if (!['return', 'approve', 'fail'].includes(onPermission)) {
    throw new TermbusError(`--on-permission must be return, approve, or fail (got "${onPermission}")`)
  }
  const backend = detectBackend()
  const deps = makeDeps(backend)
  const panes = await backend.listPanes()
  const senderKind = await detectSenderKind()
  const sender: Sender | null = values.plain
    ? null
    : (forwardedSender(values) ?? { label: panes.find((p) => p.isSelf)?.label ?? 'external', kind: senderKind })
  const opts = { timeoutMs, mailbox: Boolean(values.mailbox), mode: resolveMode(values), onPermission, sender }
  const reg = seatRegistry()
  const noEndpoint = (t: string) => {
    if (isEndpointTarget(splitSeatTarget(reg, t).target)) {
      throw new TermbusError(`ask does not support endpoints (${t}) — use \`termbus send ${t} "…"\`; the program answers when and how it chooses`, 2)
    }
  }
  // the same ask, run on the seat the target lives on
  const askRemote = (machine: string, target: string, prompt: string): Promise<RunResult> =>
    remoteAsk(reg!, machine, target, prompt, {
      timeout: values.timeout,
      mailbox: values.mailbox,
      plain: values.plain,
      onPermission: values['on-permission'],
      mode: opts.mode,
      selfLabel: panes.find((p) => p.isSelf)?.label,
      kind: senderKind,
      timeoutMs,
    })

  if (values.batch) {
    let map: Record<string, string>
    try {
      map = JSON.parse(values.batch) as Record<string, string>
    } catch {
      throw new TermbusError('--batch expects a JSON object of {"target": "prompt"}')
    }
    const results = await Promise.all(
      Object.entries(map).map(async ([name, prompt]) => {
        try {
          noEndpoint(name)
          const seat = splitSeatTarget(reg, name)
          if (reg && seat.machine) {
            const res = await askRemote(seat.machine, seat.target, prompt)
            if (res.code === 0 || res.code === 5 || (res.code === 1 && /^\[exit \d+\]/m.test(res.stderr))) {
              return { name, output: res.stdout.replace(/\n$/, ''), ...(res.code === 5 ? { status: 'awaiting-input' } : {}) }
            }
            return { name, error: res.stderr.trim() || `exit ${res.code}` }
          }
          const r = await askPane(deps, panes, name, prompt, opts)
          return { name, output: r.response, exitCode: r.exitCode, status: r.status }
        } catch (err) {
          return { name, error: err instanceof Error ? err.message : String(err) }
        }
      }),
    )
    console.log(JSON.stringify(results, null, 2))
    return
  }

  const [target, ...promptParts] = positionals
  const prompt = promptParts.join(' ')
  if (!target || !prompt) {
    throw new TermbusError('usage: termbus ask <target> <prompt> [--timeout S] [--mailbox] [--queue] [--wait] [--force] | termbus ask --batch <json>')
  }
  noEndpoint(target)
  const seat = splitSeatTarget(reg, target)
  if (reg && seat.machine) {
    relay(await askRemote(seat.machine, seat.target, prompt))
    return
  }
  const res = await askPane(deps, panes, target, prompt, opts)
  if (res.status === 'awaiting-input') {
    const pane = resolveTarget(panes, target)
    console.log(res.screen)
    console.error(
      `[awaiting-input] ${pane.label} stopped at a prompt (screen above). ` +
        `Approve: \`termbus send ${pane.label} --raw '\\r'\` · reject: \`termbus send ${pane.label} --raw '\\e'\` · ` +
        `then re-check with \`termbus check ${pane.label}\`. Or re-run ask with --on-permission approve.`,
    )
    process.exitCode = 5
    return
  }
  console.log(res.response)
  if (res.kind === 'shell' && res.exitCode !== 0) {
    console.error(`[exit ${res.exitCode}]`)
    process.exitCode = 1
  }
}

/** `termbus ask` on another seat, with this pane as the sender. */
export async function remoteAsk(
  reg: Registry,
  machine: string,
  target: string,
  prompt: string,
  o: {
    timeout?: string
    mailbox?: boolean
    plain?: boolean
    onPermission?: string
    mode: DeliveryMode
    selfLabel: string | undefined
    kind: Sender['kind']
    timeoutMs: number
  },
): Promise<RunResult> {
  const flags = [
    ...modeArgs(o.mode),
    ...(o.timeout ? ['--timeout', o.timeout] : []),
    ...(o.mailbox ? ['--mailbox'] : []),
    ...(o.onPermission ? ['--on-permission', o.onPermission] : []),
    ...(o.plain ? ['--plain'] : senderArgs(reg, o.selfLabel, o.kind)),
  ]
  // the ask's own budget, a --wait before it, and the network on top
  const budget = o.timeoutMs * (o.mode === 'wait' ? 2 : 1) + 30_000
  return explainOldRemote(machine, await runTermbus(remoteContext(reg), machine, forwardArgv('ask', flags, [target, prompt]), { timeoutMs: budget }))
}
