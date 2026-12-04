#!/usr/bin/env node
import { decodeArgv64 } from './core/argv64.js'
import { TermbusError } from './core/errors.js'

const HELP = `termbus — talk between terminal panes (iTerm2)

Usage:
  termbus list [--json] [--here]           panes: label, occupant, busy state (every Mac you added; --here = this one)
  termbus check <target> [--lines N]       read a pane's screen
  termbus send <target> <text> [--raw] [--no-submit] [--queue] [--wait] [--timeout S] [--force] [--plain]
  termbus ask <target> <prompt> [--timeout S] [--mailbox] [--queue] [--wait] [--force] [--plain]
  termbus ask --batch '{"target":"prompt",...}' [--timeout S] [--mailbox]
  termbus broadcast <@dept|@all|a,b,c> <text>  one message to many agents (busy ones get it queued)
  termbus dept list|create|add|remove|rename|delete   group agents into departments
  termbus mark <target> <kind> / unmark <target>      treat a pane's program as an agent kind
  termbus watch [target ...] [--interval S] [--notify] [--push <target>]
  termbus bridge --relay <url> --secret <s>  connect this Mac to termbus-hq
  termbus restore [--dry-run] [--list]     reopen agents from before a restart, each resuming its conversation
  termbus restore --on <machine>           reopen a snapshot's agents on another Mac
  termbus machine add <name> <ssh-target>  connect another Mac (or another user on this one); also list/remove/name
  termbus move <pane> <machine>            continue a claude/codex conversation on another Mac (branch, transcript, memory)
  termbus spawn <machine|here> --cwd <dir> --prompt "…"   start a NEW claude/codex session with a task (--worktree, --notify; see spawn --help)
  termbus host install|status|show <target>   Windows: the host that owns this PC's panes (see host --help)
  termbus endpoint add <name> --exec "<cmd>" [--on <machine>]   message a program (a bot) as bot:<name>; also list/remove
  termbus memory share [path|--global]     share a project's Claude memory with your other Macs (status/sync/unshare)
  termbus snapshot [--uninstall]           agents are remembered automatically; this saves now (or turns it off)
  termbus update                           install the latest termbus and restart its background services (also: --update)
  termbus --version                        print the installed version
  termbus whoami                           this pane's identity
  termbus install-skill                    install the Claude Code skill

Busy panes: the default refuses busy agent panes. Pick one of:
  --queue  deliver now into a busy agent's native input queue (it sees it mid-turn)
  --wait   poll until the pane is idle, then deliver (also waits out shell commands)
  --force  interrupt regardless

Permission prompts: agents stopped at a dialog show STATE "input!" in list.
ask surfaces them (exit 5) with instructions; --on-permission approve|return|fail
sets the policy (approve presses Enter for you — opt-in, use with care).
watch alerts when a pane needs attention (--notify macOS banner, --push <pane>
queues a heads-up message to a supervisor pane).

Agents: claude, codex and devin are built in (devin state detection is
preliminary); more types go in ~/.termbus/agents.json — see the README.

Targets: session id, label (w1.t2.p1), tty (ttys009), title substring, or "self".
Another Mac: <machine>:<target> (mini:w1.t2.p1). Unprefixed = this Mac.
Endpoints (programs, not panes): bot:<name>, mini:bot:<name> — send only; never part of @all.
Groups (send/broadcast): @<department>, @all (every agent but you), or a,b,c;
on another Mac: @all@mini, @api@mini; everywhere: @all@*.
Never re-send after a timeout — use \`termbus check\` and keep waiting.`

async function main(): Promise<void> {
  const [cmd, ...rest] = decodeArgv64(process.argv.slice(2))
  await (await import('./restore/autosave.js')).ensureAutosave(cmd, rest)
  switch (cmd) {
    case 'list':
      return (await import('./commands/list.js')).cmdList(rest)
    case 'check':
      return (await import('./commands/check.js')).cmdCheck(rest)
    case 'send':
      return (await import('./commands/send.js')).cmdSend(rest)
    case 'watch':
      return (await import('./commands/watch.js')).cmdWatch(rest)
    case 'bridge':
      return (await import('./commands/bridge.js')).cmdBridge(rest)
    case 'ask':
      return (await import('./commands/ask.js')).cmdAsk(rest)
    case 'broadcast':
      return (await import('./commands/broadcast.js')).cmdBroadcast(rest)
    case 'dept':
    case 'department':
      return (await import('./commands/dept.js')).cmdDept(rest)
    case 'mark':
      return (await import('./commands/mark.js')).cmdMark(rest)
    case 'unmark':
      return (await import('./commands/mark.js')).cmdUnmark(rest)
    case 'endpoint':
    case 'endpoints':
      return (await import('./commands/endpoint.js')).cmdEndpoint(rest)
    case 'machine':
    case 'machines':
      return (await import('./commands/machine.js')).cmdMachine(rest)
    case 'seat':
      return (await import('./commands/machine.js')).cmdSeat(rest)
    case 'move':
      return (await import('./commands/move.js')).cmdMove(rest)
    case 'trust':
      return (await import('./commands/trust.js')).cmdTrust(rest)
    case 'spawn':
      return (await import('./commands/spawn.js')).cmdSpawn(rest)
    case 'host':
      return (await import('./commands/host.js')).cmdHost(rest)
    case 'spawn-watch':
      return (await import('./commands/spawn.js')).cmdSpawnWatch(rest)
    case 'open-agent':
      return (await import('./commands/move.js')).cmdOpenAgent(rest)
    case 'memory':
      return (await import('./commands/memory.js')).cmdMemory(rest)
    case 'snapshot':
      return (await import('./commands/snapshot.js')).cmdSnapshot(rest)
    case 'restore':
      return (await import('./commands/restore.js')).cmdRestore(rest)
    case 'update':
    case '--update':
      return (await import('./commands/update.js')).cmdUpdate(rest)
    case 'whoami':
      return (await import('./commands/whoami.js')).cmdWhoami()
    case 'install-skill':
      return (await import('./commands/install-skill.js')).cmdInstallSkill()
    case '--version':
    case '-v':
    case 'version': {
      const { readFileSync } = await import('node:fs')
      const { join } = await import('node:path')
      const { packageRoot } = await import('./commands/install-skill.js')
      console.log((JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version: string }).version)
      // stdout stays the bare version (other Macs read it); a mismatch goes to stderr
      const w = await (await import('./service/version.js')).serviceVersionMismatch().catch(() => null)
      if (w) console.error(`termbus: ${w}`)
      return
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP)
      return
    default:
      console.error(`termbus: unknown command "${cmd}"\n`)
      console.log(HELP)
      process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  if (err instanceof TermbusError) {
    console.error(`termbus: ${err.message}`)
    process.exit(err.exitCode)
  }
  throw err
})
