import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

const plistPath = (label: string) => join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const xmlUnescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

const real = (p: string): string | null => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

/**
 * The node to write into a plist. Homebrew's real path carries the version
 * (`/opt/homebrew/Cellar/node@22/22.23.5_1/bin/node`) and moves on every
 * `brew upgrade`; its `opt` link (`/opt/homebrew/opt/node@22/bin/node`) does
 * not. Used only when it is the very same binary.
 */
export function stableNodePath(execPath: string, resolve: (p: string) => string | null = real): string {
  const m = execPath.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/)
  if (!m) return execPath
  const opt = `${m[1]}/opt/${m[2]}/bin/node`
  const a = resolve(opt)
  return a !== null && a === resolve(execPath) ? opt : execPath
}

/** ProgramArguments of an installed plist (strings in order), or null. */
export function plistProgramArguments(plist: string): string[] | null {
  const m = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)
  if (!m) return null
  return [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) => xmlUnescape(x[1]))
}

/**
 * Keep an installed service exactly as it is when it still works: same
 * termbus, same arguments, a node that still exists. macOS ties the "may
 * control iTerm2" permission to the program it approved, so rewriting a
 * working service (a new node path after an update) can silently cost that
 * approval and leave every iTerm2 call waiting on a dialog.
 */
export function keepExisting(existing: string[] | null, want: { cliPath: string; args: string[] }, exists: (p: string) => boolean = existsSync, resolve = real): boolean {
  if (!existing || existing.length < 2) return false
  const [node, cli, ...args] = existing
  if (!exists(node) || !exists(cli)) return false
  const sameCli = cli === want.cliPath || (resolve(cli) !== null && resolve(cli) === resolve(want.cliPath))
  return sameCli && args.length === want.args.length && args.every((a, i) => a === want.args[i])
}

/** Run `termbus <args>` at login, restarted if it dies. Returns the log path. */
export async function installLaunchAgent(label: string, args: string[], logName: string): Promise<string> {
  const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url))
  const logPath = join(homedir(), '.termbus', logName)
  let existing: string[] | null = null
  try {
    existing = plistProgramArguments(readFileSync(plistPath(label), 'utf8'))
  } catch {
    // not installed
  }
  if (keepExisting(existing, { cliPath, args })) {
    // unchanged: leave the file and a running service alone; load it only if it is not loaded
    const loaded = await execFileP('launchctl', ['list', label]).then(() => true, () => false)
    if (!loaded) await execFileP('launchctl', ['load', '-w', plistPath(label)])
    return logPath
  }
  const program = [stableNodePath(process.execPath), cliPath, ...args].map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n')
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
${program}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>
</dict></plist>
`
  mkdirSync(join(homedir(), '.termbus'), { recursive: true })
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(plistPath(label), plist)
  await execFileP('launchctl', ['unload', plistPath(label)]).catch(() => {})
  await execFileP('launchctl', ['load', '-w', plistPath(label)])
  return logPath
}

export async function uninstallLaunchAgent(label: string): Promise<void> {
  await execFileP('launchctl', ['unload', plistPath(label)]).catch(() => {})
  rmSync(plistPath(label), { force: true })
}

/**
 * Shell line that makes launchd restart termbus's services with new code
 * WITHOUT `launchctl kickstart`: the service process is signalled and launchd
 * starts it again itself (KeepAlive). Used from SSH, where a restart issued
 * by the SSH session is suspected to leave the new process attributed to
 * sshd for macOS's Automation permission.
 */
export const RESTART_SERVICES_BY_SIGNAL =
  'for l in com.termbus.snapshot com.termbus.bridge; do ' +
  'p=$(launchctl print gui/$(id -u)/$l 2>/dev/null | awk \'/^\\tpid = /{print $3; exit}\'); ' +
  '[ -n "$p" ] && kill "$p"; done; true'

/**
 * Shell script: bring the termbus that the background service runs up to
 * `spec`, when it is not the termbus on PATH. The plist may name another
 * Node's install (nvm v22.17.1 while PATH is v22.23.4): `npm install -g` on
 * PATH never reaches it and the service silently stays on the old version.
 * It installs with THAT node's own npm (its sibling) and never touches the
 * plist, whose node is what macOS approved to control iTerm2. Prints one
 * `__TB__svc=<same|none|other|nonpm|updated|failed> …` line.
 * `spec` is inserted as is: `termbus@1.2.3` or `"$HOME/.termbus-x.tgz"`.
 */
export function serviceInstallUpdateScript(spec: string, label = 'com.termbus.snapshot'): string {
  return [
    `plist="$HOME/Library/LaunchAgents/${label}.plist"`,
    'if [ ! -f "$plist" ]; then echo "__TB__svc=none"; exit 0; fi',
    'node=$(plutil -extract ProgramArguments.0 raw -o - "$plist" 2>/dev/null)',
    'cli=$(plutil -extract ProgramArguments.1 raw -o - "$plist" 2>/dev/null)',
    'case "$cli" in */node_modules/termbus/dist/cli.js) ;; *) echo "__TB__svc=other $cli"; exit 0;; esac',
    'root=${cli%/termbus/dist/cli.js}',
    'pathroot=$(npm root -g 2>/dev/null)',
    'if [ -n "$pathroot" ] && [ "$(cd "$root" 2>/dev/null && pwd -P)" = "$(cd "$pathroot" 2>/dev/null && pwd -P)" ]; then echo "__TB__svc=same"; exit 0; fi',
    'bindir=$(dirname "$node")',
    'if [ ! -x "$bindir/npm" ]; then echo "__TB__svc=nonpm $root $node"; exit 0; fi',
    `if PATH="$bindir:$PATH" "$bindir/npm" install -g ${spec} >&2; then echo "__TB__svc=updated $root $node"; else echo "__TB__svc=failed $root $node"; fi`,
  ].join('\n')
}

/** The one line to show for the script's result, or null when there was nothing to do. */
export function describeServiceInstallUpdate(stdout: string, where = 'this Mac'): string | null {
  const m = stdout.match(/^__TB__svc=(\w+)(?: (\S+))?(?: (\S+))?/m)
  if (!m) return `could not check which termbus the background service on ${where} runs`
  const [, what, root, node] = m
  switch (what) {
    case 'updated':
      return `the background service on ${where} runs the termbus in ${root} (node ${node}), not the one on PATH — updated it there too, keeping its node`
    case 'failed':
      return `the background service on ${where} runs the termbus in ${root} (node ${node}), not the one on PATH — updating it there FAILED (see above); run: PATH="${node.replace(/\/node$/, '')}:$PATH" npm install -g termbus`
    case 'nonpm':
      return `the background service on ${where} runs the termbus in ${root} with node ${node}, which has no npm beside it — update that install by hand`
    case 'other':
      return `the background service on ${where} runs ${root ?? 'an unusual path'} — not updated`
    default:
      return null // same install as PATH, or no service
  }
}
