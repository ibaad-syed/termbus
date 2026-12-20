import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { asciiJson, HelperLostError, HelperScriptError, HelperUnavailableError, OsaHelper, stderrFor } from '../src/backends/osa-helper.js'

/** A stand-in helper process: `answer` decides each reply (or none). */
function fakeChild(opts: { ready?: boolean; answer?: (req: { id: number; script: string; args: string[] }) => object | null } = {}) {
  const ee = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const requests: Array<{ id: number; script: string; args: string[] }> = []
  let killed = false
  Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      if (killed) return true
      killed = true
      setImmediate(() => ee.emit('exit', null, 'SIGKILL'))
      return true
    },
    ref: () => {},
    unref: () => {},
  })
  let buf = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (c: string) => {
    buf += c
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
      requests.push(req)
      const r = (opts.answer ?? ((q) => ({ id: q.id, ok: true, out: `out:${q.args.join(',')}` })))(req)
      if (r) setImmediate(() => stdout.write(JSON.stringify(r) + '\n'))
    }
  })
  if (opts.ready !== false) setImmediate(() => stdout.write('{"ready":true}\n'))
  return { child: ee as unknown as ChildProcessWithoutNullStreams, requests, isKilled: () => killed }
}

const helpers: OsaHelper[] = []
afterEach(() => helpers.splice(0).forEach((h) => h.close()))

describe('OsaHelper', () => {
  it('runs every call through one process, in order', async () => {
    const kids: ReturnType<typeof fakeChild>[] = []
    const h = new OsaHelper(() => (kids.push(fakeChild()), kids[kids.length - 1].child))
    helpers.push(h)
    const outs = await Promise.all([h.run('S', ['a']), h.run('S', ['b']), h.run('T', ['c', 'd'])])
    expect(outs).toEqual(['out:a', 'out:b', 'out:c,d'])
    expect(h.starts).toBe(1)
    expect(kids[0].requests.map((r) => r.args)).toEqual([['a'], ['b'], ['c', 'd']])
  })

  it('reports a script error as osascript would print it', async () => {
    const h = new OsaHelper(() => fakeChild({ answer: (q) => ({ id: q.id, ok: false, phase: 'run', msg: 'iTerm2 got an error: Invalid index.', num: -1719 }) }).child)
    helpers.push(h)
    const err = await h.run('S', []).catch((e) => e)
    expect(err).toBeInstanceOf(HelperScriptError)
    expect(err.stderr).toBe('execution error: iTerm2 got an error: Invalid index. (-1719)')
  })

  it('at a deadline, fails that call only, and the next call gets a new helper', async () => {
    let n = 0
    const kids: ReturnType<typeof fakeChild>[] = []
    const h = new OsaHelper(() => {
      const first = n++ === 0
      kids.push(fakeChild({ answer: (q) => (first ? null : { id: q.id, ok: true, out: 'fresh' }) }))
      return kids[kids.length - 1].child
    })
    helpers.push(h)
    const stuck = h.run('S', ['x'], 50).catch((e) => e)
    const next = h.run('S', ['y'], 2000)
    const err = await stuck
    expect(err).toBeInstanceOf(HelperLostError)
    expect(err.timedOut).toBe(true)
    expect(kids[0].isKilled()).toBe(true)
    // the old helper's late exit must not touch the call now running on the new one
    expect(await next).toBe('fresh')
    expect(h.starts).toBe(2)
    expect(kids[0].requests.map((r) => r.args)).toEqual([['x']]) // never replayed
  })

  it('a helper that dies mid-call fails that call, never replays it', async () => {
    let n = 0
    const kids: ReturnType<typeof fakeChild>[] = []
    const h = new OsaHelper(() => {
      const first = n++ === 0
      const k = fakeChild({ answer: (q) => (first ? (setImmediate(() => k.child.kill()), null) : { id: q.id, ok: true, out: 'ok' }) })
      kids.push(k)
      return k.child
    })
    helpers.push(h)
    const err = await h.run('WRITE', ['p', 'hello']).catch((e) => e)
    expect(err).toBeInstanceOf(HelperLostError)
    expect(err.timedOut).toBe(false)
    expect(await h.run('READ', ['p'])).toBe('ok')
    expect(kids.flatMap((k) => k.requests).filter((r) => r.script === 'WRITE')).toHaveLength(1)
  })

  it('says it is unavailable when it cannot start, and turns off after 3 tries', async () => {
    const h = new OsaHelper(() => {
      const k = fakeChild({ ready: false })
      setImmediate(() => k.child.emit('exit', 1, null))
      return k.child
    })
    helpers.push(h)
    for (let i = 0; i < 3; i++) expect(await h.run('S', []).catch((e) => e)).toBeInstanceOf(HelperUnavailableError)
    expect(h.disabled).toBe(true)
    expect(await h.run('S', []).catch((e) => e)).toBeInstanceOf(HelperUnavailableError)
    expect(h.starts).toBe(3)
  })
})

describe('wire format', () => {
  it('escapes every non-ASCII character (a chunk may end mid-character)', () => {
    const s = asciiJson({ t: 'héllo ✓ 😀\u001f' })
    expect(/^[\x00-\x7e]*$/.test(s)).toBe(true)
    expect(JSON.parse(s)).toEqual({ t: 'héllo ✓ 😀\u001f' })
  })
  it('formats compile errors as syntax errors', () => {
    expect(stderrFor({ phase: 'compile', msg: 'Expected end of line.', num: -2741 })).toBe('syntax error: Expected end of line. (-2741)')
  })
})

describe('OsaHelper recycling', () => {
  it('retires a helper after its call budget, between calls', async () => {
    const kids: ReturnType<typeof fakeChild>[] = []
    const h = new OsaHelper(() => (kids.push(fakeChild()), kids[kids.length - 1].child), 2)
    helpers.push(h)
    const outs = await Promise.all([1, 2, 3, 4, 5].map((i) => h.run('S', [String(i)])))
    expect(outs).toEqual(['out:1', 'out:2', 'out:3', 'out:4', 'out:5'])
    expect(h.starts).toBe(3)
    expect(kids.map((k) => k.requests.length)).toEqual([2, 2, 1])
  })
})
