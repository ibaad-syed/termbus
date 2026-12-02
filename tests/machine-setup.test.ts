import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadRegistry } from '../src/core/machines.js'
import type { RunOptions, RunResult } from '../src/core/remote.js'
import { addMachine, compareVersions, explainSshFailure, parseFacts, type SetupDeps } from '../src/machine/setup.js'

type Call = { file: string; args: string[]; opts?: RunOptions }

interface World {
  keyAuthorized: boolean
  remoteVersion: string | null
  tailscale: 'missing' | 'stopped' | 'running'
  sshHere: boolean
  confirmAnswers: boolean
  interactive: boolean
  pingOk: boolean
  seatless: boolean
  hostKey: 'known' | 'new' | 'changed'
  /** answers of successive `machine automation` calls on the other Mac (the last repeats) */
  automation: string[]
  /** the same for the way back (null: ping carries none) */
  backAutomation: string[] | null
  service: 'running' | 'down'
}

function harness(w: Partial<World> = {}) {
  const world: World = { keyAuthorized: true, remoteVersion: '0.6.0', tailscale: 'running', sshHere: true, confirmAnswers: true, interactive: true, pingOk: true, seatless: false, hostKey: 'known', automation: ['ok'], backAutomation: ['ok'], service: 'running', ...w }
  const home = mkdtempSync(join(tmpdir(), 'tb-setup-'))
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAmine me@laptop\n')
  const calls: Call[] = []
  const out: string[] = []
  const questions: string[] = []
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
  const run = async (file: string, args: string[], opts?: RunOptions): Promise<RunResult> => {
    calls.push({ file, args, opts })
    if (file === 'tailscale' || file.endsWith('/Tailscale')) {
      if (world.tailscale === 'missing') return { code: 127, stdout: '', stderr: 'spawn tailscale ENOENT' }
      return ok(JSON.stringify({ BackendState: world.tailscale === 'running' ? 'Running' : 'Stopped', Self: { DNSName: 'laptop.tail1234.ts.net.' } }))
    }
    if (file === 'ssh-copy-id') {
      world.keyAuthorized = true
      return ok()
    }
    if (file === 'ssh-keygen' && args[0] === '-l') return ok('# Host aaron-mini found: line 3\naaron-mini ED25519 SHA256:AbCdEf123\n')
    if (file === 'ssh') {
      const cmd = args[args.length - 1]
      if (world.hostKey === 'changed') {
        return { code: 255, stdout: '', stderr: '@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@\nHost key verification failed.\n' }
      }
      if (world.hostKey === 'new' && cmd === 'true') {
        world.hostKey = 'known'
        return { code: 0, stdout: '', stderr: "Warning: Permanently added 'aaron-mini' (ED25519) to the list of known hosts.\n" }
      }
      if (cmd.includes(' machine service ')) return ok(JSON.stringify(world.service === 'running' ? { running: true, version: '0.6.2' } : { running: false }))
      if (cmd.includes(' machine automation ')) {
        const status = world.automation.length > 1 ? world.automation.shift()! : world.automation[0]
        return ok(JSON.stringify(world.service === 'running' ? { status, via: 'service' } : { status, via: 'ssh', service: 'down' }))
      }
      if (!world.keyAuthorized) return { code: 255, stdout: '', stderr: 'aaron@mini: Permission denied (publickey,password,keyboard-interactive).' }
      if (cmd === 'true') return ok()
      if (cmd.includes('__TB__')) {
        return ok(
          `rc chatter\n__TB__user=aaron\n__TB__home=/Users/aaron\n__TB__host=Aarons-Mac-mini.local\n__TB__node=/opt/homebrew/bin/node\n` +
            `__TB__termbus=${world.remoteVersion ? '/opt/homebrew/bin/termbus' : ''}\n__TB__cli=${world.remoteVersion ? '/opt/homebrew/lib/node_modules/termbus/dist/cli.js' : ''}\n__TB__version=${world.remoteVersion ?? ''}\n`,
        )
      }
      if (cmd.includes('npm install -g')) {
        world.remoteVersion = '0.6.0'
        return ok()
      }
      if (cmd.includes('cat ~/.ssh/id_ed25519.pub')) return ok('ssh-ed25519 AAAAtheirs termbus aaron@aarons-mac-mini\n')
      if (cmd.includes(' machine link ')) return ok(JSON.stringify({ self: { name: 'mini', seat: 'aaron@aarons-mac-mini' } }))
      if (cmd.includes(' machine ping ')) {
        return ok(
          JSON.stringify(
            world.pingOk
              ? { ok: true, seat: 'me@laptop', hostKey: 'laptop.tail1234.ts.net ED25519 SHA256:Back999', ...(world.backAutomation ? { automation: { status: world.backAutomation.length > 1 ? world.backAutomation.shift()! : world.backAutomation[0], via: 'service' } } : {}) }
              : { ok: false, error: 'machine "laptop" is offline or unreachable' },
          ),
        )
      }
      if (cmd.includes(' install-skill')) return ok('installed')
      if (cmd.endsWith(' seat --json')) return world.seatless ? { code: 1, stdout: '', stderr: 'termbus: unknown command "seat"' } : ok('{}')
      return ok()
    }
    return ok()
  }
  const deps: SetupDeps = {
    run,
    confirm: async (q) => (questions.push(q), world.confirmAnswers),
    prompt: async (_q, fallback) => fallback,
    out: (l) => void out.push(l),
    interactive: world.interactive,
    home,
    user: 'me',
    host: 'Ibrahims-MacBook-Pro.local',
    registryFile: join(home, '.termbus', 'machines.json'),
    version: '0.6.0',
    bin: ['/usr/local/bin/node', '/usr/local/lib/node_modules/termbus/dist/cli.js'],
    packageRoot: '/pkg',
    probeSsh: async () => world.sshHere,
    sleep: async () => {},
  }
  return { deps, calls, out, questions, home, world }
}

const remoteCmds = (calls: Call[]) => calls.filter((c) => c.file === 'ssh').map((c) => c.args[c.args.length - 1])

describe('machine add', () => {
  it('happy path: registers both ways, learns the binary, checks both directions', async () => {
    const h = harness()
    const reg = await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(reg.self).toEqual({ name: 'macbook-pro', seat: 'me@ibrahims-macbook-pro' })
    expect(reg.machines.mini).toMatchObject({
      ssh: 'aaron@mini',
      home: '/Users/aaron',
      seat: 'aaron@aarons-mac-mini',
      bin: ['/opt/homebrew/bin/node', '/opt/homebrew/lib/node_modules/termbus/dist/cli.js'],
    })
    const link = remoteCmds(h.calls).find((c) => c.includes(' machine link '))!
    expect(link).toContain('--peer-ssh me@laptop.tail1234.ts.net') // the way back, over the tailnet
    expect(link).toContain('--peer-seat me@ibrahims-macbook-pro')
    expect(readFileSync(join(h.home, '.ssh', 'authorized_keys'), 'utf8')).toBe('ssh-ed25519 AAAAtheirs termbus aaron@aarons-mac-mini\n')
    expect(h.out).toContain('check macbook-pro → mini: ok')
    expect(h.out).toContain('check mini → macbook-pro: ok')
    // nothing installed: versions match
    expect(remoteCmds(h.calls).some((c) => c.includes('npm install'))).toBe(false)
  })

  it('an agent never handles the password: it stops and tells the human what to type', async () => {
    const h = harness({ keyAuthorized: false, interactive: false })
    await expect(addMachine(h.deps, 'mini', 'aaron@mini')).rejects.toThrow(/ssh-copy-id -i ~\/\.ssh\/id_ed25519\.pub aaron@mini[\s\S]*"! "/)
    expect(h.calls.some((c) => c.file === 'ssh-copy-id')).toBe(false)
    expect(loadRegistry(h.deps.registryFile)).toBeNull() // nothing recorded
  })

  it('a person at a terminal gets ssh-copy-id in the foreground', async () => {
    const h = harness({ keyAuthorized: false })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    const copy = h.calls.find((c) => c.file === 'ssh-copy-id')!
    expect(copy.opts?.inherit).toBe(true)
  })

  it('offers to install Tailscale and termbus, asking first; declining Tailscale is fine', async () => {
    const h = harness({ tailscale: 'missing', remoteVersion: '0.5.1', confirmAnswers: true })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.questions[0]).toMatch(/brew install --cask tailscale/)
    expect(h.calls.some((c) => c.file === 'brew' && c.args.join(' ') === 'install --cask tailscale')).toBe(true)
    expect(h.questions.some((q) => /termbus 0\.5\.1 there is older than 0\.6\.0/.test(q))).toBe(true)
    expect(remoteCmds(h.calls).some((c) => c.includes('npm install -g termbus@0.6.0'))).toBe(true)
    // no tailnet: the way back is <user>@<host>.local
    expect(remoteCmds(h.calls).find((c) => c.includes(' machine link '))).toContain('--peer-ssh me@ibrahims-macbook-pro.local')
  })

  it('a same-or-newer termbus without seat support is offered the update too', async () => {
    const h = harness({ remoteVersion: '0.6.1', seatless: true })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.questions.some((q) => /0\.6\.1 there has no multi-Mac support/.test(q))).toBe(true)
  })

  it('declining everything still registers the seat when termbus is there; the key is not authorized', async () => {
    const h = harness({ tailscale: 'missing', confirmAnswers: false })
    const reg = await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(reg.machines.mini).toBeDefined()
    expect(h.calls.some((c) => c.file === 'brew')).toBe(false)
    expect(() => readFileSync(join(h.home, '.ssh', 'authorized_keys'))).toThrow()
  })

  it('Remote Login off here: opens the Sharing pane and says what to switch on', async () => {
    const h = harness({ sshHere: false, pingOk: false })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.calls.some((c) => c.file === 'open' && c.args[0] === 'x-apple.systempreferences:com.apple.Sharing-Settings.extension')).toBe(true)
    expect(h.out.some((l) => /turn on "Remote Login"/.test(l))).toBe(true)
    expect(h.out.some((l) => /check mini → macbook-pro: FAILED/.test(l))).toBe(true)
  })

  it('refuses names that collide or are reserved', async () => {
    const h = harness()
    await expect(addMachine(h.deps, 'hq', 'x')).rejects.toThrow(/invalid seat name/)
    await expect(addMachine({ ...h.deps }, 'laptop', 'x', { selfName: 'laptop' })).rejects.toThrow(/this Mac's own name/)
  })
})

describe('machine add: host keys and the Automation prompt', () => {
  it('first contact accepts a new host key (accept-new, setup only) and prints its fingerprint', async () => {
    const h = harness({ hostKey: 'new' })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    const first = h.calls.find((c) => c.file === 'ssh')!
    expect(first.args.join(' ')).toContain('StrictHostKeyChecking=accept-new')
    expect(h.out.some((l) => l.includes("first contact: accepted aaron@mini's host key aaron-mini ED25519 SHA256:AbCdEf123"))).toBe(true)
  })

  it('the way back accepts this Mac’s key on first contact too, and says so', async () => {
    const h = harness()
    await addMachine(h.deps, 'mini', 'aaron@mini')
    const ping = h.calls.map((c) => c.args[c.args.length - 1] ?? '').find((c) => c.includes(' machine ping '))!
    expect(ping).toContain('--accept-new')
    expect(ping).toContain('--automation-wait 5') // a quick look first
    expect(h.out).toContain("mini accepted this Mac's host key on first contact: laptop.tail1234.ts.net ED25519 SHA256:Back999")
  })

  it('a CHANGED host key is refused with the MITM / reinstalled warning and the ssh-keygen -R hint', async () => {
    const h = harness({ hostKey: 'changed' })
    await expect(addMachine(h.deps, 'mini', 'aaron@mini')).rejects.toThrow(/NOT the one this Mac saved[\s\S]*intercepting[\s\S]*ssh-keygen -R mini/)
  })

  it('an allowed service needs nobody: one quick check each way, no prompt text', async () => {
    const h = harness()
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.out).toContain('iTerm2 on mini: the termbus service may control it')
    expect(h.out).toContain('iTerm2 on macbook-pro: the termbus service may control it')
    expect(h.out.some((l) => /click Allow/.test(l))).toBe(false)
    const autos = h.calls.map((c) => c.args[c.args.length - 1] ?? '').filter((c) => c.includes(' machine automation '))
    expect(autos).toHaveLength(1)
    expect(autos[0]).toContain('--wait 5')
  })

  it('a waiting service: the click is for "node" (the termbus service), not SSH; then it waits 90 s', async () => {
    const h = harness({ automation: ['waiting', 'ok'], backAutomation: ['waiting', 'denied'] })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.out.some((l) => l.startsWith(`On mini's screen, click Allow on '"node" wants to control iTerm2' (once — that is the termbus service, not SSH)`))).toBe(true)
    expect(h.out).toContain('iTerm2 on mini: the termbus service may control it')
    expect(h.out.some((l) => /On THIS Mac's screen, click Allow on '"node" wants to control iTerm2'/.test(l))).toBe(true)
    expect(h.out.some((l) => /iTerm2 on macbook-pro: the termbus service is DENIED/.test(l))).toBe(true)
    const long = h.calls.find((c) => (c.args[c.args.length - 1] ?? '').includes(' machine automation --json --wait 90'))!
    expect(long.opts?.timeoutMs).toBe(105_000)
    expect(h.out.filter((l) => l.includes('accepted this Mac')).length).toBe(1) // the fingerprint is said once
    expect(h.out.some((l) => /sshd-keygen-wrapper/.test(l))).toBe(false)
  })

  it('no service on the other Mac: says how to start it, and the direct check says so too', async () => {
    const h = harness({ service: 'down', automation: ['waiting', 'waiting'] })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    expect(h.out).toContain('termbus service not running on mini — start it there with `termbus snapshot --install` (in a terminal on that Mac)')
    expect(h.out.some((l) => /^termbus service not running on mini .*Asked directly instead: iTerm2 on mini: still waiting/.test(l))).toBe(true)
  })

  it('a remote install restarts its services through launchd (a signal), never kickstart from SSH', async () => {
    const h = harness({ remoteVersion: '0.5.1' })
    await addMachine(h.deps, 'mini', 'aaron@mini')
    const cmds = h.calls.filter((c) => c.file === 'ssh').map((c) => c.args[c.args.length - 1])
    expect(cmds.some((c) => c.includes('kickstart'))).toBe(false)
    expect(cmds.some((c) => c.includes('launchctl print gui/$(id -u)/$l') && c.includes('kill "$p"'))).toBe(true)
  })

  it('normal runtime ssh stays strict about host keys', async () => {
    const { sshOptions } = await import('../src/core/remote.js')
    expect(sshOptions('/d').join(' ')).not.toContain('StrictHostKeyChecking')
  })
})

describe('helpers', () => {
  it('compares versions numerically', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1)
    expect(compareVersions('0.5.1', '0.6.0')).toBe(-1)
    expect(compareVersions('0.6.0', '0.6.0')).toBe(0)
  })
  it('explains ssh failures in words a person can act on', () => {
    expect(explainSshFailure('m', 'ssh: connect to host m port 22: Connection refused').message).toMatch(/Remote Login/)
    expect(explainSshFailure('m', 'ssh: Could not resolve hostname m').kind).toBe('unreachable')
    expect(explainSshFailure('m', 'Permission denied (publickey)').kind).toBe('auth')
  })
  it('parses login-shell facts through rc-file noise', () => {
    expect(parseFacts('hello\n__TB__user=a\n__TB__home=/Users/a\n').home).toBe('/Users/a')
  })
})
