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
