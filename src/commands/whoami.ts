import { detectBackend } from '../backends/detect.js'
import { occupantForPane } from '../core/occupant.js'
import { seatRegistry } from '../core/seats.js'

export async function cmdWhoami(): Promise<void> {
  const backend = detectBackend()
  const panes = await backend.listPanes()
  const self = panes.find((p) => p.isSelf)
  if (!self) {
    console.log('not identifiable (ITERM_SESSION_ID unset?) — run inside an iTerm2 pane')
    return
  }
  const occ = await occupantForPane(self)
  const reg = seatRegistry()
  const seat = reg ? { seat: reg.self.seat, seatName: reg.self.name, target: `${reg.self.name}:${self.label}` } : {}
  console.log(JSON.stringify({ ...self, occupant: occ.kind, backend: backend.name, ...seat }, null, 2))
}
