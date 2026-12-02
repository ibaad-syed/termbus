import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { packageRoot } from '../commands/install-skill.js'
import { callService, serviceSocketPath } from './protocol.js'

export function cliVersion(): string {
  return (JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version
}

/**
 * One line when the running termbus service is another version than this CLI
 * (an update that reached only one of them), else null. Quick: a service that
 * does not answer at once is not reported here.
 */
export async function serviceVersionMismatch(cli = cliVersion(), path = serviceSocketPath()): Promise<string | null> {
  const r = (await callService(path, 'ping', {}, { connectMs: 300, replyMs: 1500 }).catch(() => null)) as { version?: string; pid?: number } | null
  if (!r?.version || r.version === cli) return null
  return (
    `the termbus service on this Mac runs ${r.version}, this command is ${cli} — the update reached only one of them; ` +
    'run `termbus update` (it updates the one the service uses too)'
  )
}
