import { TermbusError } from './errors.js'
import { loadRegistry, seatLabel, validForwardedSender, type Registry } from './machines.js'
import { defaultRunner, type RemoteContext, type RunResult, type Runner } from './remote.js'
import type { Sender, SenderKind } from './envelope.js'
import type { DeliveryMode } from './delivery.js'

/**
 * Glue between the CLI commands and other seats: the registry and runner the
 * commands use (tests swap the runner), forwarded argv, and the sender
 * identity a forwarded message carries.
 */

let runnerOverride: Runner | null = null

/** Tests only: route every external process through a stub. */
export function setRunnerForTests(r: Runner | null): void {
  runnerOverride = r
}

export function activeRunner(): Runner {
  return runnerOverride ?? defaultRunner
}

export function remoteContext(reg: Registry): RemoteContext {
  return { reg, run: activeRunner() }
}

/** The registry, or null for a one-seat install (v0.5 behaviour). */
export function seatRegistry(): Registry | null {
  return loadRegistry()
}

/** `--sender` / `--sender-kind` as received from another seat, validated. */
export function forwardedSender(values: { sender?: string; 'sender-kind'?: string }): Sender | null {
  if (values.sender === undefined) return null
  if (!validForwardedSender(values.sender)) {
    throw new TermbusError(`--sender must look like <seat-name>:<label> (e.g. laptop:w1.t2.p1), got "${values.sender}"`)
  }
  const kind = values['sender-kind'] ?? 'unknown'
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(kind)) throw new TermbusError(`invalid --sender-kind "${kind}"`)
  return { label: values.sender, kind: kind as SenderKind }
}

/** Options every forwardable command accepts (for parseArgs). */
export const SENDER_OPTIONS = {
  sender: { type: 'string' },
  'sender-kind': { type: 'string' },
} as const

/** The flags that tell another seat who is talking. */
export function senderArgs(reg: Registry, selfLabel: string | undefined, kind: SenderKind): string[] {
  return ['--sender', seatLabel(reg, selfLabel ?? 'external'), '--sender-kind', kind]
}

export function modeArgs(mode: DeliveryMode): string[] {
  return mode === 'refuse' ? [] : [`--${mode}`]
}

/** `[cmd, ...flags, '--', ...positionals]`: positionals can never be read as flags there. */
export function forwardArgv(cmd: string, flags: string[], positionals: string[]): string[] {
  return [cmd, ...flags, '--', ...positionals]
}

/** An old termbus on the other seat refuses the new flags: say what to do. */
export function explainOldRemote(machine: string, res: RunResult): RunResult {
  if (res.code !== 0 && /Unknown option '--(sender|here|json)/.test(res.stderr)) {
    return {
      ...res,
      stderr: `termbus on "${machine}" is too old for seats — run \`termbus machine add ${machine} <ssh-target>\` again (it updates it), or \`termbus update\` there\n`,
    }
  }
  return res
}
