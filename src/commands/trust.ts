import { parseArgs } from 'node:util'
import { TermbusError } from '../core/errors.js'
import { setClaudeTrust, setCodexTrust } from '../core/trust.js'

/**
 * Internal (called over SSH by `move` / `restore --on`): mark the moved
 * sessions' folders trusted here, because the user trusted them on the Mac
 * they came from. Never called for a folder the source did not trust.
 */
export async function cmdTrust(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      claude: { type: 'string', multiple: true },
      codex: { type: 'string', multiple: true },
      json: { type: 'boolean' },
    },
  })
  const dirs = [...(values.claude ?? []), ...(values.codex ?? [])]
  if (dirs.length === 0) throw new TermbusError('usage: termbus trust --claude <dir> [--codex <dir>] (internal: used by move)')
  if (dirs.some((d) => !d.startsWith('/'))) throw new TermbusError('trust: folders must be absolute paths')
  const result = {
    claude: Object.fromEntries((values.claude ?? []).map((d) => [d, setClaudeTrust(d)])),
    codex: Object.fromEntries((values.codex ?? []).map((d) => [d, setCodexTrust(d)])),
  }
  if (values.json) console.log(JSON.stringify(result))
  else for (const [kind, m] of Object.entries(result)) for (const [d, r] of Object.entries(m)) console.log(`${kind} ${r}: ${d}`)
}
