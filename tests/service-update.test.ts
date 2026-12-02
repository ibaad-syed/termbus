import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describeServiceInstallUpdate, serviceInstallUpdateScript } from '../src/core/launchd.js'
import { rememberVersion } from '../src/commands/machine.js'
import { loadRegistry, saveRegistry } from '../src/core/machines.js'
import { serviceVersionMismatch } from '../src/service/version.js'
import { startServiceServer } from '../src/service/server.js'

/** A home with the service's plist naming nodeA's termbus, while PATH's npm is nodeB's. */
function world(o: { sameRoot?: boolean; npmBeside?: boolean; npmFails?: boolean } = {}) {
  const t = mkdtempSync(join(tmpdir(), 'tbu-'))
  const home = join(t, 'home')
  const nodeA = join(t, 'nodeA')
  const nodeB = o.sameRoot ? nodeA : join(t, 'nodeB')
  const cli = join(nodeA, 'lib', 'node_modules', 'termbus', 'dist', 'cli.js')
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  mkdirSync(join(nodeA, 'bin'), { recursive: true })
  mkdirSync(join(nodeB, 'lib', 'node_modules'), { recursive: true })
  mkdirSync(join(cli, '..'), { recursive: true })
  writeFileSync(cli, '')
  writeFileSync(join(nodeA, 'bin', 'node'), '')
  const log = join(t, 'npm-a.log')
  if (o.npmBeside !== false) {
    writeFileSync(join(nodeA, 'bin', 'npm'), `#!/bin/sh\necho "$@ PATH0=$(echo $PATH | cut -d: -f1)" > "${log}"\nexit ${o.npmFails ? 1 : 0}\n`)
    chmodSync(join(nodeA, 'bin', 'npm'), 0o755)
  }
  const pathbin = join(t, 'pathbin')
  mkdirSync(pathbin)
  writeFileSync(join(pathbin, 'npm'), `#!/bin/sh\n[ "$1" = root ] && echo "${join(nodeB, 'lib', 'node_modules')}"\n`)
  chmodSync(join(pathbin, 'npm'), 0o755)
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.termbus.snapshot</string>
  <key>ProgramArguments</key><array>
    <string>${join(nodeA, 'bin', 'node')}</string>
    <string>${cli}</string>
    <string>snapshot</string>
  </array>
</dict></plist>
`
  const plistPath = join(home, 'Library', 'LaunchAgents', 'com.termbus.snapshot.plist')
  writeFileSync(plistPath, plist)
  const run = (spec = 'termbus@latest') =>
    spawnSync('/bin/sh', ['-c', serviceInstallUpdateScript(spec)], { encoding: 'utf8', env: { HOME: home, PATH: `${pathbin}:/usr/bin:/bin` } })
  return { run, log, nodeA, plistPath, plist, home }
}

// plutil (reads the launchd plist) exists only on macOS
describe.skipIf(process.platform !== 'darwin')('updating the termbus the service runs (macOS only: needs plutil)', () => {
  it('another Node’s install: updated with THAT node’s npm, plist untouched', () => {
    const w = world()
    const r = w.run()
    expect(r.stdout).toMatch(/^__TB__svc=updated .*nodeA\/lib\/node_modules .*nodeA\/bin\/node$/m)
    expect(readFileSync(w.log, 'utf8').trim()).toBe(`install -g termbus@latest PATH0=${join(w.nodeA, 'bin')}`)
    expect(readFileSync(w.plistPath, 'utf8')).toBe(w.plist)
    expect(describeServiceInstallUpdate(r.stdout)).toMatch(/not the one on PATH — updated it there too, keeping its node/)
  })
  it('the same install as PATH: nothing to do, nothing said', () => {
    const r = world({ sameRoot: true }).run()
    expect(r.stdout.trim()).toBe('__TB__svc=same')
    expect(describeServiceInstallUpdate(r.stdout)).toBeNull()
  })
  it('no service, no npm beside its node, a failed install: each said plainly', () => {
    const w = world()
    spawnSync('rm', [w.plistPath])
    expect(w.run().stdout.trim()).toBe('__TB__svc=none')
    expect(world({ npmBeside: false }).run().stdout).toMatch(/^__TB__svc=nonpm /m)
    const f = world({ npmFails: true }).run()
    expect(describeServiceInstallUpdate(f.stdout)).toMatch(/FAILED/)
  })
  it('a local tgz spec is passed through for the shell to expand', () => {
    const w = world()
    w.run('"$HOME/.termbus-termbus-0.6.2.tgz"')
    expect(readFileSync(w.log, 'utf8')).toContain(`install -g ${w.home}/.termbus-termbus-0.6.2.tgz`)
  })
})

describe('versions', () => {
  const closers: Array<() => void> = []
  afterEach(() => closers.splice(0).forEach((c) => c()))

  it('warns when the running service is another version than the CLI', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tbv-')), 'a.sock')
    const s = await startServiceServer(path, { backend: () => ({}) as never, automation: async () => ({ status: 'ok' }), version: '0.6.1', restart: () => {} })
    closers.push(() => s.close())
    expect(await serviceVersionMismatch('0.6.2', path)).toMatch(/service on this Mac runs 0\.6\.1, this command is 0\.6\.2/)
    expect(await serviceVersionMismatch('0.6.1', path)).toBeNull()
    expect(await serviceVersionMismatch('0.6.2', '/nonexistent/x.sock')).toBeNull()
  })

  it('a seat that answers refreshes its stored version', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'tbr-')), 'machines.json')
    saveRegistry({ v: 1, self: { name: 'laptop', seat: 'a@b' }, machines: { mini: { ssh: 'm', home: '/Users/m', version: '0.6.1' } } }, f)
    rememberVersion('mini', '0.6.2', f)
    expect(loadRegistry(f)!.machines.mini.version).toBe('0.6.2')
    rememberVersion('ghost', '9', f) // unknown seat: no change, no error
    expect(Object.keys(loadRegistry(f)!.machines)).toEqual(['mini'])
  })
})
