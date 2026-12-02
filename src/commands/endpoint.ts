import { parseArgs } from 'node:util'
import {
  ENDPOINT_PREFIX,
  endpointNameClash,
  loadEndpoints,
  shellWords,
  updateEndpoints,
  type Endpoint,
} from '../core/endpoints.js'
import { TermbusError } from '../core/errors.js'
import { deriveSeatId, otherSeats } from '../core/machines.js'
import { loadOrg } from '../core/org.js'
import { relay, runTermbus } from '../core/remote.js'
import { explainOldRemote, forwardArgv, remoteContext, seatRegistry } from '../core/seats.js'

const USAGE = `usage: termbus endpoint <command>
  add <name> --exec "<command>" [--on <machine>] [--description "…"]
                     a program agents can message as bot:<name> (registered on the Mac it runs on)
  list [--json]      endpoints on this Mac (termbus list shows every Mac's)
  remove <name> [--on <machine>]
Sending: termbus send bot:<name> "text" (another Mac's: <machine>:bot:<name>). The command runs on
its Mac with the message on stdin and TERMBUS_FROM, TERMBUS_KIND, TERMBUS_ID, TERMBUS_ENVELOPE set;
exit 0 = taken, its stdout is the result. 30 s limit. Endpoints never join @all.`

export async function cmdEndpoint(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      exec: { type: 'string' },
      on: { type: 'string' },
      description: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
  const [sub, rawName] = positionals
  if (!sub || values.help || sub === 'help') {
    console.log(USAGE)
    return
  }
  const name = rawName?.replace(/^bot:/i, '').toLowerCase()
  const reg = seatRegistry()

  // registered on the Mac the program runs on: --on another seat forwards it there
  if ((sub === 'add' || sub === 'remove' || sub === 'rm') && values.on) {
    const on = values.on.toLowerCase()
    if (!reg || (on !== reg.self.name && !reg.machines[on])) throw new TermbusError(`no machine "${values.on}" — see \`termbus machine list\``)
    if (on !== reg.self.name) {
      const flags = [
        ...(values.exec !== undefined ? ['--exec', values.exec] : []),
        ...(values.description !== undefined ? ['--description', values.description] : []),
      ]
      relay(explainOldRemote(on, await runTermbus(remoteContext(reg), on, forwardArgv('endpoint', flags, [sub, name ?? '']))))
      return
    }
  }

  switch (sub) {
    case 'add': {
      if (!name || !values.exec) throw new TermbusError(USAGE)
      const clash = endpointNameClash(name, { departments: loadOrg().departments.map((d) => d.name), seats: [...otherSeats(reg), ...(reg ? [reg.self.name] : [])] })
      if (clash) throw new TermbusError(`cannot add endpoint ${ENDPOINT_PREFIX}${name}: ${clash}`)
      const exec = shellWords(values.exec)
      if (exec.length === 0) throw new TermbusError('--exec is empty')
      const entry: Endpoint = {
        name,
        seat: reg?.self.seat ?? deriveSeatId(),
        exec,
        ...(values.description ? { description: values.description } : {}),
      }
      let replaced = false
      updateEndpoints((list) => {
        replaced = list.some((e) => e.name === name)
        return [...list.filter((e) => e.name !== name), entry]
      })
      console.log(`${replaced ? 'updated' : 'added'} endpoint ${ENDPOINT_PREFIX}${name} → ${exec.join(' ')}${reg ? ` (on ${reg.self.name}; from other Macs: ${reg.self.name}:${ENDPOINT_PREFIX}${name})` : ''}`)
      return
    }
    case 'remove':
    case 'rm': {
      if (!name) throw new TermbusError(USAGE)
      let found = false
      updateEndpoints((list) => {
        found = list.some((e) => e.name === name)
        return list.filter((e) => e.name !== name)
      })
      if (!found) throw new TermbusError(`no endpoint ${ENDPOINT_PREFIX}${name} on this Mac`, 2)
      console.log(`removed endpoint ${ENDPOINT_PREFIX}${name}`)
      return
    }
    case 'list':
    case 'ls': {
      const list = loadEndpoints()
      if (values.json) {
        console.log(JSON.stringify(list, null, 2))
        return
      }
      if (list.length === 0) {
        console.log('no endpoints on this Mac — termbus endpoint add <name> --exec "<command>"')
        return
      }
      const w = Math.max(8, ...list.map((e) => e.name.length + ENDPOINT_PREFIX.length))
      console.log(`${'TARGET'.padEnd(w)} COMMAND${' '.repeat(33)} DESCRIPTION`)
      for (const e of list) console.log(`${`${ENDPOINT_PREFIX}${e.name}`.padEnd(w)} ${e.exec.join(' ').padEnd(40)} ${e.description ?? ''}`)
      return
    }
    default:
      throw new TermbusError(`unknown endpoint command "${sub}"\n${USAGE}`)
  }
}
