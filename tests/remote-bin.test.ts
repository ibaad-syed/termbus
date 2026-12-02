import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadRegistry } from '../src/core/machines.js'
import { runTermbus, type RunResult } from '../src/core/remote.js'
import { remoteContext, setRunnerForTests } from '../src/core/seats.js'
import { cmdEndpoint } from '../src/commands/endpoint.js'

function registry(entry: Record<string, unknown>): string {
  const f = join(mkdtempSync(join(tmpdir(), 'tbb-')), 'machines.json')
  writeFileSync(f, JSON.stringify({ v: 1, self: { name: 'laptop', seat: 'me@laptop' }, machines: { mini: { ssh: 'a@mini', home: '/Users/a', ...entry } } }))
  process.env.TERMBUS_MACHINES_FILE = f
  return f
}
const FACTS = '__TB__node=/Users/a/.nvm/versions/node/v22.1.0/bin/node\n__TB__cli=/Users/a/.nvm/versions/node/v22.1.0/lib/node_modules/termbus/dist/cli.js\n__TB__version=0.6.4\n'

afterEach(() => {
  setRunnerForTests(null)
  process.env.TERMBUS_MACHINES_FILE = '/nonexistent/termbus-tests/machines.json'
})

describe('the remote termbus binary', () => {
  it('uses the binary recorded for that machine (no PATH needed)', async () => {
    registry({ bin: ['/opt/node', '/opt/tb/cli.js'] })
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args[args.length - 1]), { code: 0, stdout: 'ok', stderr: '' }))
    await runTermbus(remoteContext(loadRegistry()!), 'mini', ['open-agent', '--kind', 'claude'])
    expect(cmds).toEqual([expect.stringMatching(/^TERMBUS_OSA_TIMEOUT_MS=\d+ \/opt\/node \/opt\/tb\/cli\.js open-agent --kind claude$/)])
  })

  it('none recorded and not on a non-login PATH: found in an interactive shell, remembered, retried', async () => {
    const f = registry({})
    const cmds: string[] = []
    setRunnerForTests(async (_f, args): Promise<RunResult> => {
      const cmd = args[args.length - 1]
      cmds.push(cmd)
      if (cmd.includes('__TB__')) return { code: 0, stdout: `rc noise\n${FACTS}`, stderr: '' }
      if (cmd.includes('zsh -lc')) return { code: 127, stdout: '', stderr: 'zsh:1: command not found: termbus' }
      return { code: 0, stdout: 'opened', stderr: '' }
    })
    const r = await runTermbus(remoteContext(loadRegistry()!), 'mini', ['open-agent'])
    expect(r.stdout).toBe('opened')
    expect(cmds[1]).toContain('/bin/zsh -ilc')
    expect(cmds[2]).toMatch(/\/Users\/a\/\.nvm\/versions\/node\/v22\.1\.0\/bin\/node \/Users\/a\/\.nvm\/.*\/cli\.js open-agent$/)
    expect(JSON.parse(readFileSync(f, 'utf8')).machines.mini.bin).toEqual([
      '/Users/a/.nvm/versions/node/v22.1.0/bin/node',
      '/Users/a/.nvm/versions/node/v22.1.0/lib/node_modules/termbus/dist/cli.js',
    ])
  })

  it('not found even interactively: a clear error', async () => {
    registry({})
    setRunnerForTests(async (_f, args) => (args[args.length - 1].includes('__TB__') ? { code: 0, stdout: '__TB__node=\n__TB__cli=\n', stderr: '' } : { code: 127, stdout: '', stderr: 'not found' }))
    await expect(runTermbus(remoteContext(loadRegistry()!), 'mini', ['seat'])).rejects.toThrow(/termbus is not installed on "mini" \(not found even in an interactive shell there\)/)
  })

  it('endpoint add --on forwards through the recorded binary', async () => {
    registry({ bin: ['/opt/node', '/opt/tb/cli.js'] })
    const cmds: string[] = []
    setRunnerForTests(async (_f, args) => (cmds.push(args[args.length - 1]), { code: 0, stdout: 'added\n', stderr: '' }))
    await cmdEndpoint(['add', 'aaron', '--on', 'mini', '--exec', '/Users/a/claude-slack-bot/tools/termbus-inbox'])
    expect(cmds[0]).toMatch(/^TERMBUS_OSA_TIMEOUT_MS=\d+ \/opt\/node \/opt\/tb\/cli\.js endpoint --exec \/Users\/a\/claude-slack-bot\/tools\/termbus-inbox -- add aaron$/)
  })
})
