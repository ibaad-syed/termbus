import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  defaultSelfName,
  deriveSeatId,
  emptyRegistry,
  loadRegistry,
  splitGroupSeats,
  splitSeatTarget,
  updateRegistry,
  validForwardedSender,
  validSeatName,
  type Registry,
} from '../src/core/machines.js'

const reg: Registry = {
  v: 1,
  self: { name: 'laptop', seat: 'ibrahim@ibrahims-macbook-pro' },
  machines: { mini: { ssh: 'aaronclaw@aarons-mac-mini-1', home: '/Users/aaronclaw', seat: 'aaronclaw@aarons-mac-mini' } },
}

describe('seat identity', () => {
  it('derives user@host, two users on one Mac are two seats', () => {
    expect(deriveSeatId('aaronclaw', 'Aarons-Mac-mini.local')).toBe('aaronclaw@aarons-mac-mini')
    expect(deriveSeatId('Bob', 'Aarons-Mac-mini.local')).not.toBe(deriveSeatId('aaronclaw', 'Aarons-Mac-mini.local'))
  })
  it('picks a short default name', () => {
    expect(defaultSelfName('Aarons-Mac-mini.local')).toBe('mini')
    expect(defaultSelfName('Ibrahims-MacBook-Pro.local')).toBe('macbook-pro')
    expect(defaultSelfName('studio-7')).toBe('studio-7')
  })
  it('validates names', () => {
    expect(validSeatName('mini')).toBe(true)
    for (const bad of ['hq', 'conductor', 'self', 'Mini', '1mac', 'a b', '']) expect(validSeatName(bad)).toBe(false)
  })
})

describe('registry file', () => {
  it('missing file = one-seat install (null)', () => {
    expect(loadRegistry('/nonexistent/x/machines.json')).toBeNull()
  })
  it('fills self in memory when absent, drops malformed machines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-reg-'))
    const f = join(dir, 'machines.json')
    writeFileSync(f, JSON.stringify({ machines: { mini: { ssh: 'm', home: '/Users/m' }, 'Bad Name': { ssh: 'x', home: '/' }, nohome: { ssh: 'x' } } }))
    const r = loadRegistry(f)!
    expect(Object.keys(r.machines)).toEqual(['mini'])
    expect(r.self.seat).toMatch(/@/)
    // not written until the registry changes
    expect(JSON.parse(readFileSync(f, 'utf8')).self).toBeUndefined()
  })
  it('updates under a lock and round-trips', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'tb-reg-')), 'machines.json')
    updateRegistry((r) => ({ ...r, machines: { ...r.machines, mini: reg.machines.mini } }), f)
    expect(loadRegistry(f)!.machines.mini.ssh).toBe('aaronclaw@aarons-mac-mini-1')
  })
  it('corrupt file is an error, not a silent one-seat install', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'tb-reg-')), 'machines.json')
    writeFileSync(f, '{nope')
    expect(() => loadRegistry(f)).toThrow(/not valid JSON/)
  })
})

describe('splitSeatTarget', () => {
  it('without a registry every target is local and unchanged', () => {
    for (const t of ['w1.t2.p1', 'mini:w1.t1.p1', 'Claude: fix bug', 'self'])
      expect(splitSeatTarget(null, t)).toEqual({ machine: null, target: t })
  })
  it('routes registered prefixes, strips our own, leaves other colons alone', () => {
    expect(splitSeatTarget(reg, 'mini:w1.t2.p1')).toEqual({ machine: 'mini', target: 'w1.t2.p1' })
    expect(splitSeatTarget(reg, 'MINI:dev server')).toEqual({ machine: 'mini', target: 'dev server' })
    expect(splitSeatTarget(reg, 'aaronclaw@aarons-mac-mini:w1.t1.p1')).toEqual({ machine: 'mini', target: 'w1.t1.p1' })
    expect(splitSeatTarget(reg, 'laptop:w1.t1.p1')).toEqual({ machine: null, target: 'w1.t1.p1' })
    expect(splitSeatTarget(reg, 'Claude: fix bug')).toEqual({ machine: null, target: 'Claude: fix bug' })
    expect(splitSeatTarget(reg, 'w1.t1.p1')).toEqual({ machine: null, target: 'w1.t1.p1' })
  })
})

describe('splitGroupSeats', () => {
  it('keeps purely local specs unchanged', () => {
    expect([...splitGroupSeats(reg, '@api')]).toEqual([[null, '@api']])
    expect([...splitGroupSeats(null, '@all@mini')]).toEqual([[null, '@all@mini']])
  })
  it('splits groups and panes by seat', () => {
    expect([...splitGroupSeats(reg, '@all@mini')]).toEqual([['mini', '@all']])
    expect([...splitGroupSeats(reg, 'w1.t1.p1,mini:w1.t2.p1,@api@mini,@web@laptop')]).toEqual([
      [null, 'w1.t1.p1,@web'],
      ['mini', 'w1.t2.p1,@api'],
    ])
    expect([...splitGroupSeats(reg, '@all@*')]).toEqual([
      [null, '@all'],
      ['mini', '@all'],
    ])
  })
  it('refuses an unknown seat suffix', () => {
    expect(() => splitGroupSeats(reg, '@all@nowhere')).toThrow(/no machine "nowhere"/)
  })
})

describe('forwarded sender', () => {
  it('accepts seat:label, never hq/conductor', () => {
    expect(validForwardedSender('laptop:w1.t6.p1')).toBe(true)
    expect(validForwardedSender('laptop:external')).toBe(true)
    for (const bad of ['hq', 'conductor', 'w1.t1.p1', 'hq:w1.t1.p1', 'laptop:w1.t1.p1 kind=x', 'laptop:']) expect(validForwardedSender(bad)).toBe(false)
  })
  it('emptyRegistry has no other seats', () => {
    expect(emptyRegistry('a', 'u@h').machines).toEqual({})
  })
})

describe('bridge seat field', async () => {
  const { bridgeSeat } = await import('../src/commands/bridge.js')
  it('names the seat; without a registry, the derived id and no name', () => {
    expect(bridgeSeat(reg)).toEqual({ id: 'ibrahim@ibrahims-macbook-pro', name: 'laptop', user: 'ibrahim', host: 'ibrahims-macbook-pro' })
    const bare = bridgeSeat(null)
    expect(bare.name).toBeNull()
    expect(bare.id).toBe(`${bare.user}@${bare.host}`)
  })
})

describe('snapshots record the seat only when given', async () => {
  const { emptyStore, recordGeneration } = await import('../src/restore/store.js')
  it('no seat key without a registry', () => {
    const s = recordGeneration(emptyStore(), { instance: 'i', agents: [], now: 1 })
    expect(Object.keys(s.generations[0])).not.toContain('seat')
    const t = recordGeneration(emptyStore(), { instance: 'i', agents: [], now: 1, seat: 'a@b' })
    expect(t.generations[0].seat).toBe('a@b')
  })
})
