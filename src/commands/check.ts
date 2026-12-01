import { parseArgs } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import { splitSeatTarget } from '../core/machines.js'
import { relay, runTermbus } from '../core/remote.js'
import { resolveTarget } from '../core/resolve.js'
import { explainOldRemote, forwardArgv, remoteContext, seatRegistry } from '../core/seats.js'

export async function cmdCheck(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { lines: { type: 'string' } },
    allowPositionals: true,
  })
  const target = positionals[0]
  if (!target) throw new Error('usage: termbus check <target> [--lines N]')
  const reg = seatRegistry()
  const seat = splitSeatTarget(reg, target)
  if (reg && seat.machine) {
    const flags = values.lines ? ['--lines', values.lines] : []
    relay(explainOldRemote(seat.machine, await runTermbus(remoteContext(reg), seat.machine, forwardArgv('check', flags, [seat.target]))))
    return
  }
  const backend = detectBackend()
  const pane = resolveTarget(await backend.listPanes(), seat.target)
  let screen = await backend.readScreen(pane.id)
  screen = screen.replace(/\s+$/, '')
  if (values.lines) {
    const n = Number(values.lines)
    screen = screen.split('\n').slice(-n).join('\n')
  }
  console.log(screen)
}
