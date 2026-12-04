import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TermbusError } from '../core/errors.js'

/**
 * The Windows host's own packages: node-pty (ConPTY; ships Windows binaries,
 * nothing to compile) and xterm's headless screen. They are installed on the
 * PC by `termbus host install`, into the host folder, not as termbus
 * dependencies: a Mac never downloads them.
 */

export const HOST_PACKAGES: Record<string, string> = {
  'node-pty': '1.1.0',
  '@xterm/headless': '6.0.0',
  '@xterm/addon-serialize': '0.14.0',
}

/** ~/.termbus/host, or TERMBUS_HOST_DIR (e.g. on a data drive). */
export function hostDir(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.TERMBUS_HOST_DIR ?? join(home, '.termbus', 'host')
}

// The parts of the three packages the host uses (their own types are not installed on a Mac).
export interface IPty {
  readonly pid: number
  onData(cb: (d: string) => void): { dispose(): void }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void }
  write(d: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export interface PtyModule {
  spawn(file: string, args: string[], opts: { name?: string; cols: number; rows: number; cwd?: string; env?: Record<string, string>; useConpty?: boolean }): IPty
}

export interface HeadlessTerminal {
  readonly cols: number
  readonly rows: number
  readonly buffer: { active: { baseY: number; length: number; getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined } }
  write(d: string, cb?: () => void): void
  resize(cols: number, rows: number): void
  onTitleChange(cb: (t: string) => void): { dispose(): void }
  loadAddon(a: unknown): void
  dispose(): void
}

export interface HostDeps {
  pty: PtyModule
  Terminal: new (o: { cols: number; rows: number; scrollback?: number; allowProposedApi?: boolean }) => HeadlessTerminal
  SerializeAddon: new () => { serialize(o?: { scrollback?: number }): string }
}

export function hostDepsInstalled(dir = hostDir()): boolean {
  return Object.keys(HOST_PACKAGES).every((p) => existsSync(join(dir, 'node_modules', ...p.split('/'), 'package.json')))
}

export function loadHostDeps(dir = hostDir()): HostDeps {
  if (!hostDepsInstalled(dir)) throw new TermbusError(`the termbus host's packages are not installed in ${dir} — run \`termbus host install\``)
  const req = createRequire(join(dir, 'package.json'))
  return {
    pty: req('node-pty') as PtyModule,
    Terminal: (req('@xterm/headless') as { Terminal: HostDeps['Terminal'] }).Terminal,
    SerializeAddon: (req('@xterm/addon-serialize') as { SerializeAddon: HostDeps['SerializeAddon'] }).SerializeAddon,
  }
}

/** npm install of the pinned packages into the host folder (idempotent). */
export function installHostDeps(dir = hostDir(), log: (l: string) => void = () => {}): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'termbus-host', private: true, dependencies: HOST_PACKAGES }, null, 2)}\n`)
  if (hostDepsInstalled(dir)) return
  log(`installing ${Object.entries(HOST_PACKAGES).map(([p, v]) => `${p}@${v}`).join(', ')} into ${dir}…`)
  // npm is npm.cmd on Windows: a .cmd needs a shell to start
  const r = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, shell: process.platform === 'win32', encoding: 'utf8' })
  if (r.status !== 0) throw new TermbusError(`npm install in ${dir} failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-1)[0] ?? ''}`)
}
