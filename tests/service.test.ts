import { mkdtempSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AUTOMATION_WAIT_MESSAGE } from '../src/backends/applescript.js'
import { detectBackend } from '../src/backends/detect.js'
import { SERVICE_DOWN_NOTE, ServiceBackend } from '../src/backends/service.js'
import { TermbusError } from '../src/core/errors.js'
import { keepExisting, plistProgramArguments, RESTART_SERVICES_BY_SIGNAL, stableNodePath } from '../src/core/launchd.js'
import type { Backend, Pane } from '../src/core/types.js'
import { automationThroughService, classifyRemoteFailure, describeAutomation, seatStatusText } from '../src/machine/automation.js'
import { callService, PROTOCOL_VERSION, ServiceTimeoutError, ServiceUnavailableError } from '../src/service/protocol.js'
import { handleRequest, startServiceServer, type ServerDeps } from '../src/service/server.js'

const PANE: Pane = { id: 'S1', label: 'w1.t1.p1', title: 'claude', tty: '/dev/ttys001', isSelf: false, windowIndex: 1, tabIndex: 1, paneIndex: 1 }

function fakeBackend(log: string[], o: { fail?: Error } = {}): Backend {
  const f = async <T>(what: string, v: T): Promise<T> => {
    log.push(what)
    if (o.fail) throw o.fail
    return v
  }
  return {
    name: 'fake',
    listPanes: () => f('listPanes', [PANE]),
    listPanesIfRunning: () => f('listPanesIfRunning', [PANE]),
    readScreen: (id) => f(`readScreen ${id}`, 'screen text'),
    sendText: (id, text, submit) => f(`sendText ${id} ${JSON.stringify(text)} ${submit}`, undefined),
    createWindow: (opts) => f(`createWindow ${opts?.command}`, 'NEW1'),
    createTab: (near) => f(`createTab ${near}`, 'NEW2'),
    splitPane: (id, opts) => f(`splitPane ${id} ${opts?.stacked}`, 'NEW3'),
    paneGeometry: () => f('paneGeometry', new Map([['S1', { cols: 80, rows: 24, windowPx: { w: 800, h: 600 }, profile: 'Default' }]])),
    tabTitles: () => f('tabTitles', [{ windowIndex: 1, tabIndex: 1, title: 'api' }]),
    setTabTitles: (t) => f('setTabTitles', t.map((x) => x.paneId).slice(1)),
  }
}

const closers: Array<() => void> = []
afterEach(() => {
  while (closers.length) closers.pop()!()
})

async function serve(deps: Partial<ServerDeps> & { log?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tbs-'))
  const path = join(dir, 'run', 'agent.sock')
  const log = deps.log ?? []
  const timeouts: number[] = []
  const server = await startServiceServer(path, {
    backend: (t) => (timeouts.push(t), fakeBackend(log)),
    automation: async (waitMs) => ({ status: waitMs > 0 ? 'ok' : 'error' }),
    version: '0.6.2',
    restart: () => log.push('restart'),
    ...deps,
  })
  closers.push(() => server.close())
  return { path, dir, log, timeouts }
}

describe('termbus service socket', () => {
  it('is private: 0700 folder, 0600 socket', async () => {
    const { path, dir } = await serve()
    expect(statSync(join(dir, 'run')).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('carries every backend call a remote seat needs, with the request’s own deadline', async () => {
    const { path, log, timeouts } = await serve()
    const b = new ServiceBackend(path, fakeBackend([], { fail: new Error('fallback must not run') }), null, 8000)
    expect(await b.listPanes()).toEqual([PANE])
    expect(await b.readScreen('S1')).toBe('screen text')
    await b.sendText('S1', 'hi\nthere', true)
    expect(await b.createWindow({ command: '/x/launch.sh' })).toBe('NEW1')
    expect(await b.createTab('S1')).toBe('NEW2')
    expect(await b.splitPane('S1', { stacked: true })).toBe('NEW3')
    expect((await b.paneGeometry())!.get('S1')).toEqual({ cols: 80, rows: 24, windowPx: { w: 800, h: 600 }, profile: 'Default' })
    expect(await b.tabTitles()).toEqual([{ windowIndex: 1, tabIndex: 1, title: 'api' }])
    expect(await b.setTabTitles([{ paneId: 'a', title: 'x' }, { paneId: 'b', title: 'y' }])).toEqual(['b'])
    expect(log).toEqual([
      'listPanes',
      'readScreen S1',
      'sendText S1 "hi\\nthere" true',
      'createWindow /x/launch.sh',
      'createTab S1',
      'splitPane S1 true',
      'paneGeometry',
      'tabTitles',
      'setTabTitles',
    ])
    expect(new Set(timeouts)).toEqual(new Set([8000]))
  })

  it('a service blocked by macOS says the click is for "node" (the service), and list reads it that way', async () => {
    const blocked = new TermbusError(AUTOMATION_WAIT_MESSAGE(8000), 7)
    const { path } = await serve({ backend: () => fakeBackend([], { fail: blocked }) })
    const err = await callService(path, 'listPanes', {}, { timeoutMs: 8000 }).catch((e: TermbusError) => e)
    expect(err).toBeInstanceOf(TermbusError)
    expect((err as TermbusError).exitCode).toBe(7)
    expect((err as TermbusError).message).toMatch(/termbus service on this Mac waited 8s.*"node" wants to control iTerm2.*not SSH/)
    expect(classifyRemoteFailure(`termbus: ${(err as Error).message}`)).toBe('service-waiting')
    expect(seatStatusText('mini', 'service-waiting')).toMatch(/^needs permission \(termbus service\) — on mini's screen/)
  })

  it('denied (-1743) inside the service names the service’s own setting', async () => {
    const { path } = await serve({ backend: () => fakeBackend([], { fail: new TermbusError('macOS blocked automation of iTerm2. Fix: …') }) })
    const err = (await callService(path, 'readScreen', { paneId: 'S1' }).catch((e) => e)) as Error
    expect(err.message).toMatch(/Automation → node → iTerm2/)
    expect(classifyRemoteFailure(err.message)).toBe('service-denied')
  })

  it('refuses another protocol version and unknown requests', async () => {
    const deps = { backend: () => fakeBackend([]), automation: async () => ({ status: 'ok' as const }), version: 'x', restart: () => {} }
    expect(await handleRequest(deps, { v: 99, op: 'ping' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/protocol 1, got 99/) } })
    expect(await handleRequest(deps, { v: PROTOCOL_VERSION, op: 'nope' as never })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown request/) } })
    expect(await handleRequest(deps, { v: PROTOCOL_VERSION, op: 'readScreen', args: { paneId: 5 } })).toMatchObject({ ok: false })
  })

  it('ping and restart', async () => {
    const { path, log } = await serve()
    expect(await callService(path, 'ping')).toMatchObject({ version: '0.6.2', protocol: 1 })
    expect(await callService(path, 'restart')).toEqual({ restarting: true })
    expect(log).toContain('restart')
  })
})

describe('when the service is not there', () => {
  it('falls back to direct osascript and says how to start the service', async () => {
    const log: string[] = []
    const b = new ServiceBackend('/nonexistent/tb/agent.sock', fakeBackend(log), null, 8000)
    expect(await b.readScreen('S1')).toBe('screen text')
    expect(log).toEqual(['readScreen S1'])
    const blocked = new ServiceBackend('/nonexistent/tb/agent.sock', fakeBackend([], { fail: new TermbusError(AUTOMATION_WAIT_MESSAGE(8000), 7) }), null, 8000)
    const err = (await blocked.listPanes().catch((e) => e)) as TermbusError
    expect(err.message.startsWith(SERVICE_DOWN_NOTE)).toBe(true)
    expect(err.exitCode).toBe(7)
    expect(classifyRemoteFailure(err.message)).toBe('service-down')
    expect(seatStatusText('mini', 'service-down')).toBe('termbus service not running on mini — start it there with `termbus snapshot --install` (in a terminal on that Mac)')
  })

  it('a service that takes the request and never answers times out — it is not mistaken for "not running"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tbs-'))
    const path = join(dir, 'hung.sock')
    const hung = createServer(() => {})
    await new Promise<void>((r) => hung.listen(path, r))
    closers.push(() => hung.close())
    await expect(callService(path, 'listPanes', {}, { timeoutMs: 100, replyMs: 200 })).rejects.toBeInstanceOf(ServiceTimeoutError)
    await expect(callService('/nonexistent/x.sock', 'ping')).rejects.toBeInstanceOf(ServiceUnavailableError)
  })

  it('machine automation goes through the service, and says when it had to ask directly', async () => {
    const { path } = await serve()
    expect(await automationThroughService(path, 3000, async () => ({ status: 'denied' }))).toEqual({ status: 'ok', via: 'service' })
    const down = await automationThroughService('/nonexistent/x.sock', 3000, async () => ({ status: 'waiting' }))
    expect(down).toEqual({ status: 'waiting', via: 'ssh', service: 'down' })
    expect(describeAutomation('mini', down)).toMatch(/^termbus service not running on mini — .*Asked directly instead: iTerm2 on mini: still waiting/)
    expect(describeAutomation('mini', { status: 'waiting', via: 'service' })).toMatch(/"node" wants to control iTerm2' \(once; that is the termbus service, not SSH\)/)
  })
})

// detectBackend supports iTerm2 on macOS only (it refuses other platforms)
describe.skipIf(process.platform !== 'darwin')('which backend a command uses (macOS only: iTerm2 backend)', () => {
  it('over SSH (or forwarded by another seat): the service; locally: osascript as before', () => {
    expect(detectBackend({}).name).toBe('applescript')
    expect(detectBackend({ SSH_CONNECTION: '' }).name).toBe('applescript')
    expect(detectBackend({ SSH_CONNECTION: '10.0.0.2 51000 10.0.0.3 22' }).name).toBe('applescript-via-service')
    expect(detectBackend({ TERMBUS_OSA_TIMEOUT_MS: '8000' }).name).toBe('applescript-via-service')
    expect(detectBackend({ SSH_CONNECTION: 'x', TERMBUS_DIRECT: '1' }).name).toBe('applescript') // the service itself
  })
})

describe('the launchd service keeps what macOS approved', () => {
  const plist = (node: string, cli: string, args: string[]) =>
    `<plist><dict><key>ProgramArguments</key><array>\n${[node, cli, ...args].map((a) => `    <string>${a}</string>`).join('\n')}\n  </array></dict></plist>`
  it('reads ProgramArguments back', () => {
    expect(plistProgramArguments(plist('/n', '/c.js', ['snapshot', '--watch']))).toEqual(['/n', '/c.js', 'snapshot', '--watch'])
    expect(plistProgramArguments('<plist/>')).toBeNull()
  })
  it('an update keeps a working plist untouched, even with another node path', () => {
    const want = { cliPath: '/opt/homebrew/lib/node_modules/termbus/dist/cli.js', args: ['snapshot', '--watch', '--interval', '15'] }
    const existing = ['/opt/homebrew/Cellar/node@22/22.23.5_1/bin/node', want.cliPath, ...want.args]
    expect(keepExisting(existing, want, () => true, (p) => p)).toBe(true)
    expect(keepExisting(existing, want, (p) => !p.includes('Cellar'), (p) => p)).toBe(false) // node gone (upgraded away)
    expect(keepExisting(existing, { ...want, args: ['snapshot', '--watch', '--interval', '30'] }, () => true, (p) => p)).toBe(false)
    expect(keepExisting(null, want)).toBe(false)
  })
  it('writes Homebrew’s stable opt path when it is the same binary', () => {
    const resolve = (p: string) => (p === '/opt/homebrew/opt/node@22/bin/node' || p === '/opt/homebrew/Cellar/node@22/22.23.5_1/bin/node' ? '/opt/homebrew/Cellar/node@22/22.23.5_1/bin/node' : null)
    expect(stableNodePath('/opt/homebrew/Cellar/node@22/22.23.5_1/bin/node', resolve)).toBe('/opt/homebrew/opt/node@22/bin/node')
    expect(stableNodePath('/Users/a/.nvm/versions/node/v22.1.0/bin/node', resolve)).toBe('/Users/a/.nvm/versions/node/v22.1.0/bin/node')
    expect(stableNodePath('/opt/homebrew/Cellar/node/26.1/bin/node', () => null)).toBe('/opt/homebrew/Cellar/node/26.1/bin/node')
  })
  it('restarts from SSH by signal (launchd starts it again), never kickstart', () => {
    expect(RESTART_SERVICES_BY_SIGNAL).not.toContain('kickstart')
    expect(RESTART_SERVICES_BY_SIGNAL).toContain('kill "$p"')
  })
})
