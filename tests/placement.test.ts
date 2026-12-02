import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Registry } from '../src/core/machines.js'
import {
  describePlacement,
  extractPlacement,
  normalizePlacement,
  onTargetMachine,
  placementArgs,
  placementOrDefault,
  resolvePlacement,
} from '../src/core/placement.js'
import { setRunnerForTests } from '../src/core/seats.js'
import type { Backend, Pane } from '../src/core/types.js'
import { openPlaced, targetPlacement } from '../src/commands/move.js'
import { cmdRestore } from '../src/commands/restore.js'

const reg: Registry = {
  v: 1,
  self: { name: 'laptop', seat: 'me@laptop' },
  machines: { mini: { ssh: 'a@mini', home: '/Users/a', bin: ['/n', '/c.js'] }, studio: { ssh: 's@studio', home: '/Users/s' } },
}

const p = (w: number, t: number, n: number, id = `ID-${w}${t}${n}`): Pane => ({
  id,
  label: `w${w}.t${t}.p${n}`,
  title: `pane ${w}.${t}.${n}`,
  tty: `/dev/ttys0${w}${t}${n}`,
  isSelf: false,
  windowIndex: w,
  tabIndex: t,
  paneIndex: n,
})
const panes = [p(1, 1, 1), p(1, 2, 1), p(2, 1, 1), p(2, 3, 1), { ...p(0, 0, 0, 'bot:aaron'), label: 'bot:aaron' }]

describe('the flags', () => {
  it('window is the default; config openIn=tab changes it; flags win', () => {
    expect(placementOrDefault(null, {})).toEqual({ kind: 'window' })
    expect(placementOrDefault(null, { openIn: 'tab' })).toEqual({ kind: 'tab' })
    expect(placementOrDefault({ kind: 'window' }, { openIn: 'tab' })).toEqual({ kind: 'window' })
  })

  it('--tab takes a window only when it looks like one and the positionals still fit', () => {
    expect(extractPlacement(['w1.t2.p1', 'mini', '--tab'], { required: 2 })).toEqual({ rest: ['w1.t2.p1', 'mini'], placement: { kind: 'tab' } })
    expect(extractPlacement(['w1.t2.p1', 'mini', '--tab', '2'], { required: 2 })).toEqual({ rest: ['w1.t2.p1', 'mini'], placement: { kind: 'tab', window: '2' } })
    expect(extractPlacement(['w1.t2.p1', 'mini', '--tab', 'mini:w1.t3.p1'], { required: 2 }).placement).toEqual({ kind: 'tab', window: 'mini:w1.t3.p1' })
    // here the word is the pane to move, not a window
    expect(extractPlacement(['--tab', 'w1.t2.p1', 'mini'], { required: 2 })).toEqual({ rest: ['w1.t2.p1', 'mini'], placement: { kind: 'tab' } })
    expect(extractPlacement(['--tab=w2', 'w1.t2.p1', 'mini'], { required: 2 }).placement).toEqual({ kind: 'tab', window: 'w2' })
  })

  it('--split <pane> [--horizontal]; --window; mistakes refused', () => {
    expect(extractPlacement(['x', 'mini', '--split', 'w1.t3.p1', '--horizontal'], { required: 2 }).placement).toEqual({ kind: 'split', pane: 'w1.t3.p1', horizontal: true })
    expect(extractPlacement(['x', 'mini', '--split', 'w1.t3.p1'], { required: 2 }).placement).toEqual({ kind: 'split', pane: 'w1.t3.p1', horizontal: false })
    expect(extractPlacement(['x', 'mini', '--window'], { required: 2 }).placement).toEqual({ kind: 'window' })
    expect(() => extractPlacement(['--tab', '--split', 'w1'], { required: 0 })).toThrow(/pick one/)
    expect(() => extractPlacement(['--horizontal'], { required: 0 })).toThrow(/goes with --split/)
    expect(() => extractPlacement(['--split'], { required: 0 })).toThrow(/needs the pane/)
  })

  it('values of the command’s own flags are not counted as positionals', () => {
    expect(extractPlacement(['--on', 'mini', '--tab', '1'], { required: 0, valued: ['--on'] })).toEqual({ rest: ['--on', 'mini'], placement: { kind: 'tab', window: '1' } })
  })
})

describe('names belong to the Mac the session opens on', () => {
  it('accepts plain and target-prefixed labels; refuses another Mac’s', () => {
    expect(onTargetMachine('w1.t2.p1', reg, 'mini')).toBe('w1.t2.p1')
    expect(onTargetMachine('mini:w1.t2.p1', reg, 'mini')).toBe('w1.t2.p1')
    expect(() => onTargetMachine('studio:w1.t2.p1', reg, 'mini')).toThrow(/studio:w1\.t2\.p1 is on studio, but the session opens on mini/)
    expect(() => onTargetMachine('laptop:w1.t2.p1', reg, 'mini')).toThrow(/is on laptop, but the session opens on mini/)
    // this Mac (local restore / open-agent)
    expect(onTargetMachine('laptop:w1.t2.p1', reg, null)).toBe('w1.t2.p1')
    expect(() => onTargetMachine('mini:w1.t2.p1', reg, null)).toThrow(/is on mini, but the session opens on laptop/)
    expect(normalizePlacement({ kind: 'split', pane: 'mini:w2.t3.p1', horizontal: false }, reg, 'mini')).toEqual({ kind: 'split', pane: 'w2.t3.p1', horizontal: false })
  })
})

describe('against the target’s panes', () => {
  it('tab: the front window by default, a number, or the window holding a pane', () => {
    expect(resolvePlacement(panes, { kind: 'tab' }, 'mini')).toEqual({ kind: 'tab', nearId: 'ID-111', windowIndex: 1 })
    expect(resolvePlacement(panes, { kind: 'tab', window: '2' }, 'mini')).toEqual({ kind: 'tab', nearId: 'ID-211', windowIndex: 2 })
    expect(resolvePlacement(panes, { kind: 'tab', window: 'w2' }, 'mini')).toMatchObject({ windowIndex: 2 })
    expect(resolvePlacement(panes, { kind: 'tab', window: 'w2.t3.p1' }, 'mini')).toMatchObject({ windowIndex: 2 })
    expect(resolvePlacement([], { kind: 'tab' }, 'mini')).toEqual({ kind: 'tab-no-window' })
  })
  it('split: that pane, beside it by default', () => {
    expect(resolvePlacement(panes, { kind: 'split', pane: 'w2.t3.p1', horizontal: false }, 'mini')).toEqual({ kind: 'split', paneId: 'ID-231', label: 'w2.t3.p1', horizontal: false })
  })
  it('a window or pane that is not there is refused; endpoints are not panes', () => {
    expect(() => resolvePlacement(panes, { kind: 'tab', window: '7' }, 'mini')).toThrow(/there is no window 7 on mini/)
    expect(() => resolvePlacement(panes, { kind: 'split', pane: 'w9.t9.p9', horizontal: false }, 'mini')).toThrow(/there is no pane "w9\.t9\.p9" on mini/)
    expect(() => resolvePlacement(panes, { kind: 'split', pane: 'bot:aaron', horizontal: false }, 'mini')).toThrow(/no pane "bot:aaron"/)
  })
  it('dry-run wording and the flags open-agent gets', () => {
    expect(describePlacement({ kind: 'window' }, 'mini')).toBe('in a new window on mini')
    expect(describePlacement({ kind: 'tab', nearId: 'X', windowIndex: 1 }, 'laptop')).toBe('in a new tab of window 1 on laptop')
    expect(describePlacement({ kind: 'split', paneId: 'X', label: 'w1.t3.p1', horizontal: false }, 'laptop')).toBe('in a split of laptop:w1.t3.p1 (beside it)')
    expect(describePlacement({ kind: 'split', paneId: 'X', label: 'w1.t3.p1', horizontal: true }, 'mini')).toBe('in a split of mini:w1.t3.p1 (below it)')
    expect(describePlacement({ kind: 'tab-no-window' }, 'mini')).toMatch(/new window on mini \(no window is open there/)
    expect(placementArgs({ kind: 'tab', nearId: 'ID-211', windowIndex: 2 })).toEqual(['--tab=ID-211'])
    expect(placementArgs({ kind: 'split', paneId: 'ID-231', label: 'w2.t3.p1', horizontal: true })).toEqual(['--split', 'ID-231', '--horizontal'])
    expect(placementArgs({ kind: 'window' })).toEqual([])
  })
})

describe('checked on the other Mac before anything is copied', () => {
  afterEach(() => {
    setRunnerForTests(null)
    process.env.TERMBUS_CONFIG_FILE = '/nonexistent/termbus-tests/config.json'
  })
  const remotePanes = JSON.stringify(panes.map((x) => ({ ...x, occupant: 'claude', marked: false, state: 'idle' })))

  it('reads that Mac’s panes through the same remote list path, and resolves there', async () => {
    const calls: string[] = []
    setRunnerForTests(async (_f, args) => {
      calls.push(args[args.length - 1])
      return { code: 0, stdout: remotePanes, stderr: '' }
    })
    expect(await targetPlacement(reg, 'mini', { kind: 'split', pane: 'mini:w2.t3.p1', horizontal: false })).toMatchObject({ kind: 'split', paneId: 'ID-231' })
    expect(calls[0]).toMatch(/\/n \/c\.js list --here --json$/)
    await expect(targetPlacement(reg, 'mini', { kind: 'tab', window: 'w5' })).rejects.toThrow(/no window 5 on mini/)
    await expect(targetPlacement(reg, 'mini', { kind: 'tab', window: 'studio:w1' })).rejects.toThrow(/is on studio/)
  })

  it('the default (a window) asks nothing; config openIn=tab places a tab in the front window', async () => {
    const calls: string[] = []
    setRunnerForTests(async (_f, args) => (calls.push(args.join(' ')), { code: 0, stdout: remotePanes, stderr: '' }))
    expect(await targetPlacement(reg, 'mini', null)).toEqual({ kind: 'window' })
    expect(calls).toEqual([])
    const f = join(mkdtempSync(join(tmpdir(), 'tbp-')), 'config.json')
    writeFileSync(f, JSON.stringify({ openIn: 'tab' }))
    process.env.TERMBUS_CONFIG_FILE = f
    expect(await targetPlacement(reg, 'mini', null)).toEqual({ kind: 'tab', nearId: 'ID-111', windowIndex: 1 })
  })
})

describe('opening', () => {
  it('a window, a tab next to a pane of that window, or a split (stacked for --horizontal)', async () => {
    const log: string[] = []
    const b = {
      name: 'fake',
      createWindow: async (o?: { command?: string }) => (log.push(`window ${o?.command}`), 'W'),
      createTab: async (near: string, o?: { command?: string }) => (log.push(`tab ${near} ${o?.command}`), 'T'),
      splitPane: async (id: string, o?: { command?: string; stacked?: boolean }) => (log.push(`split ${id} ${o?.stacked} ${o?.command}`), 'S'),
    } as unknown as Backend
    expect(await openPlaced(b, { kind: 'window' }, { command: '/l.sh' })).toBe('W')
    expect(await openPlaced(b, { kind: 'tab-no-window' }, { command: '/l.sh' })).toBe('W')
    expect(await openPlaced(b, { kind: 'tab', nearId: 'ID-211', windowIndex: 2 }, { command: '/l.sh' })).toBe('T')
    expect(await openPlaced(b, { kind: 'split', paneId: 'ID-231', label: 'w2.t3.p1', horizontal: true }, { command: '/l.sh' })).toBe('S')
    expect(log).toEqual(['window /l.sh', 'window /l.sh', 'tab ID-211 /l.sh', 'split ID-231 true /l.sh'])
  })

  it('restore refuses --split (a snapshot has several sessions)', async () => {
    await expect(cmdRestore(['--split', 'w1.t1.p1'])).rejects.toThrow(/--split opens one session/)
  })
})
