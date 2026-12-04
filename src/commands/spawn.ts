import { spawn as spawnChild, execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { detectBackend } from '../backends/detect.js'
import type { WindowsHostBackend } from '../backends/winhost.js'
import { readConfig } from '../core/config.js'
import { paneState, isAgentKind } from '../core/delivery.js'
import { buildEnvelope, detectSenderKind, envelopeId, type Sender } from '../core/envelope.js'
import { TermbusError } from '../core/errors.js'
import { seatLabel, splitSeatTarget, type Registry } from '../core/machines.js'
import { agentProcessForTty, occupantForPane } from '../core/occupant.js'
import { extractPlacement, normalizePlacement, placementArgs, resolvePlacement, describePlacement } from '../core/placement.js'
import { parseRemoteJson, runTermbus } from '../core/remote.js'
import { forwardedSender, remoteContext, seatRegistry, SENDER_OPTIONS } from '../core/seats.js'
import {
  finishedNotice,
  insideRoots,
  MAX_SPAWN_PROMPT,
  newClaudeSessionId,
  parseExtraFlags,
  screenTail,
  spawnArgv,
  spawnLine,
  watchStep,
  windowsAgentLine,
  worktreeDir,
  type SpawnKind,
} from '../core/spawn-task.js'
import { claudeTrustedBy, codexTrustedBy, setClaudeTrust, setCodexTrust } from '../core/trust.js'
import { probeAgentIdentity } from '../restore/identity.js'
import { launchScript, shellQuote } from '../restore/resume-command.js'
import { snapshotFile } from '../restore/capture.js'
import { openPlaced, targetPlacement } from './move.js'
import { mapPath } from '../move/transfer.js'

const execFileP = promisify(execFile)

const USAGE = `usage: termbus spawn <machine|here> --cwd <dir> (--prompt "<task>" | --prompt-file <path|->)
         [--kind claude|codex|shell] [--worktree <branch> [--base <ref>]] [--in-checkout]
         [--window | --tab [<window>] | --split <pane> [--horizontal]] [--title <t>]
         [--flags "<extra agent flags>"] [--trust] [--notify <target>] [--json]
Starts a NEW claude (default) or codex session in <dir> on that Mac, with the task
as its first message, and prints where it runs (label, session id, tty).
  --kind shell         a plain shell pane in <dir> (PowerShell on Windows); --prompt, if
                       given, is a command it runs
  --worktree <branch>  run in <repo>/.worktrees/<branch> (made with git worktree add;
                       a new branch starts at --base, default the checkout's HEAD)
  --in-checkout        allow running in a repo's main checkout (refused by default)
  --flags "..."        extra agent flags, e.g. "--model opus" (none by default:
                       the session asks before running tools unless you pass
                       --dangerously-skip-permissions here yourself)
  --trust              mark <dir> trusted for the agent there, so it does not stop at
                       "Is this a project you trust?" (otherwise an untrusted folder asks)
  --notify <target>    when the session finishes its turn, exits or stops at a prompt,
                       send a termbus message to <target> (a pane or bot:<name>; names
                       without a machine are this Mac's)`

interface SpawnResult {
  machine: string
  label: string
  paneId: string
  tty: string
  kind: SpawnKind | 'shell'
  sessionId: string | null
  cwd: string
  trusted: boolean
  worktree: string | null
  placement: string
  notify: string | null
}

export async function cmdSpawn(argv: string[]): Promise<void> {
  const ex = extractPlacement(argv, {
    required: 1,
    valued: ['--cwd', '--prompt', '--prompt-file', '--kind', '--worktree', '--base', '--title', '--flags', '--notify', '--sender', '--sender-kind'],
  })
  const { values, positionals } = parseArgs({
    args: ex.rest,
    options: {
      cwd: { type: 'string' },
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      kind: { type: 'string' },
      worktree: { type: 'string' },
      base: { type: 'string' },
      'in-checkout': { type: 'boolean' },
      title: { type: 'string' },
      flags: { type: 'string' },
      trust: { type: 'boolean' },
      notify: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      ...SENDER_OPTIONS,
    },
    allowPositionals: true,
  })
  const where = positionals[0]
  if (values.help || !where) {
    console.log(USAGE)
    if (!values.help) process.exitCode = 1
    return
  }
  if (positionals.length > 1) throw new TermbusError(`spawn takes one machine, got: ${positionals.join(' ')} — quote the task: --prompt "…"`, 2)
  const kind = (values.kind ?? 'claude') as SpawnKind | 'shell'
  if (kind !== 'claude' && kind !== 'codex' && kind !== 'shell') throw new TermbusError(`--kind must be claude, codex or shell, got "${values.kind}"`, 2)
  if (kind === 'shell' && (values.flags || values.trust || values.notify)) throw new TermbusError('--flags, --trust and --notify are for agents, not --kind shell', 2)
  if (!values.cwd) throw new TermbusError('spawn needs --cwd <dir> (a folder on the Mac it runs on)', 2)
  if (values.prompt !== undefined && values['prompt-file'] !== undefined) throw new TermbusError('pick one of --prompt and --prompt-file', 2)
  const prompt =
    values['prompt-file'] !== undefined
      ? readFileSync(values['prompt-file'] === '-' ? 0 : values['prompt-file'], 'utf8')
      : (values.prompt ?? '')
  if (!prompt.trim() && kind !== 'shell') throw new TermbusError('spawn needs a task: --prompt "<task>" or --prompt-file <path>', 2)
  if (prompt.length > MAX_SPAWN_PROMPT) throw new TermbusError(`the task is ${prompt.length} characters; the limit is ${MAX_SPAWN_PROMPT} — put it in a file there and point the agent at it`, 2)
  if (values.base && !values.worktree) throw new TermbusError('--base goes with --worktree', 2)
  if (kind !== 'shell') parseExtraFlags(kind, values.flags) // refuse bad flags here, before anything opens

  const reg = seatRegistry()
  const machine = where.toLowerCase()
  const local = machine === 'here' || !reg || machine === reg.self.name || machine === reg.self.seat.toLowerCase()
  const notify = values.notify ? qualifyNotify(reg, values.notify) : null

  if (local) {
    const sender = forwardedSender(values) ?? (await localSender(reg))
    const r = await spawnHere({
      kind,
      cwd: values.cwd,
      prompt,
      worktree: values.worktree ?? null,
      base: values.base ?? null,
      inCheckout: !!values['in-checkout'],
      flags: values.flags,
      trust: !!values.trust,
      title: values.title ?? null,
      notify,
      placement: ex.placement,
      sender,
      reg,
    })
    print(r, !!values.json)
    return
  }

  if (!reg?.machines[machine]) throw new TermbusError(`no machine "${machine}" — see \`termbus machine list\` (or use "here")`, 2)
  // its window/pane names are checked there before anything opens
  const placed = await targetPlacement(reg, machine, ex.placement)
  const me = await localSender(reg)
  // `--cwd ~/x` was expanded by this Mac's shell: the same place under that Mac's home
  const cwd = mapPath(values.cwd, homedir(), reg.machines[machine].home)
  const remoteArgv = [
    'spawn', 'here', '--json',
    '--cwd', cwd,
    '--prompt-file', '-',
    '--kind', kind,
    '--sender', me.label, '--sender-kind', me.kind,
    ...(placed.kind === 'window' || placed.kind === 'tab-no-window' ? ['--window'] : placementArgs(placed)),
    ...(values.worktree ? ['--worktree', values.worktree] : []),
    ...(values.base ? ['--base', values.base] : []),
    ...(values['in-checkout'] ? ['--in-checkout'] : []),
    ...(values.title ? ['--title', values.title] : []),
    ...(values.flags ? ['--flags', values.flags] : []),
    ...(values.trust ? ['--trust'] : []),
    ...(notify ? ['--notify', notify] : []),
  ]
  const res = await runTermbus(remoteContext(reg), machine, remoteArgv, { input: prompt, timeoutMs: 90_000 })
  if (res.code !== 0) {
    const msg = res.stderr.trim() || res.stdout.trim()
    if (/Unknown (option|command)|unknown command.*spawn/i.test(msg)) {
      throw new TermbusError(`termbus on "${machine}" is too old for spawn — run \`termbus update\` there`, res.code)
    }
    throw new TermbusError(msg.replace(/^termbus: /, '') || `spawn on ${machine} failed (exit ${res.code})`, res.code)
  }
  print(parseRemoteJson<SpawnResult>(machine, res), !!values.json)
}

function print(r: SpawnResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(r))
    return
  }
  console.log(`spawned ${r.kind} ${r.label} ${r.placement}${r.sessionId ? ` — session ${r.sessionId}` : ''}`)
  console.log(`  cwd ${r.cwd}${r.worktree ? ` (worktree, branch ${r.worktree})` : ''}  tty ${r.tty}`)
  if (!r.trusted && r.kind !== 'shell') console.log(`  the folder is not trusted for ${r.kind} there: it will ask "Is this a project you trust?" first (--trust to mark it)`)
  if (r.notify) console.log(`  ${r.notify} gets a message when it finishes, exits or stops at a prompt`)
  console.log(`  follow it with: termbus check ${r.label}   ·   termbus send ${r.label} "…" --queue`)
}

async function localSender(reg: Registry | null): Promise<Sender> {
  const self = await detectBackend()
    .listPanes()
    .then((p) => p.find((x) => x.isSelf)?.label ?? 'external')
    .catch(() => 'external')
  return { label: seatLabel(reg, self), kind: await detectSenderKind() }
}

/** A notify target with no machine is the caller's own: give it the caller's prefix so the spawned Mac reaches it. */
function qualifyNotify(reg: Registry | null, target: string): string {
  if (!reg) return target
  if (splitSeatTarget(reg, target).machine) return target
  if (target.startsWith(`${reg.self.name}:`)) return target
  return `${reg.self.name}:${target}`
}

interface HereOptions {
  /** shell: a plain shell pane in cwd; the prompt, if any, is a command it runs */
  kind: SpawnKind | 'shell'
  cwd: string
  prompt: string
  worktree: string | null
  base: string | null
  inCheckout: boolean
  flags: string | undefined
  trust: boolean
  title: string | null
  notify: string | null
  placement: ReturnType<typeof extractPlacement>['placement']
  sender: Sender
  reg: Registry | null
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout.trim()
}

/** null when `dir` is not in a git work tree. */
async function gitPlace(dir: string): Promise<{ top: string; linked: boolean; mainRoot: string } | null> {
  try {
    const [gitDir, common, top] = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])).split('\n')
    return { top, linked: gitDir !== common, mainRoot: dirname(common) }
  } catch {
    return null
  }
}

async function prepareWorktree(dir: string, branch: string, base: string | null): Promise<string> {
  const place = await gitPlace(dir)
  if (!place) throw new TermbusError(`--worktree: ${dir} is not in a git repository`, 2)
  try {
    await git(dir, ['check-ref-format', '--branch', branch])
  } catch {
    throw new TermbusError(`--worktree: "${branch}" is not a valid branch name`, 2)
  }
  const path = worktreeDir(place.mainRoot, branch)
  const list = await git(place.mainRoot, ['worktree', 'list', '--porcelain'])
  const entry = list.split('\n\n').find((b) => b.split('\n')[0] === `worktree ${path}`)
  if (entry) {
    if (!entry.includes(`branch refs/heads/${branch}`)) throw new TermbusError(`${path} already exists on another branch — pick another --worktree name`, 2)
    return path // the same worktree again: reuse it
  }
  if (existsSync(path)) throw new TermbusError(`${path} exists but is not a worktree of this repo — move it away first`, 2)
  let exists = true
  try {
    await git(place.mainRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  } catch {
    exists = false
  }
  if (exists && base) throw new TermbusError(`branch ${branch} already exists — --base is only for a new branch`, 2)
  try {
    if (exists) await git(place.mainRoot, ['worktree', 'add', path, branch])
    else await git(place.mainRoot, ['worktree', 'add', '-b', branch, path, ...(base ? [base] : [])])
  } catch (e) {
    const msg = (e as { stderr?: string }).stderr?.trim().split('\n').pop() ?? String(e)
    throw new TermbusError(`git worktree add failed: ${msg}`, 1)
  }
  return path
}

async function spawnHere(o: HereOptions): Promise<SpawnResult> {
  const home = realpathSync(homedir())
  let cwd: string
  const asked = o.cwd === '~' ? homedir() : o.cwd.startsWith('~/') ? join(homedir(), o.cwd.slice(2)) : o.cwd
  try {
    cwd = realpathSync(asked)
  } catch {
    throw new TermbusError(`no such folder on this Mac: ${o.cwd}`, 2)
  }
  if (!statSync(cwd).isDirectory()) throw new TermbusError(`not a folder: ${o.cwd}`, 2)
  const roots = [home, ...(readConfig().spawnRoots ?? []).flatMap((r) => {
    try {
      return [realpathSync(r)]
    } catch {
      return []
    }
  })]
  if (!insideRoots(cwd, roots)) {
    throw new TermbusError(`--cwd must be inside your home folder (${home})${roots.length > 1 ? ` or ${roots.slice(1).join(', ')}` : ''} — more folders go in ~/.termbus/config.json "spawnRoots"`, 2)
  }
  if (o.worktree) cwd = await prepareWorktree(cwd, o.worktree, o.base)
  else if (!o.inCheckout) {
    const place = await gitPlace(cwd)
    if (place && !place.linked) {
      throw new TermbusError(
        `${cwd} is inside the main checkout of ${place.top} — a worker there would change your working copy. ` +
          'Use --worktree <branch> (a separate worktree), or --in-checkout if you really mean it',
        2,
      )
    }
  }
  const kind = o.kind
  if (kind === 'shell') return shellHere(o, cwd)
  const flags = parseExtraFlags(kind, o.flags)

  if (o.trust) {
    if (kind === 'claude') setClaudeTrust(cwd)
    else setCodexTrust(cwd)
  }
  const trusted = !!(kind === 'claude' ? claudeTrustedBy(cwd) : codexTrustedBy(cwd))

  const sessionId = kind === 'claude' ? newClaudeSessionId() : null
  const first = `${buildEnvelope(o.sender, envelopeId())} ${o.prompt.trimStart()}`
  const backend = detectBackend()
  const placement = normalizePlacement(o.placement ?? { kind: 'window' }, o.reg, null)
  const where = placement.kind === 'window' ? ({ kind: 'window' } as const) : resolvePlacement(await backend.listPanes(), placement, 'this Mac')
  let paneId: string
  if (process.platform === 'win32') {
    // the host runs it in a PowerShell pane and types the task in when the composer is up
    const command = readConfig().agentCommands?.[kind] ?? kind
    paneId = await openPlaced(backend, where, { command: windowsAgentLine(command, flags, sessionId), cwd, firstMessage: { kind: kind, text: first } })
  } else {
    const line = spawnLine(cwd, spawnArgv(kind, first, flags, sessionId))
    const launchDir = join(dirname(snapshotFile()), 'launch')
    mkdirSync(launchDir, { recursive: true, mode: 0o700 })
    const script = join(launchDir, `spawn-${envelopeId()}.sh`)
    writeFileSync(script, launchScript(userInfo().shell || process.env.SHELL || '/bin/zsh', line), { mode: 0o700 })
    chmodSync(script, 0o700)
    paneId = await openPlaced(backend, where, { command: /\s/.test(script) ? `"${script}"` : script })
  }
  if (o.title && where.kind !== 'split') await backend.setTabTitles?.([{ paneId, title: o.title }]).catch(() => [])

  const pane = (await backend.listPanes()).find((p) => p.id === paneId)
  const label = seatLabel(o.reg, pane?.label ?? paneId)
  const tty = pane?.tty ?? ''
  let id = sessionId
  if (!id && pane) id = await codexSessionFor(backend, paneId, pane.tty)

  if (o.notify && pane) startWatcher({ paneId, label, kind, sessionId: id, cwd, notify: o.notify })

  return {
    machine: o.reg?.self.name ?? 'here',
    label,
    paneId,
    tty,
    kind,
    sessionId: id,
    cwd,
    trusted,
    worktree: o.worktree,
    placement: describePlacement(where, o.reg?.self.name ?? 'this Mac'),
    notify: o.notify,
  }
}

/** `--kind shell`: a plain shell pane in cwd (PowerShell on Windows), running the prompt as a command if there is one. */
async function shellHere(o: HereOptions, cwd: string): Promise<SpawnResult> {
  const backend = detectBackend()
  const placement = normalizePlacement(o.placement ?? { kind: 'window' }, o.reg, null)
  const where = placement.kind === 'window' ? ({ kind: 'window' } as const) : resolvePlacement(await backend.listPanes(), placement, 'this Mac')
  const command = o.prompt.trim()
  let paneId: string
  if (process.platform === 'win32') {
    paneId = await openPlaced(backend, where, { cwd, ...(command ? { command } : {}) })
  } else {
    const userShell = userInfo().shell || process.env.SHELL || '/bin/zsh'
    const launchDir = join(dirname(snapshotFile()), 'launch')
    mkdirSync(launchDir, { recursive: true, mode: 0o700 })
    const script = join(launchDir, `spawn-${envelopeId()}.sh`)
    writeFileSync(script, launchScript(userShell, `cd ${shellQuote(cwd)}${command ? `\n${command}` : ''}`), { mode: 0o700 })
    chmodSync(script, 0o700)
    paneId = await openPlaced(backend, where, { command: /\s/.test(script) ? `"${script}"` : script })
  }
  if (o.title && where.kind !== 'split') await backend.setTabTitles?.([{ paneId, title: o.title }]).catch(() => [])
  const pane = (await backend.listPanes()).find((p) => p.id === paneId)
  return {
    machine: o.reg?.self.name ?? 'here',
    label: seatLabel(o.reg, pane?.label ?? paneId),
    paneId,
    tty: pane?.tty ?? '',
    kind: 'shell',
    sessionId: null,
    cwd,
    trusted: true,
    worktree: o.worktree,
    placement: describePlacement(where, o.reg?.self.name ?? 'this Mac'),
    notify: null,
  }
}

/** Codex picks its own thread id: read it from the running process (up to ~30 s; its pane title helps find it). */
async function codexSessionFor(backend: ReturnType<typeof detectBackend>, paneId: string, tty: string): Promise<string | null> {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    const proc = await agentProcessForTty(tty).catch(() => null)
    if (proc?.kind !== 'codex') continue
    const title = (await backend.listPanes().catch(() => [])).find((p) => p.id === paneId)?.title
    const id = await probeAgentIdentity('codex', proc.pid, { paneTitle: title }).catch(() => null)
    if (id?.sessionId) return id.sessionId
  }
  return null
}

interface WatchArgs {
  paneId: string
  label: string
  kind: SpawnKind
  sessionId: string | null
  cwd: string
  notify: string
}

/** A detached `termbus spawn-watch` that outlives this command (and the SSH session that ran it). */
function startWatcher(w: WatchArgs): void {
  if (process.platform === 'win32') {
    const argv = ['spawn-watch', '--pane', w.paneId, '--label', w.label, '--kind', w.kind, '--cwd', w.cwd, '--notify', w.notify, ...(w.sessionId ? ['--session', w.sessionId] : [])]
    void (detectBackend() as WindowsHostBackend).runDetached(argv).catch(() => undefined)
    return
  }
  const child = spawnChild(
    process.execPath,
    [process.argv[1], 'spawn-watch', '--pane', w.paneId, '--label', w.label, '--kind', w.kind, '--cwd', w.cwd, '--notify', w.notify, ...(w.sessionId ? ['--session', w.sessionId] : [])],
    { detached: true, stdio: 'ignore' },
  )
  child.unref()
}

const WATCH_POLL_MS = 2000
const WATCH_LIMIT_MS = 24 * 3600_000

/** Internal: watch a spawned pane and tell `--notify` when the worker stops. */
export async function cmdSpawnWatch(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      pane: { type: 'string' },
      label: { type: 'string' },
      kind: { type: 'string' },
      cwd: { type: 'string' },
      notify: { type: 'string' },
      session: { type: 'string' },
    },
  })
  if (!values.pane || !values.notify || !values.label) throw new TermbusError('spawn-watch is internal (started by spawn --notify)')
  const backend = detectBackend()
  const base = { label: values.label, kind: values.kind ?? 'claude', sessionId: values.session ?? null, cwd: values.cwd ?? '' }
  let st = { sawBusy: false, idleCount: 0, startedMs: Date.now() }
  let promptSent = false
  let lastScreen = ''
  const tell = (event: 'idle' | 'exited' | 'closed' | 'timeout', tail: string) => sendNotice(values.notify!, finishedNotice({ ...base, event, tail }))
  while (Date.now() - st.startedMs < WATCH_LIMIT_MS) {
    await new Promise((r) => setTimeout(r, WATCH_POLL_MS))
    const pane = (await backend.listPanes().catch(() => null))?.find((p) => p.id === values.pane)
    if (pane === undefined) return tell('closed', screenTail(lastScreen))
    if (!pane) continue // the terminal did not answer: try again
    const occ = await occupantForPane(pane).catch(() => null)
    if (!occ) continue
    const screen = await backend.readScreen(pane.id).catch(() => '')
    if (!isAgentKind(occ.kind)) {
      // give the agent time to start before calling it gone
      if (Date.now() - st.startedMs > 30_000 || st.sawBusy) return tell('exited', screenTail(lastScreen || screen))
      continue
    }
    lastScreen = screen
    const state = paneState(occ, screen)
    if (state === 'awaiting-input' && !promptSent) {
      promptSent = true
      await sendNotice(values.notify, `spawned ${base.kind} worker ${base.label} is waiting at a prompt (permission or question) — answer it there, e.g. termbus check ${base.label}. Screen:\n${screenTail(screen, 20)}`)
    }
    if (state !== 'awaiting-input') promptSent = false
    const step = watchStep(st, state, Date.now())
    st = { sawBusy: step.sawBusy, idleCount: step.idleCount, startedMs: step.startedMs }
    if (step.done) return tell('idle', screenTail(screen))
  }
  await tell('timeout', screenTail(lastScreen))
}

async function sendNotice(target: string, text: string): Promise<void> {
  const endpoint = /(^|:)bot:/.test(target)
  await execFileP(process.execPath, [process.argv[1], 'send', target, text, ...(endpoint ? [] : ['--queue'])], { timeout: 90_000 }).catch(() => undefined)
}
