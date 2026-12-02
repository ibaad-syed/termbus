import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pane } from '../src/core/types.js'

const panes: Pane[] = [
  { id: 'A', label: 'w1.t1.p1', title: 'me', tty: '/dev/ttys001', isSelf: true, windowIndex: 1, tabIndex: 1, paneIndex: 1 },
  { id: 'B', label: 'w1.t2.p1', title: 'claude two', tty: '/dev/ttys002', isSelf: false, windowIndex: 1, tabIndex: 2, paneIndex: 1 },
]
const sent: Array<{ id: string; text: string }> = []

vi.mock('../src/backends/detect.js', () => ({
  detectBackend: () => ({
    name: 'fake',
    listPanes: async () => panes,
    readScreen: async () => '> ',
    sendText: async (id: string, text: string) => void sent.push({ id, text }),
  }),
}))
vi.mock('../src/core/occupant.js', async (orig) => ({
  ...(await orig<typeof import('../src/core/occupant.js')>()),
  occupantForPane: async () => ({ kind: 'claude', command: 'claude' }),
}))
vi.mock('../src/core/envelope.js', async (orig) => ({
  ...(await orig<typeof import('../src/core/envelope.js')>()),
  detectSenderKind: async () => 'claude',
}))

const { setRunnerForTests } = await import('../src/core/seats.js')
const { cmdEndpoint } = await import('../src/commands/endpoint.js')
const { cmdSend } = await import('../src/commands/send.js')
const { cmdAsk } = await import('../src/commands/ask.js')
const { cmdCheck } = await import('../src/commands/check.js')
const { cmdBroadcast } = await import('../src/commands/broadcast.js')
const { cmdList } = await import('../src/commands/list.js')
const { cmdDept } = await import('../src/commands/dept.js')
const { loadEndpoints, sendToEndpoint, shellWords, endpointNameClash } = await import('../src/core/endpoints.js')
const { defaultRunner } = await import('../src/core/remote.js')

let dir: string
let out: string[]
let err: string[]
const env0 = { ...process.env }

/** A program that records its stdin and TERMBUS_* variables, and answers. */
function recorder(answer = 'handed to the bot', code = 0): { exec: string; log: string } {
  const log = join(dir, `got-${Math.random().toString(36).slice(2)}.json`)
  const exec = join(dir, `inbox-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(
    exec,
    `#!/bin/sh\nbody=$(cat)\nprintf '%s' "{\\"body\\":\\"$body\\",\\"from\\":\\"$TERMBUS_FROM\\",\\"kind\\":\\"$TERMBUS_KIND\\",\\"id\\":\\"$TERMBUS_ID\\",\\"group\\":\\"$TERMBUS_GROUP\\"}" > "${log}"\n` +
      `printf '%s' "$TERMBUS_ENVELOPE" > "${log}.env"\n` +
      (code ? `echo "first line" >&2; echo "inbox is down" >&2; exit ${code}\n` : `echo "${answer}"\n`),
  )
  chmodSync(exec, 0o755)
  return { exec, log }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tbe-'))
  process.env.TERMBUS_ENDPOINTS_FILE = join(dir, 'endpoints.json')
  process.env.TERMBUS_ORG_FILE = join(dir, 'org.json')
  out = []
  err = []
  sent.length = 0
  process.exitCode = undefined
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true))
})
afterEach(() => {
  vi.restoreAllMocks()
  setRunnerForTests(null)
  process.env = { ...env0 }
  process.exitCode = undefined
})

describe('endpoint add / list / remove', () => {
  it('adds with a shell-words --exec, lists, replaces, removes', async () => {
    await cmdEndpoint(['add', 'aaron', '--exec', `"/Users/a b/tools/termbus-inbox" --mode 'slack dm'`, '--description', 'Slack bot'])
    expect(loadEndpoints()).toMatchObject([{ name: 'aaron', exec: ['/Users/a b/tools/termbus-inbox', '--mode', 'slack dm'], description: 'Slack bot' }])
    out.length = 0
    await cmdEndpoint(['list'])
    expect(out[1]).toMatch(/^bot:aaron +\/Users\/a b\/tools\/termbus-inbox --mode slack dm +Slack bot$/)
    await cmdEndpoint(['add', 'bot:aaron', '--exec', '/bin/cat'])
    expect(loadEndpoints()).toMatchObject([{ name: 'aaron', exec: ['/bin/cat'] }])
    await cmdEndpoint(['remove', 'aaron'])
    expect(loadEndpoints()).toEqual([])
    await expect(cmdEndpoint(['remove', 'aaron'])).rejects.toThrow(/no endpoint bot:aaron/)
  })

  it('refuses names that read as a label, a group, a department or a machine', async () => {
    writeFileSync(process.env.TERMBUS_ORG_FILE!, JSON.stringify({ v: 1, departments: [{ name: 'api', members: [], createdAt: 1 }] }))
    for (const [n, why] of [['all', /reserved/], ['api', /department/], ['w1', /pane label/], ['ttys009', /pane label/], ['Bad Name', /invalid/]] as const) {
      await expect(cmdEndpoint(['add', n, '--exec', '/bin/cat'])).rejects.toThrow(why)
    }
    expect(endpointNameClash('mini', { departments: [], seats: ['mini'] })).toMatch(/machine name/)
  })

  it('shell words: quotes, escapes, errors', () => {
    expect(shellWords(`a "b c" 'd "e"' f\\ g "h\\"i"`)).toEqual(['a', 'b c', 'd "e"', 'f g', 'h"i'])
    expect(() => shellWords(`a "b`)).toThrow(/unclosed/)
  })
})

describe('send bot:<name>', () => {
  it('runs the command here with the message on stdin and who sent it in TERMBUS_*; prints its stdout', async () => {
    const r = recorder()
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    out.length = 0
    await cmdSend(['bot:aaron', 'deploy is done'])
    expect(out.join('')).toBe('handed to the bot\n')
    const got = JSON.parse(readFileSync(r.log, 'utf8'))
    expect(got).toMatchObject({ body: 'deploy is done', from: 'w1.t1.p1', kind: 'claude', group: '' })
    expect(got.id).toMatch(/^\w+$/)
    expect(readFileSync(`${r.log}.env`, 'utf8')).toBe(`[termbus-msg v=1 from=w1.t1.p1 kind=claude id=${got.id}]`)
    expect(sent).toEqual([]) // no pane was typed into
  })

  it('with machines, TERMBUS_FROM is the full seat:label', async () => {
    const f = join(dir, 'machines.json')
    writeFileSync(f, JSON.stringify({ v: 1, self: { name: 'laptop', seat: 'me@laptop' }, machines: { mini: { ssh: 'a@mini', home: '/Users/a' } } }))
    process.env.TERMBUS_MACHINES_FILE = f
    const r = recorder()
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    await cmdSend(['bot:aaron', 'hi'])
    expect(JSON.parse(readFileSync(r.log, 'utf8')).from).toBe('laptop:w1.t1.p1')
  })

  it('a non-zero exit is an error with its last stderr line', async () => {
    const r = recorder('', 4)
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    await expect(cmdSend(['bot:aaron', 'hi'])).rejects.toThrow(/^bot:aaron failed \(exit 4\): inbox is down$/)
  })

  it('stops a program that takes longer than its limit', async () => {
    const t0 = Date.now()
    await expect(
      sendToEndpoint(defaultRunner, { name: 'slow', exec: ['/bin/sleep', '5'] }, 'x', { label: 'w1.t1.p1', kind: 'claude' }, { timeoutMs: 300 }),
    ).rejects.toThrow(/bot:slow did not finish within 0s — it was stopped/)
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  it('an unknown endpoint is a clear error', async () => {
    await expect(cmdSend(['bot:nobody', 'hi'])).rejects.toThrow(/no endpoint "bot:nobody" on this Mac/)
  })

  it('another Mac’s endpoint: forwarded over the remote path, runs THERE, never here', async () => {
    const f = join(dir, 'machines.json')
    writeFileSync(f, JSON.stringify({ v: 1, self: { name: 'laptop', seat: 'me@laptop' }, machines: { mini: { ssh: 'a@mini', home: '/Users/a', bin: ['/n', '/c.js'] } } }))
    process.env.TERMBUS_MACHINES_FILE = f
    const calls: Array<{ file: string; args: string[]; timeoutMs?: number }> = []
    setRunnerForTests(async (file, args, opts) => {
      calls.push({ file, args, timeoutMs: opts?.timeoutMs })
      return { code: 0, stdout: 'handed to the bot\n', stderr: '' }
    })
    await cmdSend(['mini:bot:aaron', 'the build is green'])
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('ssh')
    expect(calls[0].args[calls[0].args.length - 1]).toMatch(/\/n \/c\.js send --sender laptop:w1\.t1\.p1 --sender-kind claude -- bot:aaron 'the build is green'$/)
    expect(calls[0].timeoutMs).toBe(60_000)
    expect(out.join('')).toBe('handed to the bot\n')
  })
})

describe('groups', () => {
  it('@all never reaches an endpoint', async () => {
    const r = recorder()
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    await cmdBroadcast(['@all', 'stop and commit'])
    expect(sent.map((x) => x.id)).toContain('B')
    expect(existsSync(r.log)).toBe(false)
  })

  it('a department may include one by name; it gets the raw message and the group', async () => {
    const r = recorder()
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    await cmdDept(['create', 'ops'])
    await cmdDept(['add', 'ops', 'bot:aaron', 'w1.t2.p1'])
    await expect(cmdDept(['add', 'ops', 'bot:ghost'])).rejects.toThrow(/no endpoint "bot:ghost"/)
    out.length = 0
    await cmdBroadcast(['@ops', 'release at 5'])
    expect(JSON.parse(readFileSync(r.log, 'utf8'))).toMatchObject({ body: 'release at 5', group: '@ops' })
    expect(out.some((l) => /sent +bot:aaron/.test(l))).toBe(true)
    expect(sent.some((x) => x.id === 'B' && x.text.includes('(to @ops) release at 5'))).toBe(true)
  })

  it('a comma list may name one', async () => {
    const r = recorder()
    await cmdEndpoint(['add', 'aaron', '--exec', r.exec])
    await cmdSend(['w1.t2.p1,bot:aaron', 'both of you'])
    expect(JSON.parse(readFileSync(r.log, 'utf8')).body).toBe('both of you')
  })
})

describe('what endpoints do not do', () => {
  it('ask is refused (send instead), here and on another Mac', async () => {
    await expect(cmdAsk(['bot:aaron', 'status?'])).rejects.toThrow(/ask does not support endpoints \(bot:aaron\) — use `termbus send bot:aaron/)
    await expect(cmdAsk(['--batch', JSON.stringify({ 'bot:aaron': 'q' })])).resolves.toBeUndefined()
    expect(JSON.parse(out.join(''))[0].error).toMatch(/ask does not support endpoints/)
    const f = join(dir, 'machines.json')
    writeFileSync(f, JSON.stringify({ v: 1, self: { name: 'laptop', seat: 'me@laptop' }, machines: { mini: { ssh: 'a@mini', home: '/Users/a' } } }))
    process.env.TERMBUS_MACHINES_FILE = f
    await expect(cmdAsk(['mini:bot:aaron', 'status?'])).rejects.toThrow(/ask does not support endpoints/)
  })
  it('check is refused: no screen', async () => {
    await expect(cmdCheck(['bot:aaron'])).rejects.toThrow(/endpoint .* no screen/)
  })
})

describe('list', () => {
  it('shows endpoints as rows: occupant endpoint, state -, title = description', async () => {
    await cmdEndpoint(['add', 'aaron', '--exec', '/bin/cat', '--description', 'Aaron (Slack bot)'])
    out.length = 0
    await cmdList([])
    expect(out).toContain('bot:aaron  endpoint  -       -          Aaron (Slack bot)')
    out.length = 0
    await cmdList(['--json'])
    expect(JSON.parse(out.join('')).find((p: { label: string }) => p.label === 'bot:aaron')).toMatchObject({ occupant: 'endpoint', state: null, endpoint: true })
  })
})
