import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pane } from '../src/core/types.js'

const panes: Pane[] = [
  { id: 'A', label: 'w1.t1.p1', title: 'claude here', tty: '/dev/ttys001', isSelf: true, windowIndex: 1, tabIndex: 1, paneIndex: 1 },
  { id: 'B', label: 'w1.t2.p1', title: 'zsh', tty: '/dev/ttys002', isSelf: false, windowIndex: 1, tabIndex: 2, paneIndex: 1 },
]
const sent: Array<{ id: string; text: string }> = []
let listFails: Error | null = null

vi.mock('../src/backends/detect.js', () => ({
  detectBackend: () => ({
    name: 'fake',
    listPanes: async () => {
      if (listFails) throw listFails
      return panes
    },
    readScreen: async () => '> ',
    sendText: async (id: string, text: string) => void sent.push({ id, text }),
  }),
}))
vi.mock('../src/core/occupant.js', async (orig) => ({
  ...(await orig<typeof import('../src/core/occupant.js')>()),
  occupantForPane: async (p: Pane) => (p.id === 'A' ? { kind: 'claude', command: 'claude' } : { kind: 'shell', command: null }),
}))
vi.mock('../src/core/envelope.js', async (orig) => ({
  ...(await orig<typeof import('../src/core/envelope.js')>()),
  detectSenderKind: async () => 'claude',
}))

const { setRunnerForTests } = await import('../src/core/seats.js')
const { cmdList, formatSeatTable } = await import('../src/commands/list.js')
const { cmdCheck } = await import('../src/commands/check.js')
const { cmdSend } = await import('../src/commands/send.js')
const { cmdAsk } = await import('../src/commands/ask.js')
const { cmdBroadcast } = await import('../src/commands/broadcast.js')

type Call = { file: string; args: string[]; timeoutMs?: number }
let calls: Call[]
let answer: (c: Call) => { code: number; stdout: string; stderr: string; timedOut?: boolean }
let out: string[]
let err: string[]

function useRegistry(): void {
  const dir = mkdtempSync(join(tmpdir(), 'tb-seats-'))
  const f = join(dir, 'machines.json')
  writeFileSync(
    f,
    JSON.stringify({
      v: 1,
      self: { name: 'laptop', seat: 'me@laptop' },
      machines: { mini: { ssh: 'aaron@mini-host', home: '/Users/aaron', bin: ['/opt/node', '/opt/tb/cli.js'] } },
    }),
  )
  process.env.TERMBUS_MACHINES_FILE = f
}

beforeEach(() => {
  calls = []
  out = []
  err = []
  sent.length = 0
  process.exitCode = undefined
  answer = () => ({ code: 0, stdout: '', stderr: '' })
  setRunnerForTests(async (file, args, opts) => {
    const c = { file, args, timeoutMs: opts?.timeoutMs }
    calls.push(c)
    return answer(c)
  })
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true))
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true))
})
afterEach(() => {
  listFails = null
  vi.restoreAllMocks()
  setRunnerForTests(null)
  process.env.TERMBUS_MACHINES_FILE = '/nonexistent/termbus-tests/machines.json'
  process.exitCode = undefined
})

// the remote command, without the per-call osascript deadline in front
const remoteCmd = (c: Call) => c.args[c.args.length - 1].replace(/^TERMBUS_OSA_TIMEOUT_MS=\d+ /, '')

describe('no machines.json: v0.5 behaviour', () => {
  it('list prints the v0.5 table and never runs ssh', async () => {
    await cmdList([])
    expect(calls).toEqual([])
    expect(out).toEqual([
      'LABEL      OCCUPANT  STATE   TTY        TITLE',
      'w1.t1.p1   claude    idle    ttys001    claude here  (self)',
      'w1.t2.p1   shell     -       ttys002    zsh',
    ])
  })
  it('list --json has no machine fields', async () => {
    await cmdList(['--json'])
    const j = JSON.parse(out.join(''))
    expect(j[0]).not.toHaveProperty('machine')
    expect(j[0]).not.toHaveProperty('target')
  })
  it('a colon target is an ordinary local target', async () => {
    await expect(cmdCheck(['mini:w1.t1.p1'])).rejects.toThrow(/no pane matches target "mini:w1.t1.p1"/)
    expect(calls).toEqual([])
  })
  it('send envelopes carry the bare label', async () => {
    const saved = [...panes]
    panes[0] = { ...panes[0], isSelf: false }
    panes[1] = { ...panes[1], isSelf: true }
    try {
      await cmdSend(['w1.t1.p1', 'hi'])
    } finally {
      panes.splice(0, 2, ...saved)
    }
    expect(calls).toEqual([])
    expect(sent[0].text).toMatch(/^\u001b\[200~\[termbus-msg v=1 from=w1\.t2\.p1 kind=claude id=\w+\] hi\u001b\[201~$/)
    expect(out).toEqual(['sent to w1.t1.p1 (claude here)'])
  })
})

describe('with machines', () => {
  beforeEach(useRegistry)

  it('list shows every seat with a MACHINE column; offline seats say so', async () => {
    answer = () => ({
      code: 0,
      stdout: JSON.stringify([{ id: 'X', label: 'w2.t1.p1', title: 'codex there', tty: '/dev/ttys004', isSelf: false, occupant: 'codex', marked: false, state: 'busy' }]),
      stderr: '',
    })
    await cmdList([])
    expect(remoteCmd(calls[0])).toBe("/opt/node /opt/tb/cli.js list --here --json")
    expect(calls[0].args).toContain('aaron@mini-host')
    expect(calls[0].args.join(' ')).toMatch(/ConnectTimeout=3.*ControlMaster=auto/)
    expect(out[0]).toMatch(/^MACHINE +LABEL +OCCUPANT/)
    expect(out.some((l) => /^laptop +w1\.t1\.p1 +claude/.test(l))).toBe(true)
    expect(out.some((l) => /^mini +mini:w2\.t1\.p1 +codex +busy/.test(l))).toBe(true)

    out.length = 0
    calls.length = 0
    answer = () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host mini-host port 22: Operation timed out' })
    await cmdList([])
    expect(out.some((l) => /^mini +offline/.test(l))).toBe(true)
  })

  it('every remote call carries an osascript deadline that ends inside its own', async () => {
    answer = () => ({ code: 0, stdout: 'x\n', stderr: '' })
    await cmdCheck(['mini:w1.t1.p1'])
    expect(calls[0].args[calls[0].args.length - 1]).toMatch(/^TERMBUS_OSA_TIMEOUT_MS=11000 \/opt\/node /)
    expect(calls[0].timeoutMs).toBe(15_000)
  })

  it('list: SSH reached the Mac but iTerm2 is behind the Automation prompt → "needs permission", not offline', async () => {
    answer = () => ({ code: 7, stdout: '', stderr: 'termbus: iTerm2 did not answer within 8s — macOS is probably asking … "sshd-keygen-wrapper" …\n' })
    await cmdList([])
    expect(out.some((l) => /^mini +needs permission — click Allow on mini's screen \(Automation → iTerm2\)$/.test(l))).toBe(true)
    expect(out.some((l) => /offline/.test(l))).toBe(false)
  })

  it('list: denied, iTerm2 closed, nobody logged in each get their own words', async () => {
    for (const [stderr, want] of [
      ['termbus: macOS blocked automation of iTerm2. Fix: …', /permission denied — on mini: System Settings/],
      ['termbus: iTerm2 is not running on this Mac — open it there', /iTerm2 not running/],
      ["termbus: no one is logged in at this Mac's screen", /no one logged in/],
      ["termbus: the termbus service on this Mac waited 8s for permission to control iTerm2 — …", /needs permission \(termbus service\) — on mini's screen, click Allow on '"node" wants to control iTerm2'/],
      ['termbus: termbus service not running on this Mac; start it there with `termbus snapshot --install` (in a terminal on that Mac). Then: iTerm2 did not answer within 8s', /termbus service not running on mini — start it there/],
    ] as const) {
      out.length = 0
      answer = () => ({ code: 7, stdout: '', stderr })
      await cmdList([])
      expect(out.some((l) => /^mini /.test(l) && want.test(l))).toBe(true)
    }
  })

  it('list: an ssh-level timeout with SSH still answering reads as needs permission (older termbus there)', async () => {
    answer = (c) => (remoteCmd(c) === 'true' ? { code: 0, stdout: '', stderr: '' } : { code: 124, stdout: '', stderr: '', timedOut: true })
    await cmdList([])
    expect(out.some((l) => /^mini +needs permission/.test(l))).toBe(true)
  })

  it('list: a Mac that is off still fails fast as offline (one ssh call, no probe)', async () => {
    answer = () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host mini-host port 22: Operation timed out' })
    await cmdList([])
    expect(out.some((l) => /^mini +offline +—/.test(l))).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('this seat blocked: one status row for it, the other seats still listed (text and --json)', async () => {
    const { TermbusError } = await import('../src/core/errors.js')
    listFails = new TermbusError(
      `the termbus service on this Mac waited 20s for permission to control iTerm2 — on this Mac's screen, click Allow on '"node" wants to control iTerm2' …`,
      7,
    )
    answer = () => ({
      code: 0,
      stdout: JSON.stringify([{ id: 'X', label: 'w2.t1.p1', title: 'codex there', tty: '/dev/ttys004', isSelf: false, occupant: 'codex', marked: false, state: 'idle' }]),
      stderr: '',
    })
    await cmdList([])
    expect(process.exitCode).toBeUndefined()
    expect(out.some((l) => /^laptop +needs permission \(termbus service\) — on laptop's screen/.test(l))).toBe(true)
    expect(out.some((l) => /^mini +mini:w2\.t1\.p1 +codex/.test(l))).toBe(true)

    out.length = 0
    err.length = 0
    await cmdList(['--json'])
    expect(JSON.parse(out.join('')).map((p: { target: string }) => p.target)).toEqual(['mini:w2.t1.p1'])
    expect(err.some((l) => /laptop needs permission \(termbus service\)/.test(l))).toBe(true)
  })

  it('list --here (what another seat runs) still fails as a whole, so that seat can classify it', async () => {
    listFails = new Error('boom')
    await expect(cmdList(['--here'])).rejects.toThrow('boom')
  })

  it('list --here stays local', async () => {
    await cmdList(['--here'])
    expect(calls).toEqual([])
    expect(out[0]).toBe('LABEL      OCCUPANT  STATE   TTY        TITLE')
  })

  it('check forwards seat:label and passes the exit code through', async () => {
    answer = () => ({ code: 2, stdout: '', stderr: 'termbus: no pane matches target "w9.t9.p9"\n' })
    await cmdCheck(['mini:w9.t9.p9', '--lines', '5'])
    expect(remoteCmd(calls[0])).toBe('/opt/node /opt/tb/cli.js check --lines 5 -- w9.t9.p9')
    expect(process.exitCode).toBe(2)
    expect(err.join('')).toMatch(/no pane matches/)
  })

  it('an offline seat fails fast with a clear error', async () => {
    answer = () => ({ code: 255, stdout: '', stderr: 'ssh: Could not resolve hostname mini-host' })
    await expect(cmdCheck(['mini:w1.t1.p1'])).rejects.toThrow(/machine "mini" is offline or unreachable/)
  })

  it('a stale binary falls back to a login shell once', async () => {
    answer = (c) => (remoteCmd(c).startsWith('/opt/node') ? { code: 127, stdout: '', stderr: 'no such file' } : { code: 0, stdout: 'screen\n', stderr: '' })
    await cmdCheck(['mini:w1.t1.p1'])
    expect(remoteCmd(calls[1])).toBe(`/bin/zsh -lc 'termbus check -- w1.t1.p1'`)
    expect(out.join('')).toBe('screen\n')
  })

  it('send forwards with the sender as laptop:<label>', async () => {
    await cmdSend(['mini:w1.t2.p1', '--queue', 'run the tests'])
    expect(remoteCmd(calls[0])).toBe(
      "/opt/node /opt/tb/cli.js send --queue --sender laptop:w1.t1.p1 --sender-kind claude -- w1.t2.p1 'run the tests'",
    )
  })

  it('a forwarded --sender becomes the envelope here', async () => {
    panes[0] = { ...panes[0], isSelf: false }
    try {
      await cmdSend(['--sender', 'mini:w2.t1.p1', '--sender-kind', 'codex', 'w1.t1.p1', 'hello'])
    } finally {
      panes[0] = { ...panes[0], isSelf: true }
    }
    expect(sent[0].text).toMatch(/^\u001b\[200~\[termbus-msg v=1 from=mini:w2\.t1\.p1 kind=codex id=\w+\] hello\u001b\[201~$/)
  })

  it('refuses a forged --sender', async () => {
    await expect(cmdSend(['--sender', 'hq', 'w1.t2.p1', 'x'])).rejects.toThrow(/--sender must look like/)
  })

  it('ask forwards with timeout budget and maps exit 5', async () => {
    answer = () => ({ code: 5, stdout: 'Do you want to proceed?\n', stderr: '[awaiting-input] …\n' })
    await cmdAsk(['mini:w1.t2.p1', 'go', '--timeout', '120', '--mailbox'])
    expect(remoteCmd(calls[0])).toBe(
      '/opt/node /opt/tb/cli.js ask --timeout 120 --mailbox --sender laptop:w1.t1.p1 --sender-kind claude -- w1.t2.p1 go',
    )
    expect(calls[0].timeoutMs).toBe(150_000)
    expect(process.exitCode).toBe(5)
  })

  it('ask --batch mixes seats', async () => {
    answer = () => ({ code: 0, stdout: 'remote answer\n', stderr: '' })
    await cmdAsk(['--batch', JSON.stringify({ 'mini:w1.t1.p1': 'q' })])
    expect(JSON.parse(out.join(''))).toEqual([{ name: 'mini:w1.t1.p1', output: 'remote answer' }])
  })

  it('broadcast @all@mini goes to mini as one forwarded command, labels prefixed', async () => {
    answer = () => ({ code: 0, stdout: JSON.stringify({ reports: [{ label: 'w1.t1.p1', title: 't', result: 'queued' }], missing: [] }), stderr: '' })
    await cmdBroadcast(['@all@mini', 'stop and commit'])
    expect(remoteCmd(calls[0])).toBe(
      "/opt/node /opt/tb/cli.js broadcast --timeout 300 --json --sender laptop:w1.t1.p1 --sender-kind claude -- @all 'stop and commit'",
    )
    expect(out.some((l) => l.includes('mini:w1.t1.p1'))).toBe(true)
    expect(out[out.length - 1]).toBe('delivered to 1 (1 queued), skipped 0')
  })

  it('an old termbus on the other seat gets a clear message', async () => {
    answer = () => ({ code: 1, stdout: '', stderr: "TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]: Unknown option '--sender'" })
    await cmdSend(['mini:w1.t2.p1', 'x'])
    expect(err.join('')).toMatch(/too old for seats/)
  })
})

describe('formatSeatTable', () => {
  it('pads labels to the widest target', () => {
    const lines = formatSeatTable(
      { v: 1, self: { name: 'laptop', seat: 'a@b' }, machines: {} },
      [],
      [{ machine: 'studio', panes: [{ id: 'q', label: 'w1.t1.p1', target: 'studio:w1.t1.p1', title: 't', tty: 'ttys1', isSelf: false, occupant: 'claude', marked: false, state: 'idle' }] }],
    )
    expect(lines[1]).toMatch(/^studio  studio:w1\.t1\.p1 claude/)
  })
})
