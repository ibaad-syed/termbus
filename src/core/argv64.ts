import { TermbusError } from './errors.js'

/**
 * `--argv64 <base64url JSON {argv, env}>`: how a Mac calls termbus on a
 * Windows seat. sshd runs commands there through cmd.exe, which reads `&`,
 * `|`, `%` and quotes its own way; base64url text passes through untouched.
 */
export function decodeArgv64(args: string[], env: Record<string, string | undefined> = process.env): string[] {
  if (args[0] !== '--argv64') return args
  const j = JSON.parse(Buffer.from(args[1] ?? '', 'base64url').toString('utf8')) as { argv?: unknown; env?: Record<string, unknown> }
  if (!Array.isArray(j.argv) || !j.argv.every((a) => typeof a === 'string')) throw new TermbusError('--argv64: not a termbus command line')
  for (const [k, v] of Object.entries(j.env ?? {})) if (/^TERMBUS_[A-Z0-9_]+$/.test(k) && typeof v === 'string') env[k] = v
  return j.argv as string[]
}

/** The `--argv64` pair for `argv` (and TERMBUS_* variables to set there). */
export function encodeArgv64(argv: string[], env: Record<string, string> = {}): string[] {
  return ['--argv64', Buffer.from(JSON.stringify({ argv, env }), 'utf8').toString('base64url')]
}
